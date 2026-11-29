import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityRuntime } from './capability-runtime.ts';
import { CapabilityAudit } from './capability-audit.ts';
import { CapabilityLedger } from './capability-ledger.ts';
import { CapabilityDenied, normalizeCapability } from './capability.ts';
import { identityName, instanceOwner, liveness, ownIdentity, type ProcessIdentity } from './capability-proc.ts';
import type { CapabilitySpawn } from './capability-executor.ts';

class FakeChild extends EventEmitter {
    pid: number;
    stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
    stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
    constructor(pid: number) { super(); this.pid = pid; }
    exit(code: number | null) { this.emit('close', code, null); }
}

async function until(predicate: () => boolean) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (predicate()) return;
        await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('condition was not reached');
}

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-runtime-'));
    const work = join(root, 'work');
    mkdirSync(work);
    const directory = join(root, 'state');
    let now = 1000;
    const children: FakeChild[] = [];
    const signals: NodeJS.Signals[] = [];
    const timers = { queue: [] as { callback: () => void }[], set(callback: () => void) { this.queue.push({ callback }); return this.queue.length - 1; }, clear() {} };
    const options = {
        directory, clock: () => now, systemReads: [process.execPath], lockTimeoutMs: 1000, lockRetryMs: 1, killGraceMs: 0, timers,
        policy: { networkMode: 'off' as const, readOnly: [root], readWrite: [root], denyRead: [], protectedPaths: [directory] },
        sandbox: async () => ({ argv: ['/bin/echo'], env: {} as NodeJS.ProcessEnv }),
        spawn: ((argv: string[]) => { const child = new FakeChild(5000 + children.length); children.push(child); return child; }) as CapabilitySpawn,
        signalGroup: (_pid: number, signal: NodeJS.Signals) => signals.push(signal),
        procStartTicks: () => 42,
    };
    const runtime = new CapabilityRuntime(options);
    const request = (overrides: Record<string, unknown> = {}) => ({
        runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30, ...overrides },
    });
    return {
        root, work, directory, children, signals, timers, runtime, options, request,
        advance: (milliseconds: number) => { now += milliseconds; },
        secondary: () => new CapabilityRuntime(options),
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('ends a task by refusing new runs and stopping running ones', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 3, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        await space.runtime.endTask(task.id);
        await until(() => space.signals.includes('SIGKILL'));
        space.children[0]!.exit(null);
        assert.equal((await running).reason, 'task-end');
        await assert.rejects(space.runtime.reserve(task.id, space.request()), (error: CapabilityDenied) => error.code === 'task-closed');
    } finally { space.runtime.close(); space.remove(); }
});

function work_cwd(space: { work: string }): string { return space.work; }

test('binds new reservations to the current policy version and revokes on change', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 3, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        assert.equal(await space.runtime.changePolicy(2), 1);
        // The revocation notification is the only stop path: no caller signals the group separately.
        assert.ok(space.signals.includes('SIGTERM'));
        space.children[0]!.exit(null);
        assert.equal((await running).reason, 'policy-change');
        assert.equal((await space.runtime.currentPolicyVersion()), 2);
        // The policy version is not part of the ticket's identity: the same access stays the same ticket, and the use
        // limit recorded for it still applies. A new access is what gets a fresh counter.
        await assert.rejects(space.runtime.reserve(task.id, space.request({ ttlSeconds: 61 })),
            (error: CapabilityDenied) => error.code === 'budget-uses');
        mkdirSync(join(space.work, 'second'));
        const reservation = await space.runtime.reserve(task.id, {
            fs: { read: [join(space.work, 'second')] },
            runtime: { cwd: work_cwd(space), ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 },
        });
        assert.equal(reservation.policyVersion, 2);
        await assert.rejects(space.runtime.changePolicy(2), (error: CapabilityDenied) => error.code === 'policy-version');
    } finally { space.runtime.close(); space.remove(); }
});

test('recovers an interrupted ledger, closes its task and stops a matching orphan', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 4, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        const [record] = await space.runtime.listRunning(task.id);
        // A crashed host never runs endTask: close the descriptors without stopping the child and leave a dead owner.
        space.runtime.close();
        writeFileSync(join(space.directory, 'owner.json'), JSON.stringify({ ...own, startTicks: own.startTicks! + 1, at: 0 }));
        void running.catch(() => undefined);
        const next = space.secondary();
        try {
            const report = await next.recover();
            assert.deepEqual(report.recovered.map(entry => entry.outcome), ['consumed']);
            assert.deepEqual(space.signals, ['SIGKILL']);
            assert.notEqual((await next.readTask(task.id))?.closedAt, undefined);
        } finally { next.close(); }
    } finally { space.remove(); }
});

test('requires the effective policy and its protection of host state', () => {
    const space = setup();
    const unrelated = mkdtempSync(join(tmpdir(), 'hiraishi-unrelated-'));
    try {
        assert.throws(() => new CapabilityRuntime({ directory: space.directory, systemReads: [process.execPath], clock: () => 1000 } as never), /policy/);
        assert.throws(() => new CapabilityRuntime({
            ...space.options,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [unrelated] },
        }), /must cover/);
    } finally { rmSync(unrelated, { recursive: true, force: true }); space.runtime.close(); space.remove(); }
});

test('refuses reservations outside the ceiling and a second recovery', async () => {
    const space = setup();
    const outside = mkdtempSync(join(tmpdir(), 'hiraishi-outside-'));
    try {
        assert.deepEqual(await space.runtime.recover(), { recovered: [] });
        const task = await space.runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        await assert.rejects(space.runtime.reserve(task.id, { runtime: { cwd: outside, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        await assert.rejects(space.runtime.recover(), (error: CapabilityDenied) => error.code === 'ledger-recovered');
    } finally { rmSync(outside, { recursive: true, force: true }); space.runtime.close(); space.remove(); }
});

test('refuses task and execution work until the startup recovery has run', async () => {
    const space = setup();
    const unknownTask = 'task-' + 'a'.repeat(16);
    try {
        await assert.rejects(space.runtime.startTask({ uses: 1, runtimeSeconds: 100 }), (error: CapabilityDenied) => error.code === 'invalid-transition');
        await assert.rejects(space.runtime.reserve(unknownTask, space.request()), (error: CapabilityDenied) => error.code === 'invalid-transition');
        await assert.rejects(space.runtime.run(unknownTask, space.request(), { argv: ['/bin/echo'] }), (error: CapabilityDenied) => error.code === 'invalid-transition');
        assert.equal(space.children.length, 0);

        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 1, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        space.children[0]!.exit(0);
        assert.equal((await running).state, 'consumed');
    } finally { space.runtime.close(); space.remove(); }
});

test('refuses recovery while an execution is running and leaves it running', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 1, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        await assert.rejects(space.runtime.recover(), (error: CapabilityDenied) => error.code === 'invalid-transition');
        assert.deepEqual(space.signals, []);
        assert.equal((await space.runtime.listRunning(task.id)).length, 1);
        space.children[0]!.exit(0);
        const outcome = await running;
        assert.equal(outcome.state, 'consumed');
        assert.equal((await space.runtime.readExecution(outcome.executionId))?.state, 'consumed');
    } finally { space.runtime.close(); space.remove(); }
});

test('a task close that cannot be written leaves the task refused instead of reusable', async () => {
    const space = setup();
    const runtime = new CapabilityRuntime({ ...space.options, lockTimeoutMs: 50 });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        // A live lock proves another process is writing: the close cannot be recorded.
        writeFileSync(join(space.directory, 'ledger.lock'), JSON.stringify({ pid: process.pid, at: 1 }));
        await assert.rejects(runtime.endTask(task.id), (error: CapabilityDenied) => error.code === 'ledger-locked');
        rmSync(join(space.directory, 'ledger.lock'), { force: true });
        // The refusal is remembered in memory, so a later entry does not reuse the open record even though the ledger
        // would accept it again.
        await assert.rejects(runtime.reserve(task.id, space.request()), (error: CapabilityDenied) => error.code === 'task-closed');
    } finally { runtime.close(); space.remove(); }
});

test('an unavailable audit does not prevent a task close', async () => {
    const space = setup();
    const { CapabilityAudit } = await import('./capability-audit.ts');
    const audit = new CapabilityAudit(join(space.directory, 'audit.jsonl'));
    const append = audit.append.bind(audit);
    (audit as unknown as { append: (record: { type: string }) => void }).append = record => {
        if (record.type === 'task-close') throw new Error('audit unavailable');
        append(record as never);
    };
    const runtime = new CapabilityRuntime({ ...space.options, audit });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        await runtime.endTask(task.id);
        assert.notEqual((await runtime.readTask(task.id))?.closedAt, undefined);
        await assert.rejects(runtime.reserve(task.id, space.request()), (error: CapabilityDenied) => error.code === 'task-closed');
    } finally { runtime.close(); space.remove(); }
});

test('a constructor failure does not close the audit handle it was given', async () => {
    const space = setup();
    const { CapabilityAudit } = await import('./capability-audit.ts');
    const unrelated = mkdtempSync(join(tmpdir(), 'hiraishi-unrelated-'));
    const audit = new CapabilityAudit(join(space.directory, 'audit.jsonl'));
    try {
        assert.throws(() => new CapabilityRuntime({
            ...space.options,
            audit,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [unrelated] },
        }), /must cover/);
        assert.doesNotThrow(() => audit.append({ type: 'deny', reason: 'still open' }));
    } finally { audit.close(); rmSync(unrelated, { recursive: true, force: true }); space.runtime.close(); space.remove(); }
});

test('concurrent task endings and a policy change keep the guards consistent', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        const first = space.runtime.endTask(task.id);
        const second = space.runtime.endTask(task.id);
        await Promise.all([first, second]);
        assert.notEqual((await space.runtime.readTask(task.id))?.closedAt, undefined);
        await space.runtime.changePolicy(2);
        assert.equal(await space.runtime.currentPolicyVersion(), 2);
    } finally { space.runtime.close(); space.remove(); }
});

test('a capability refused before the ledger is still written to the audit', async () => {
    const space = setup();
    const outside = mkdtempSync(join(tmpdir(), 'hiraishi-outside-'));
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        await assert.rejects(space.runtime.reserve(task.id, { fs: { read: [outside] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        const lines = readFileSync(join(space.directory, 'audit.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
        assert.equal(lines.some(line => line.type === 'deny' && line.reason === 'policy-ceiling'), true);
    } finally { rmSync(outside, { recursive: true, force: true }); space.runtime.close(); space.remove(); }
});

test('the policy must protect the audit file that is actually written, not only the configured name', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-runtime-audit-'));
    const work = join(root, 'work');
    const state = join(root, 'state');
    mkdirSync(work); mkdirSync(state, { mode: 0o700 });
    const audit = new CapabilityAudit(join(root, 'outside', 'audit.jsonl'));
    try {
        // auditPath names a protected location but the handle writes elsewhere. Protecting the configured spelling would
        // let a granted directory rewrite the real log, so the check follows the handle.
        assert.throws(() => new CapabilityRuntime({
            directory: state, auditPath: join(state, 'audit.jsonl'), audit,
            systemReads: [process.execPath],
            policy: { networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state] },
        }), /protectedPaths must cover/);
    } finally { audit.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a cleanup record whose start time is unknown is ended once instead of retried forever', async () => {
    const space = setup();
    const pending = (runtime: CapabilityRuntime) =>
        (runtime as unknown as { executor: { pendingCleanups(): number } }).executor.pendingCleanups();
    const audit = new CapabilityAudit(join(space.root, 'audit.jsonl'));
    try {
        // A previous process recorded the group before it knew the start time.
        const ledger = new CapabilityLedger({ directory: space.directory, audit, clock: () => 1000, lockTimeoutMs: 1000 });
        try { await ledger.recordCleanup({ executionId: 'exec-' + '9'.repeat(16), pid: 4321 }); }
        finally { ledger.close(); }
        writeFileSync(join(space.directory, 'owner.json'), JSON.stringify({ ...own, startTicks: own.startTicks! + 1, at: 0 }));
        const next = space.secondary();
        try {
            await next.recover();
            await until(() => pending(next) === 0);
            // No signal is sent to a group that cannot be verified, and the retry set no longer holds it.
            assert.deepEqual(space.signals, []);
            assert.equal(pending(next), 0);
            assert.ok(readFileSync(join(space.directory, 'audit.jsonl'), 'utf8').includes('start time is unknown'));
        } finally { next.close(); }
    } finally { space.runtime.close(); audit.close(); space.remove(); }
});

test('a policy change revokes the running work before it waits for any apply to drain', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        const patches = (space.runtime as unknown as { patches: { drain(): Promise<void> } }).patches;
        const original = patches.drain.bind(patches);
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        patches.drain = async () => { await barrier; return original(); };
        try {
            const changing = space.runtime.changePolicy(2);
            // The version moves and the process is signalled while the drain is still blocked: waiting for the drain
            // first would leave the old policy's process running for as long as an apply takes.
            await until(() => space.signals.includes('SIGTERM'));
            assert.equal(await space.runtime.currentPolicyVersion(), 2);
            release();
            await changing;
            space.children[0]!.exit(null);
            assert.equal((await running).reason, 'policy-change');
        } finally { patches.drain = original; }
    } finally { space.runtime.close(); space.remove(); }
});

test('a task end stops the running process even when the ledger cannot record the close', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        const task = await space.runtime.startTask({ uses: 3, runtimeSeconds: 100 });
        const running = space.runtime.run(task.id, space.request(), { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        // Another process holds the ledger lock: the close cannot be recorded, but the process must still stop.
        writeFileSync(join(space.directory, 'ledger.lock'), JSON.stringify({ pid: 999_999 }));
        try { await assert.rejects(space.runtime.endTask(task.id), (error: CapabilityDenied) => error.code === 'ledger-locked'); }
        finally { rmSync(join(space.directory, 'ledger.lock'), { force: true }); }
        assert.equal(space.signals.length > 0, true);
        space.children[0]!.exit(null);
        assert.equal((await running).state, 'revoked');
        // The task that could not be closed stays refused, and the next availability check closes it.
        assert.equal((await space.runtime.readTask(task.id))?.closedAt, undefined);
        await space.runtime.confirmAvailable();
        assert.notEqual((await space.runtime.readTask(task.id))?.closedAt, undefined);
    } finally { space.runtime.close(); space.remove(); }
});

test('availability is retried without running recovery a second time', async () => {
    const space = setup();
    try {
        await space.runtime.recover();
        await space.runtime.confirmAvailable();
        // Recovery terminates records from a previous process; running it again would end the current one's records.
        await assert.rejects(space.runtime.recover(), (error: CapabilityDenied) => error.code === 'ledger-recovered');
    } finally { space.runtime.close(); space.remove(); }
});

// Instance ids for the processes a test needs. This process is alive; the same pid with another start time is a process
// that is gone; an identity from another PID namespace or host (another scope) can never be judged from here.
const own = ownIdentity();
const instanceOf = (identity: ProcessIdentity, suffix: string) => `${identityName(identity)}-${suffix}`;
const liveId = (suffix: string) => instanceOf(own, suffix);
const deadId = (suffix: string) => instanceOf({ ...own, startTicks: own.startTicks! + 1 }, suffix);
const elsewhereId = (suffix: string) => instanceOf({ pid: 999_999, startTicks: 1, scope: '0'.repeat(16) }, suffix);

function instanceSetup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-inherit-'));
    const stateDir = join(root, 'state');
    const instances = join(stateDir, 'instances');
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    mkdirSync(stateDir, { mode: 0o700 });
    mkdirSync(work);
    mkdirSync(copies, { mode: 0o700 });
    const auditPath = join(stateDir, 'audit', 'shared.jsonl');
    mkdirSync(join(stateDir, 'audit'), { mode: 0o700 });
    const audit = new CapabilityAudit(auditPath);
    const policy = { networkMode: 'off' as const, readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [stateDir], copyWriteRoot: copies };
    const signals: [number, NodeJS.Signals][] = [];
    const make = (name: string, extra: Record<string, unknown> = {}) => new CapabilityRuntime({
        directory: join(instances, name), instance: name, instancesDirectory: instances,
        patchesDirectory: join(stateDir, 'patches'), copyManifestsRoot: join(stateDir, 'copies'),
        audit, auditPath, clock: () => 1000, systemReads: [process.execPath], lockTimeoutMs: 200, killGraceMs: 0,
        policy, signalGroup: (pid: number, signal: NodeJS.Signals) => { signals.push([pid, signal]); }, procStartTicks: () => 7, ...extra,
    });
    const lines = () => readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    const adoptions = () => lines().filter(line => line.type === 'recover' && String(line.reason).startsWith('adopted:')).map(line => String(line.reason));
    // A previous process's state as it is left by a crash: an open task, a started execution and a reserved authorization.
    const crashed = async (name: string) => {
        const ledger = new CapabilityLedger({ directory: join(instances, name), audit, clock: () => 1000, lockTimeoutMs: 200 });
        try {
            const capability = normalizeCapability({ runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
            const task = await ledger.openTask({ uses: 2, runtimeSeconds: 100 });
            const reservation = await ledger.reserve(task.id, capability);
            await ledger.activate(reservation.executionId, capability);
            await ledger.beginSpawn(reservation.executionId);
            await ledger.markStarted(reservation.executionId, 4242, 7);
            await ledger.openAuthorization(task.id, capability);
            return { task, reservation };
        } finally { ledger.close(); }
    };
    return { root, stateDir, instances, work, copies, audit, auditPath, policy, signals, make, lines, adoptions, crashed,
        remove: () => { audit.close(); rmSync(root, { recursive: true, force: true }); } };
}

test('the identities the adoption tests rely on are what they claim to be', () => {
    assert.equal(liveness(instanceOwner(liveId('00000000'))), 'alive');
    assert.equal(liveness(instanceOwner(deadId('00000000'))), 'dead');
    assert.equal(liveness(instanceOwner(elsewhereId('00000000'))), 'unknown');
});

test('a start reclaims an instance whose owner is gone, and writes nothing about one it cannot prove gone', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef12');
    try {
        await space.crashed(dead);
        // Every other kind of neighbour must survive the sweep without a single adoption line: a live process, a process
        // from another PID namespace or host (its pid means nothing here, even though no such pid runs in this one), a pid
        // without its start time, and a name this package never produced.
        const untouchable = [liveId('01234567'), elsewhereId('01234567'), `${own.pid}-x-${own.scope}-01234567`, 'not-an-instance'];
        for (const name of untouchable) mkdirSync(join(space.instances, name), { recursive: true, mode: 0o700 });
        const self = liveId('11111111');
        const runtime = space.make(self);
        try {
            const report = await runtime.recover();
            // Its own ledger was empty: everything reclaimed came from the inherited instance.
            assert.deepEqual(report.recovered, []);
            assert.equal(existsSync(join(space.instances, dead)), false);
            for (const name of untouchable) assert.equal(existsSync(join(space.instances, name)), true, name);
            const lines = space.lines();
            assert.equal(lines.some(line => line.type === 'settle' && line.reason === 'recovered-unsettled'), true);
            assert.equal(lines.some(line => line.type === 'task-close' && line.reason === 'recovered'), true);
            assert.equal(lines.some(line => line.type === 'recover' && line.reason === 'recovered-unknown'), true);
            assert.deepEqual(space.adoptions(), [`adopted:${dead}; pid:${own.pid}; start:${own.startTicks! + 1}; state:adopted`]);
            // The process group the previous run left behind was reaped once, through the cleanup record recovery wrote.
            assert.deepEqual(space.signals, [[4242, 'SIGKILL']]);
        } finally { runtime.close(); }
    } finally { space.remove(); }
});

test('an instance that ended cleanly removes its own directory, and one that still owes something leaves it', async () => {
    const space = instanceSetup();
    try {
        const clean = space.make(liveId('22222222'));
        try {
            await clean.recover();
            const task = await clean.startTask({ uses: 1, runtimeSeconds: 100 });
            await clean.endTask(task.id);
        } finally { clean.close(); }
        // Nothing is left that anybody needs, so no later process (perhaps none in this scope, after a reboot) has to adopt it.
        assert.equal(existsSync(join(space.instances, liveId('22222222'))), false);
        // The audit log lives outside the instance directory, so the session's lines are still there.
        assert.equal(space.lines().filter(line => line.type === 'task-open').length, 1);
        const open = space.make(liveId('33333333'));
        try {
            await open.recover();
            await open.startTask({ uses: 1, runtimeSeconds: 100 });
        } finally { open.close(); }
        // A task that was never closed must still be ended by whoever adopts the directory.
        assert.equal(existsSync(join(space.instances, liveId('33333333'), 'ledger.json')), true);
    } finally { space.remove(); }
});

test('a sibling that died holding the ledger lock is still reclaimed', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef13');
    try {
        await space.crashed(dead);
        writeFileSync(join(space.instances, dead, 'ledger.lock'), JSON.stringify({ pid: own.pid, at: 1 }));
        const next = space.make(liveId('89abcdef'));
        try {
            await next.recover();
            assert.equal(existsSync(join(space.instances, dead)), false);
        } finally { next.close(); }
    } finally { space.remove(); }
});

test('a cleanup record of an adopted instance moves into the adopting ledger', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef14');
    try {
        const previous = new CapabilityLedger({ directory: join(space.instances, dead), audit: space.audit, clock: () => 1000, lockTimeoutMs: 200 });
        try {
            await previous.recover();
            await previous.recordCleanup({ executionId: 'exec-' + 'a'.repeat(16), pid: 4242, startTicks: 7 });
        } finally { previous.close(); }
        const self = liveId('44444444');
        // The group can never be signalled by this process either, so the record has to stay pending.
        const next = space.make(self, { signalGroup: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } });
        try {
            await next.recover();
            assert.equal(existsSync(join(space.instances, dead)), false);
            const ownLedger = JSON.parse(readFileSync(join(space.instances, self, 'ledger.json'), 'utf8'));
            assert.deepEqual(ownLedger.cleanup['exec-' + 'a'.repeat(16)], { executionId: 'exec-' + 'a'.repeat(16), pid: 4242, startTicks: 7 });
        } finally { next.close(); }
    } finally { space.remove(); }
});

test('nothing is reclaimed while the audit cannot record it', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef15');
    try {
        await space.crashed(dead);
        const self = liveId('55555555');
        const runtime = space.make(self);
        const available = space.audit.available.bind(space.audit);
        space.audit.available = () => { throw new CapabilityDenied('audit-unavailable', 'the log cannot be written'); };
        try {
            await runtime.recover();
            // The records are not ended and the directory is left as it was: a reclamation without its line would be a
            // silent one, and nothing about it is urgent.
            assert.equal(existsSync(join(space.instances, dead, 'ledger.json')), true);
            const ledger = JSON.parse(readFileSync(join(space.instances, dead, 'ledger.json'), 'utf8'));
            assert.equal(Object.values(ledger.tasks as Record<string, { closedAt?: number }>).some(task => task.closedAt === undefined), true);
        } finally { space.audit.available = available; runtime.close(); }
    } finally { space.remove(); }
});

test('an adoption whose line cannot be written goes back under its name and is retried by the next start', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef16');
    try {
        await space.crashed(dead);
        const append = space.audit.append.bind(space.audit);
        space.audit.append = record => {
            if (record.type === 'recover' && String(record.reason).startsWith('adopted:')) throw new CapabilityDenied('audit-unavailable', 'full disk');
            append(record);
        };
        const first = space.make(liveId('66666666'));
        try { await first.recover(); } finally { first.close(); space.audit.append = append; }
        // The records were ended, but the directory was not removed without its line: it is back under the name that
        // names its dead owner, so it is not lost.
        assert.equal(existsSync(join(space.instances, dead, 'ledger.json')), true);
        assert.equal(readdirSync(space.instances).some(name => name.startsWith('.adopted-')), false);
        const second = space.make(liveId('77777777'));
        try {
            await second.recover();
            assert.equal(existsSync(join(space.instances, dead)), false);
            assert.deepEqual(space.adoptions(), [`adopted:${dead}; pid:${own.pid}; start:${own.startTicks! + 1}; state:adopted`]);
        } finally { second.close(); }
    } finally { space.remove(); }
});

test('a directory left half-adopted by an adopter that died is adopted again', async () => {
    const space = instanceSetup();
    const original = deadId('abcdef17');
    const adopter = deadId('88888888');
    try {
        await space.crashed(original);
        renameSync(join(space.instances, original), join(space.instances, `.adopted-${adopter}-${original}`));
        // While the adopter is alive the claimed directory is its own.
        const liveAdopter = liveId('99999999');
        mkdirSync(join(space.instances, `.adopted-${liveAdopter}-${deadId('abcdef18')}`), { mode: 0o700 });
        const next = space.make(liveId('aaaaaaaa'));
        try {
            await next.recover();
            assert.deepEqual(readdirSync(space.instances).filter(name => name.startsWith('.adopted-')), [`.adopted-${liveAdopter}-${deadId('abcdef18')}`]);
            // The line names the instance whose records were taken over and the adopter that left the work half done.
            assert.deepEqual(space.adoptions(), [`adopted:${original}; pid:${own.pid}; start:${own.startTicks! + 1}; state:adopted; via:${adopter}`]);
            assert.equal(space.lines().some(line => line.type === 'task-close' && line.reason === 'recovered'), true);
        } finally { next.close(); }
    } finally { space.remove(); }
});

test('an unreadable sibling is moved aside once instead of being retried at every start', async () => {
    const space = instanceSetup();
    const broken = deadId('abcdef19');
    try {
        mkdirSync(join(space.instances, broken), { recursive: true, mode: 0o700 });
        writeFileSync(join(space.instances, broken, 'ledger.json'), '{ not json');
        for (const suffix of ['bbbbbbbb', 'cccccccc']) {
            const runtime = space.make(liveId(suffix));
            try { await runtime.recover(); } finally { runtime.close(); }
        }
        assert.equal(existsSync(join(space.instances, `.quarantine-${broken}`, 'ledger.json')), true);
        assert.deepEqual(space.adoptions(), [`adopted:${broken}; pid:${own.pid}; start:${own.startTicks! + 1}; state:quarantined`]);
    } finally { space.remove(); }
});

test('state that outlives an instance cannot be placed inside its directory', () => {
    const space = instanceSetup();
    try {
        const name = liveId('dddddddd');
        assert.throws(() => new CapabilityRuntime({
            directory: join(space.instances, name), instance: name, instancesDirectory: space.instances,
            systemReads: [process.execPath], policy: space.policy,
        }), /outlives the instance/);
    } finally { space.remove(); }
});

test('a patch set belongs to the instance that prepared it', async () => {
    const space = instanceSetup();
    try {
        writeFileSync(join(space.work, 'a.txt'), 'before');
        const prepare = async (runtime: CapabilityRuntime) => {
            const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
            const copy = await runtime.createCopy({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
            writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
            return { task, set: await runtime.approvePatch((await runtime.preparePatch(copy, task.id)).patchSetId) };
        };
        const a = space.make(liveId('eeeeeee1'));
        const b = space.make(liveId('eeeeeee2'));
        try {
            await a.recover();
            const { set } = await prepare(a);
            // Another instance starting, changing its policy, or ending a task of its own does not end A's set.
            await b.recover();
            await b.changePolicy(2);
            assert.equal(a.readPatch(set.patchSetId).state, 'approved');
            // While A's set waits, the root is held for every instance sharing the directory, not only for A.
            const bTask = await b.startTask({ uses: 1, runtimeSeconds: 100 });
            await assert.rejects(b.authorize(bTask.id, { fs: { write: [space.work] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }),
                (error: CapabilityDenied) => error.code === 'patch-locked');
            // A applies its own set.
            assert.equal((await a.applyPatch(set.patchSetId, set.digest)).state, 'applied');
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'after');
        } finally { a.close(); b.close(); }
    } finally { space.remove(); }
});

test('the sets of an owner that is gone are retired by the next start', async () => {
    const space = instanceSetup();
    try {
        writeFileSync(join(space.work, 'a.txt'), 'before');
        const gone = space.make(deadId('fffffff1'));
        let patchSetId: string;
        try {
            await gone.recover();
            const task = await gone.startTask({ uses: 2, runtimeSeconds: 100 });
            const copy = await gone.createCopy({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
            writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
            patchSetId = (await gone.approvePatch((await gone.preparePatch(copy, task.id)).patchSetId)).patchSetId;
        } finally { gone.close(); }
        const next = space.make(liveId('fffffff2'));
        try {
            await next.recover();
            assert.equal(next.readPatch(patchSetId).state, 'retired');
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
        } finally { next.close(); }
    } finally { space.remove(); }
});

test('patch state and journals are kept beside the instances, not inside one of them', async () => {
    const space = instanceSetup();
    try {
        writeFileSync(join(space.work, 'a.txt'), 'before');
        const self = liveId('12121212');
        const runtime = space.make(self);
        try {
            await runtime.recover();
            const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
            const copy = await runtime.createCopy({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
            writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
            const prepared = await runtime.preparePatch(copy, task.id);
            await runtime.approvePatch(prepared.patchSetId);
            assert.equal(prepared.owner, self);
            assert.equal(existsSync(join(space.stateDir, 'patches', `${prepared.patchSetId}.json`)), true);
            assert.equal(existsSync(join(space.instances, self, `${prepared.patchSetId}.json`)), false);
            // The copy tree and its manifest are both scoped to the instance that made them.
            assert.equal(existsSync(join(space.copies, self, copy.copyId)), true);
            assert.equal(existsSync(join(space.stateDir, 'copies', self, `${copy.copyId}.manifest.json`)), true);
        } finally { runtime.close(); }
    } finally { space.remove(); }
});

test('a copy past its window is not collected while a patch set still holds it', async () => {
    // The workspace collector asks the patch manager which copies are referenced; this pins the wiring between them. An
    // apply that was interrupted leaves its set applying, which holds its root and its copy whatever the clock says, so
    // a collector that only looked at expiry would delete the tree under it.
    const space = instanceSetup();
    let now = 1000;
    try {
        writeFileSync(join(space.work, 'a.txt'), 'a0');
        const runtime = space.make(liveId('13131313'), { clock: () => now });
        try {
            await runtime.recover();
            const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
            const copy = await runtime.createCopy({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 2, taskId: task.id });
            writeFileSync(join(copy.copyRoot, 'a.txt'), 'a1');
            const approved = await runtime.approvePatch((await runtime.preparePatch(copy, task.id)).patchSetId);
            const { patchDigest } = await import('./capability-patch.ts');
            const applying = { ...approved, state: 'applying' as const };
            writeFileSync(join(space.stateDir, 'patches', `${approved.patchSetId}.json`), JSON.stringify({ ...applying, digest: patchDigest(applying) }));
            now = copy.expiresAt + 1000;
            assert.deepEqual(await runtime.collectCopyGarbage(), { copies: [], orphans: [], skipped: [] });
            assert.equal(existsSync(copy.copyRoot), true);
        } finally { runtime.close(); }
    } finally { space.remove(); }
});

test('an adoption whose cleanup records cannot be moved keeps the directory for the next start', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef1a');
    try {
        const previous = new CapabilityLedger({ directory: join(space.instances, dead), audit: space.audit, clock: () => 1000, lockTimeoutMs: 200 });
        try { await previous.recordCleanup({ executionId: 'exec-' + 'b'.repeat(16), pid: 4243, startTicks: 7 }); }
        finally { previous.close(); }
        const runtime = space.make(liveId('1a1a1a1a'));
        const ledger = (runtime as unknown as { ledger: { recordCleanup: (record: unknown) => Promise<void> } }).ledger;
        ledger.recordCleanup = async () => { throw new CapabilityDenied('ledger-locked', 'busy'); };
        try { await runtime.recover(); } finally { runtime.close(); }
        // The obligation would be lost with the directory, so the directory stays under its name.
        assert.equal(JSON.parse(readFileSync(join(space.instances, dead, 'ledger.json'), 'utf8')).cleanup['exec-' + 'b'.repeat(16)].pid, 4243);
        assert.deepEqual(space.adoptions(), [`adopted:${dead}; pid:${own.pid}; start:${own.startTicks! + 1}; state:kept`]);
    } finally { space.remove(); }
});

test('only a ledger proved corrupt is moved aside; one that merely cannot be opened now goes back for the next start', async () => {
    const space = instanceSetup();
    const unusable = deadId('abcdef1b');
    try {
        await space.crashed(unusable);
        // The directory cannot be opened as a private state directory right now (its mode is wrong), which says nothing
        // about whether the records inside are sound.
        chmodSync(join(space.instances, unusable), 0o755);
        const runtime = space.make(liveId('1b1b1b1b'));
        try { await runtime.recover(); } finally { runtime.close(); }
        assert.equal(existsSync(join(space.instances, unusable, 'ledger.json')), true);
        assert.deepEqual(space.adoptions(), [`adopted:${unusable}; pid:${own.pid}; start:${own.startTicks! + 1}; state:kept`]);
    } finally { space.remove(); }
});

test('a dead sibling whose owner record is broken is adopted anyway: the directory name says whose it is', async () => {
    const space = instanceSetup();
    const dead = deadId('abcdef1c');
    try {
        await space.crashed(dead);
        writeFileSync(join(space.instances, dead, 'owner.json'), '{ not json');
        const runtime = space.make(liveId('1c1c1c1c'));
        try { await runtime.recover(); } finally { runtime.close(); }
        assert.equal(existsSync(join(space.instances, dead)), false);
        assert.deepEqual(space.adoptions(), [`adopted:${dead}; pid:${own.pid}; start:${own.startTicks! + 1}; state:adopted`]);
    } finally { space.remove(); }
});

test('another instance cannot reject or narrow a set it does not own', async () => {
    const space = instanceSetup();
    try {
        writeFileSync(join(space.work, 'a.txt'), 'before');
        const a = space.make(liveId('1d1d1d11'));
        const b = space.make(liveId('1d1d1d12'));
        try {
            await a.recover();
            await b.recover();
            const task = await a.startTask({ uses: 2, runtimeSeconds: 100 });
            const copy = await a.createCopy({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
            writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
            const proposed = await a.preparePatch(copy, task.id);
            await assert.rejects(b.selectPatch(proposed, ['a.txt']), (error: CapabilityDenied) => error.code === 'unknown-task');
            await assert.rejects(b.rejectPatch(proposed.patchSetId), (error: CapabilityDenied) => error.code === 'unknown-task');
            assert.equal(a.readPatch(proposed.patchSetId).state, 'proposed');
        } finally { a.close(); b.close(); }
    } finally { space.remove(); }
});
