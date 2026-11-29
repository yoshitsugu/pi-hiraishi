import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityAudit } from './capability-audit.ts';
import { CapabilityLedger } from './capability-ledger.ts';
import { normalizeCapability, CapabilityDenied } from './capability.ts';
import { CapabilityExecutor, type CapabilitySpawn, type ExecutionSpec, type SandboxWrapper } from './capability-executor.ts';

class FakeChild extends EventEmitter {
    pid: number;
    stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
    stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
    constructor(pid: number) { super(); this.pid = pid; }
    data(text: string) { (this.stdout as unknown as EventEmitter).emit('data', Buffer.from(text)); }
    exit(code: number | null, signal: NodeJS.Signals | null = null) { this.emit('close', code, signal); }
}

function manualTimers() {
    const queue: { callback: () => void; milliseconds: number; cleared: boolean }[] = [];
    return {
        queue,
        set(callback: () => void, milliseconds: number) { queue.push({ callback, milliseconds, cleared: false }); return queue.length - 1; },
        clear(handle: unknown) { const item = queue[handle as number]; if (item) item.cleared = true; },
        live() { return queue.filter(item => !item.cleared); },
        fire(index = 0) { const item = queue[index]; if (!item || item.cleared) throw new Error('timer is not live'); item.callback(); },
    };
}

async function until(predicate: () => boolean) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (predicate()) return;
        await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error('condition was not reached');
}

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-executor-'));
    const work = join(root, 'work');
    mkdirSync(work);
    const state = join(root, 'state');
    let now = 1000;
    const clock = () => now;
    const auditPath = join(root, 'audit.jsonl');
    const audit = new CapabilityAudit(auditPath, { clock });
    const ledger = new CapabilityLedger({ directory: state, audit, clock, lockTimeoutMs: 1000, lockRetryMs: 1 });
    const timers = manualTimers();
    const signals: { pid: number; signal: NodeJS.Signals }[] = [];
    const children: { child: FakeChild; argv: string[]; options: { cwd: string; env: NodeJS.ProcessEnv; detached: true } }[] = [];
    const plans: { profile: unknown; spec: ExecutionSpec }[] = [];
    let nextPid = 4000;
    let spawnFailure: Error | undefined;
    let sandboxFailure: Error | undefined;
    let sandboxGate: Promise<void> | undefined;
    let signalFailure: ((signal: NodeJS.Signals) => Error | undefined) | undefined;
    let startTicksFailure: Error | undefined;
    let closeImmediately = false;
    let startTicks = 555;
    const sandbox: SandboxWrapper = async (profile, spec) => {
        if (sandboxFailure) throw sandboxFailure;
        plans.push({ profile, spec });
        if (sandboxGate) await sandboxGate;
        return { argv: ['/bin/echo', ...spec.argv], env: { HOME: '/nonexistent', PATH: '/usr/bin:/bin', GITHUB_TOKEN: 'secret', AWS_SECRET_ACCESS_KEY: 'secret' } };
    };
    const spawn: CapabilitySpawn = (argv, options) => {
        if (spawnFailure) throw spawnFailure;
        const child = new FakeChild(nextPid++);
        children.push({ child, argv, options });
        if (closeImmediately) setImmediate(() => child.exit(0));
        return child;
    };
    const executor = new CapabilityExecutor({
        ledger, audit, systemReads: [process.execPath], clock,
        policy: { networkMode: 'off', readOnly: [root], readWrite: [root], denyRead: [], protectedPaths: [state, auditPath] },
        sandbox, spawn, timers, killGraceMs: 0,
        signalGroup: (pid, signal) => {
            const failure = signalFailure?.(signal);
            if (failure) throw failure;
            signals.push({ pid, signal });
        },
        procStartTicks: () => { if (startTicksFailure) throw startTicksFailure; return startTicks; },
    });
    return {
        root, work, state, audit, auditPath, ledger, executor, timers, signals, children, plans,
        set now(value: number) { now = value; },
        advance(milliseconds: number) { now += milliseconds; },
        capability: (overrides: Record<string, unknown> = {}) => normalizeCapability({
            runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30, ...overrides },
        }),
        failSpawn(error: Error) { spawnFailure = error; },
        failSandbox(error: Error | undefined) { sandboxFailure = error; },
        failSignal(predicate: (signal: NodeJS.Signals) => boolean, error: Error) { signalFailure = signal => predicate(signal) ? error : undefined; },
        failSignalOnce(signal: NodeJS.Signals, error: Error) { let used = false; signalFailure = current => { if (!used && current === signal) { used = true; return error; } return undefined; }; },
        setStartTicks(value: number) { startTicks = value; },
        failStartTicks(error: Error | undefined) { startTicksFailure = error; },
        gateSandbox(gate: Promise<void>) { sandboxGate = gate; },
        closeImmediately() { closeImmediately = true; },
        auditLines: (type?: string) => readFileSync(auditPath, 'utf8').trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => !type || record.type === type),
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

async function reserved(space: ReturnType<typeof setup>, overrides: Record<string, unknown> = {}) {
    const task = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
    const capability = space.capability(overrides);
    const reservation = await space.ledger.reserve(task.id, capability);
    return { task, capability, reservation };
}

test('runs a sandboxed process, binds the profile to the execution and consumes it', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        const running = space.executor.start(reservation, { argv: ['/bin/echo', 'hello'] });
        await until(() => space.children.length === 1);
        const { child, argv, options } = space.children[0]!;
        assert.deepEqual(argv, ['/bin/echo', '/bin/echo', 'hello']);
        assert.equal(options.cwd, space.work);
        assert.equal(options.detached, true);
        assert.equal(options.env.GITHUB_TOKEN, undefined);
        assert.equal(options.env.AWS_SECRET_ACCESS_KEY, undefined);
        assert.deepEqual(options.env, { HOME: '/nonexistent', PATH: '/usr/bin:/bin' });
        const plan = space.plans[0]!;
        assert.deepEqual((plan.profile as { filesystem: { allowWrite: unknown[] } }).filesystem.allowWrite, []);
        assert.equal((plan.profile as { taskId: string }).taskId, reservation.taskId);
        assert.equal((plan.profile as { executionId: string }).executionId, reservation.executionId);
        assert.deepEqual(space.executor.running(), [reservation.executionId]);
        child.data('some output');
        child.exit(0);
        const outcome = await running;
        assert.equal(outcome.state, 'consumed');
        assert.equal(outcome.exitCode, 0);
        assert.equal(outcome.output, 'some output');
        assert.deepEqual(space.executor.running(), []);
        const record = await space.ledger.read(reservation.executionId);
        assert.equal(record?.state, 'consumed');
        assert.equal(record?.pid, child.pid);
        assert.equal(record?.startTicks, 555);
        assert.equal(space.auditLines('start').length, 1);
        assert.equal(space.auditLines('start')[0].pid, child.pid);
        assert.equal(space.auditLines('finish').length, 1);
        assert.equal(space.auditLines('finish')[0].exitCode, 0);
        assert.ok(space.signals.some(signal => signal.signal === 'SIGKILL' && signal.pid === child.pid));
    } finally { space.remove(); }
});

test('enforces maxRuntime by revoking the process group', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space, { maxRuntimeSeconds: 1, ttlSeconds: 60 });
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        await until(() => space.timers.live().length === 1);
        assert.equal(space.timers.queue[0]?.milliseconds, 1000);
        space.timers.fire(0);
        await until(() => space.signals.some(signal => signal.signal === 'SIGKILL'));
        space.children[0]!.child.exit(null, 'SIGKILL');
        const outcome = await running;
        assert.equal(outcome.state, 'revoked');
        assert.equal(outcome.reason, 'max-runtime');
        assert.equal((await space.ledger.read(reservation.executionId))?.reason, 'max-runtime');
        assert.ok(space.signals.some(signal => signal.signal === 'SIGTERM'));
        assert.ok(space.signals.some(signal => signal.signal === 'SIGKILL'));
        assert.ok(space.auditLines('revoke').some(record => record.reason === 'max-runtime'));
    } finally { space.remove(); }
});

test('uses the earlier expiry as the deadline', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space, { ttlSeconds: 30, maxRuntimeSeconds: 30 });
        space.advance(25_000);
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        await until(() => space.timers.live().length === 1);
        assert.equal(space.timers.queue[0]?.milliseconds, 5000);
        space.timers.fire(0);
        await until(() => space.auditLines('revoke').length > 0);
        space.children[0]!.child.exit(null, 'SIGTERM');
        const outcome = await running;
        assert.equal(outcome.state, 'revoked');
        assert.equal(outcome.reason, 'expired');
    } finally { space.remove(); }
});

test('stops a running execution on manual revocation and task end', async () => {
    const space = setup();
    try {
        const { task, reservation } = await reserved(space);
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        assert.equal(await space.executor.revoke(reservation.executionId, 'manual'), true);
        space.children[0]!.child.exit(null, 'SIGKILL');
        assert.equal((await running).reason, 'manual');
        assert.equal(await space.executor.revoke(reservation.executionId, 'manual'), false);

        const second = await reserved(space);
        const secondRun = space.executor.start(second.reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 2);
        const stopping = space.executor.stopTask(second.task.id, 'task-end');
        await space.ledger.closeTask(second.task.id, 'task-end');
        space.children[1]!.child.exit(null, 'SIGTERM');
        await stopping;
        assert.equal((await secondRun).reason, 'task-end');
        await assert.rejects(space.ledger.reserve(second.task.id, space.capability()), (error: CapabilityDenied) => error.code === 'task-closed');
    } finally { space.remove(); }
});

test('records a cleanup failure without losing the consumed result and retries it', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        space.failSignalOnce('SIGKILL', Object.assign(new Error('kill failed'), { code: 'EPERM' }));
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        space.children[0]!.child.exit(0);
        const outcome = await running;
        assert.equal(outcome.state, 'consumed');
        assert.match(outcome.cleanupFailure ?? '', /kill failed/);
        assert.equal(space.executor.pendingCleanups(), 1);
        assert.ok(space.auditLines('cleanup-failure').length >= 1);
        space.failSignal(() => false, new Error('never'));
        const succeeded = space.signals.filter(signal => signal.signal === 'SIGKILL').length;
        assert.equal(await space.executor.retryCleanup(), 0);
        assert.equal(space.signals.filter(signal => signal.signal === 'SIGKILL').length, succeeded + 1);
    } finally { space.remove(); }
});

test('closes the process when the start audit cannot be written', async () => {
    const space = setup();
    class FlakyAudit extends CapabilityAudit {
        append(record: Parameters<CapabilityAudit['append']>[0]) {
            if (record.type === 'start') throw new Error('audit is down');
            super.append(record);
        }
    }
    const audit = new FlakyAudit(space.auditPath, { clock: () => 1000 });
    const ledger = new CapabilityLedger({ directory: join(space.root, 'other-state'), audit, clock: () => 1000 });
    const executor = new CapabilityExecutor({
        ledger, audit, systemReads: [process.execPath], clock: () => 1000,
        policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [join(space.root, 'other-state'), space.auditPath] },
        sandbox: async () => ({ argv: ['/bin/echo'], env: {} }),
        spawn: () => { const child = new FakeChild(9100); space.children.push({ child, argv: [], options: { cwd: space.work, env: {}, detached: true } }); return child; },
        timers: manualTimers(), killGraceMs: 0, signalGroup: (pid, signal) => space.signals.push({ pid, signal }), procStartTicks: () => 1,
    });
    try {
        const task = await ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const reservation = await ledger.reserve(task.id, space.capability());
        await assert.rejects(executor.start(reservation, { argv: ['/bin/echo'] }), (error: CapabilityDenied) => error.code === 'audit-unavailable');
        assert.ok(space.signals.some(signal => signal.signal === 'SIGKILL'));
        assert.equal((await ledger.read(reservation.executionId))?.state, 'revoked');
        audit.close();
    } finally { space.remove(); }
});

test('fails closed when the sandbox, spawn or profile rejects the run', async () => {
    const space = setup();
    try {
        const sandboxed = await reserved(space);
        space.failSandbox(new Error('srt is not initialized'));
        await assert.rejects(space.executor.start(sandboxed.reservation, { argv: ['/bin/echo'] }), (error: CapabilityDenied) => error.code === 'sandbox-failed');
        assert.equal((await space.ledger.read(sandboxed.reservation.executionId))?.state, 'revoked');
        assert.ok(space.auditLines('deny').some(record => record.reason === 'sandbox-failed'));

        const spawned = await reserved(space);
        space.failSandbox(undefined);
        space.failSpawn(new Error('exec failed'));
        await assert.rejects(space.executor.start(spawned.reservation, { argv: ['/bin/echo'] }), (error: CapabilityDenied) => error.code === 'spawn-failed');
        assert.equal((await space.ledger.read(spawned.reservation.executionId))?.state, 'revoked');

        const changed = await reserved(space);
        rmSync(space.work, { recursive: true, force: true });
        await assert.rejects(space.executor.start(changed.reservation, { argv: ['/bin/echo'] }), (error: CapabilityDenied) => ['path-changed', 'profile-rejected'].includes(error.code));
        assert.equal((await space.ledger.read(changed.reservation.executionId))?.state, 'revoked');
    } finally { space.remove(); }
});

test('rejects an invalid argv before touching the ledger', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        for (const spec of [
            { argv: [] },
            { argv: ['relative'] },
            { argv: [process.execPath, '\x00'] },
            { argv: Array.from({ length: 65 }, () => '/bin/echo') },
        ]) {
            await assert.rejects(space.executor.start(reservation, spec as ExecutionSpec), (error: CapabilityDenied) => error.code === 'invalid-capability');
        }
        assert.equal((await space.ledger.read(reservation.executionId))?.state, 'reserved');
    } finally { space.remove(); }
});

test('truncates long output and reaps only matching orphans', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        const executor = new CapabilityExecutor({
            ledger: space.ledger, audit: space.audit, systemReads: [process.execPath], clock: () => 1000,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [space.state, space.auditPath] },
            sandbox: async () => ({ argv: ['/bin/echo'], env: {} }),
            spawn: () => { const child = new FakeChild(9200); space.children.push({ child, argv: [], options: { cwd: space.work, env: {}, detached: true } }); return child; },
            timers: manualTimers(), killGraceMs: 0, signalGroup: (pid, signal) => space.signals.push({ pid, signal }), procStartTicks: () => 11, outputLimit: 5,
        });
        const running = executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        space.children[0]!.child.data('abcdefghij');
        space.children[0]!.child.exit(0);
        const outcome = await running;
        assert.ok(outcome.output.startsWith('abcde'));
        assert.ok(outcome.output.endsWith('[Output truncated]'));

        executor.restoreCleanup([{ executionId: 'exec-' + '1'.repeat(16), pid: 123, startTicks: 11 }]); await executor.retryCleanup();
        assert.ok(space.signals.some(signal => signal.pid === 123 && signal.signal === 'SIGKILL'));
        const before = space.signals.length;
        executor.restoreCleanup([{ executionId: 'exec-' + '2'.repeat(16), pid: 456, startTicks: 999 }]); await executor.retryCleanup();
        assert.equal(space.signals.length, before);
    } finally { space.remove(); }
});

test('keeps an orphan pending instead of killing it when its start time cannot be read', async () => {
    const space = setup();
    try {
        const executionId = 'exec-' + '3'.repeat(16);
        space.failStartTicks(new Error('cannot read /proc/<pid>/stat'));
        space.executor.restoreCleanup([{ executionId, pid: 321, startTicks: 55 }]); await space.executor.retryCleanup();
        assert.deepEqual(space.signals, []);
        assert.equal(space.executor.pendingCleanups(), 1);
        assert.ok(space.auditLines('cleanup-failure').some(record => record.executionId === executionId));
    } finally { space.remove(); }
});

test('treats an orphan whose process is already gone as stopped', async () => {
    const space = setup();
    try {
        for (const code of ['ESRCH', 'ENOENT']) {
            space.failStartTicks(Object.assign(new Error('no such process'), { code }));
            space.executor.restoreCleanup([{ executionId: 'exec-' + '4'.repeat(16), pid: 322, startTicks: 56 }]); await space.executor.retryCleanup();
            assert.equal(space.executor.pendingCleanups(), 0);
        }
        assert.deepEqual(space.signals, []);
    } finally { space.remove(); }
});

test('kills a pending orphan on retry only while its start time still matches', async () => {
    const space = setup();
    try {
        const executionId = 'exec-' + '5'.repeat(16);
        space.failStartTicks(new Error('cannot read /proc/<pid>/stat'));
        space.executor.restoreCleanup([{ executionId, pid: 654, startTicks: 77 }]); await space.executor.retryCleanup();
        assert.equal(space.executor.pendingCleanups(), 1);

        space.failStartTicks(undefined);
        space.setStartTicks(88);
        assert.equal(await space.executor.retryCleanup(), 0);
        assert.deepEqual(space.signals, []);
        assert.equal(space.executor.pendingCleanups(), 0);

        const second = 'exec-' + '6'.repeat(16);
        space.failStartTicks(new Error('cannot read /proc/<pid>/stat'));
        space.executor.restoreCleanup([{ executionId: second, pid: 655, startTicks: 99 }]); await space.executor.retryCleanup();
        assert.equal(space.executor.pendingCleanups(), 1);
        space.failStartTicks(undefined);
        space.setStartTicks(99);
        assert.equal(await space.executor.retryCleanup(), 0);
        assert.deepEqual(space.signals, [{ pid: 655, signal: 'SIGKILL' }]);
        assert.equal(space.executor.pendingCleanups(), 0);
    } finally { space.remove(); }
});

test('refuses a capability outside the session policy even when it was reserved directly', async () => {
    const space = setup();
    const outside = mkdtempSync(join(tmpdir(), 'hiraishi-outside-'));
    try {
        const task = await space.ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const capability = normalizeCapability({ runtime: { cwd: outside, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        const reservation = await space.ledger.reserve(task.id, capability);
        await assert.rejects(space.executor.start(reservation, { argv: ['/bin/echo'] }), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        assert.equal((await space.ledger.read(reservation.executionId))?.state, 'revoked');
        assert.equal(space.children.length, 0);
    } finally { rmSync(outside, { recursive: true, force: true }); space.remove(); }
});

test('applies the deadline before and during the sandbox build', async () => {
    const space = setup();
    try {
        let release!: () => void;
        space.gateSandbox(new Promise<void>(resolve => { release = resolve; }));
        const { reservation } = await reserved(space);
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.plans.length === 1);
        assert.equal(space.timers.live().length, 1);
        space.timers.fire(0);
        await until(() => space.auditLines('revoke').some(record => record.reason === 'max-runtime'));
        release();
        const outcome = await running;
        assert.equal(outcome.state, 'revoked');
        assert.equal(outcome.reason, 'max-runtime');
        assert.equal(space.children.length, 0);
    } finally { space.remove(); }

    const expired = setup();
    try {
        let release!: () => void;
        expired.gateSandbox(new Promise<void>(resolve => { release = resolve; }));
        const { reservation } = await reserved(expired, { ttlSeconds: 30, maxRuntimeSeconds: 30 });
        const running = expired.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => expired.plans.length === 1);
        expired.advance(31_000);
        release();
        const outcome = await running;
        assert.equal(outcome.state, 'revoked');
        assert.equal(outcome.reason, 'expired');
        assert.equal(expired.children.length, 0);
    } finally { expired.remove(); }
});

test('resolves when the process closes before the ledger start is recorded', async () => {
    const space = setup();
    try {
        space.closeImmediately();
        const { reservation } = await reserved(space);
        const outcome = await space.executor.start(reservation, { argv: ['/bin/echo'] });
        assert.equal(outcome.state, 'consumed');
        assert.equal(outcome.exitCode, 0);
        assert.equal(space.children.length, 1);
        assert.equal((await space.ledger.read(reservation.executionId))?.state, 'consumed');
    } finally { space.remove(); }
});

test('fails closed when the process start time cannot be read', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        space.failStartTicks(new Error('cannot read /proc'));
        await assert.rejects(space.executor.start(reservation, { argv: ['/bin/echo'] }), (error: CapabilityDenied) => error.code === 'spawn-failed');
        assert.ok(space.signals.some(signal => signal.signal === 'SIGKILL'));
        assert.equal((await space.ledger.read(reservation.executionId))?.state, 'revoked');
    } finally { space.remove(); }
});

test('truncates output at a complete UTF-8 boundary', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        const executor = new CapabilityExecutor({
            ledger: space.ledger, audit: space.audit, systemReads: [process.execPath], clock: () => 1000,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [space.state, space.auditPath] },
            sandbox: async () => ({ argv: ['/bin/echo'], env: {} }),
            spawn: () => { const child = new FakeChild(9300); space.children.push({ child, argv: [], options: { cwd: space.work, env: {}, detached: true } }); return child; },
            timers: manualTimers(), killGraceMs: 0, signalGroup: (pid, signal) => space.signals.push({ pid, signal }), procStartTicks: () => 11, outputLimit: 4,
        });
        const running = executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        space.children[0]!.child.data('あい');
        space.children[0]!.child.exit(0);
        const outcome = await running;
        assert.equal(outcome.output, 'あ\n[Output truncated]');
        assert.ok(!outcome.output.includes('\uFFFD'));
    } finally { space.remove(); }
});

test('a revocation that lands while a run is starting still kills the process group', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        const original = space.ledger.revokeTask.bind(space.ledger);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        // The revocation is issued while the executor has no entry yet and is committed only after markStarted.
        (space.ledger as unknown as { revokeTask: (...args: unknown[]) => Promise<string[]> }).revokeTask = async (...args: unknown[]) => {
            await gate;
            return original(args[0] as string, args[1] as string | undefined);
        };
        const stopping = space.executor.stopTask(reservation.taskId, 'task-end');
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        for (let attempt = 0; attempt < 200; attempt++) {
            if ((await space.ledger.read(reservation.executionId))?.stage === 'started') break;
            await new Promise(resolve => setImmediate(resolve));
        }
        release();
        await stopping;
        await until(() => space.signals.some(entry => entry.signal === 'SIGKILL'));
        space.children[0]!.child.exit(null, 'SIGKILL');
        try { await running; } catch { /* the run is revoked by the stop */ }
        assert.equal(space.signals.some(entry => entry.signal === 'SIGKILL'), true);
    } finally { space.remove(); }
});

test('the executor refuses a reservation whose task does not match the ledger record', async () => {
    const space = setup();
    try {
        const first = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
        const second = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
        const capability = space.capability();
        const reservation = await space.ledger.reserve(first.id, capability);
        await assert.rejects(space.executor.start({ ...reservation, taskId: second.id }, { argv: ['/bin/echo'] }),
            (error: CapabilityDenied) => error.code === 'digest-mismatch');
        assert.equal(space.children.length, 0);
    } finally { space.remove(); }
});

test('a process group that cannot be signalled is retried and remembered in the ledger', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        space.failSignal(signal => signal === 'SIGKILL', Object.assign(new Error('not permitted'), { code: 'EPERM' }));
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        space.children[0]!.child.exit(0);
        const outcome = await running;
        assert.equal(typeof outcome.cleanupFailure, 'string');
        assert.equal(space.executor.pendingCleanups(), 1);
        for (let attempt = 0; attempt < 100 && (await space.ledger.listCleanup()).length === 0; attempt++) await new Promise(resolve => setImmediate(resolve));
        assert.equal((await space.ledger.listCleanup()).length, 1);
        space.failSignal(() => false, new Error('unused'));
        assert.equal(await space.executor.retryCleanup(), 0);
        for (let attempt = 0; attempt < 100 && (await space.ledger.listCleanup()).length > 0; attempt++) await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(await space.ledger.listCleanup(), []);
    } finally { space.remove(); }
});

test('proxy credentials and JVM option passwords never reach the sandbox', async () => {
    const { executionEnvironment } = await import('./capability-executor.ts');
    const environment = executionEnvironment({
        PATH: '/usr/bin', HTTPS_PROXY: 'http://user:pass@proxy:8080', http_proxy: 'http://proxy:8080',
        JAVA_TOOL_OPTIONS: '-Djavax.net.ssl.trustStorePassword=hunter2', NO_PROXY: 'localhost',
        SSL_CERT_FILE: 'https://user:pass@example/ca.pem',
        API_TOKEN: 'secret', HOME: '/home/user',
    });
    assert.equal(environment.HTTPS_PROXY, undefined);
    // A proxy without credentials is still not part of the allow-list.
    assert.equal(environment.http_proxy, undefined);
    assert.equal(environment.JAVA_TOOL_OPTIONS, undefined);
    assert.equal(environment.SSL_CERT_FILE, undefined);
    assert.equal(environment.NO_PROXY, 'localhost');
    assert.equal(environment.API_TOKEN, undefined);
    assert.equal(environment.HOME, '/home/user');
});

test('SIGTERM waits for the grace timer and a second SIGTERM does not shorten it', async () => {
    const space = setup();
    try {
        const timers = manualTimers();
        const signals: NodeJS.Signals[] = [];
        const executor = new CapabilityExecutor({
            ledger: space.ledger, audit: space.audit, systemReads: [process.execPath], clock: () => 1000,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [space.state, space.auditPath] },
            sandbox: async () => ({ argv: ['/bin/echo'], env: {} as NodeJS.ProcessEnv }),
            spawn: ((argv: string[]) => { const child = new FakeChild(7000); space.children.push({ child, argv, options: { cwd: space.root, env: {} as NodeJS.ProcessEnv, detached: true } }); return child; }) as CapabilitySpawn,
            timers, killGraceMs: 50,
            signalGroup: (_pid, signal) => { signals.push(signal); },
            procStartTicks: () => 555,
        });
        const task = await space.ledger.openTask({ uses: 5, runtimeSeconds: 1000 });
        const capability = space.capability();
        const reservation = await space.ledger.reserve(task.id, capability);
        const running = executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length === 1);
        await executor.revoke(reservation.executionId, 'first');
        await executor.revoke(reservation.executionId, 'second');
        assert.deepEqual(signals, ['SIGTERM']);
        assert.equal(timers.live().length, 2);
        timers.fire(1);
        assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
        space.children[0]!.child.exit(null, 'SIGKILL');
        await running;
    } finally { space.remove(); }
});

test('a group whose leader is gone is still killed when members remain', async () => {
    const space = setup();
    try {
        const signals: NodeJS.Signals[] = [];
        const executor = new CapabilityExecutor({
            ledger: space.ledger, audit: space.audit, systemReads: [process.execPath], clock: () => 1000,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [space.state, space.auditPath] },
            sandbox: async () => ({ argv: ['/bin/echo'], env: {} as NodeJS.ProcessEnv }),
            spawn: (() => { throw new Error('unused'); }) as unknown as CapabilitySpawn,
            signalGroup: (pid, signal) => { signals.push(signal); if (pid !== 9000) throw new Error('unexpected group'); },
            procStartTicks: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); },
            processGroupStartTimes: () => [6001, 6002],
        });
        executor.restoreCleanup([{ executionId: 'exec-' + 'c'.repeat(16), pid: 9000, startTicks: 500 }]); await executor.retryCleanup();
        assert.deepEqual(signals, ['SIGKILL']);
        assert.equal(executor.pendingCleanups(), 0);
        await executor.retryCleanup();
    } finally { space.remove(); }
});

test('an unreadable /proc keeps the group pending instead of declaring it cleaned', async () => {
    const space = setup();
    try {
        const executionId = 'exec-' + '7'.repeat(16);
        const executor = new CapabilityExecutor({
            ledger: space.ledger, audit: space.audit, systemReads: [process.execPath], clock: () => 1000,
            policy: { networkMode: 'off', readOnly: [space.root], readWrite: [space.root], denyRead: [], protectedPaths: [space.state] },
            sandbox: async () => ({ argv: ['/bin/echo'], env: {} }),
            spawn: () => { throw new Error('no spawn expected'); },
            timers: manualTimers(), killGraceMs: 0,
            signalGroup: (pid, signal) => space.signals.push({ pid, signal }),
            // The leader is gone, and the group cannot be listed: that is not proof that the group is empty.
            procStartTicks: () => { throw Object.assign(new Error('no such process'), { code: 'ENOENT' }); },
            processGroupStartTimes: () => { throw new Error('/proc is unreadable'); },
        });
        executor.restoreCleanup([{ executionId, pid: 901, startTicks: 5 }]); await executor.retryCleanup();
        assert.deepEqual(space.signals, []);
        assert.equal(executor.pendingCleanups(), 1);
        assert.ok(space.auditLines('cleanup-failure').some(record => record.executionId === executionId));
    } finally { space.remove(); }
});

test('a pending group with an unknown start time is recorded once and dropped from the retry set', async () => {
    const space = setup();
    try {
        const executionId = 'exec-' + '8'.repeat(16);
        space.executor.restoreCleanup([{ executionId, pid: 902 }]);
        // The group cannot be told apart from a recycled pid, so it is never signalled. Retrying it forever would write
        // one audit line per pass and resolve nothing, so the first pass records it and removes it from the retry set.
        assert.equal(await space.executor.retryCleanup(), 0);
        assert.equal(space.executor.pendingCleanups(), 0);
        assert.deepEqual(space.signals, []);
        assert.equal(space.auditLines('cleanup-failure').filter(record => record.executionId === executionId).length, 1);
        assert.equal(await space.executor.retryCleanup(), 0);
        assert.equal(space.auditLines('cleanup-failure').filter(record => record.executionId === executionId).length, 1);
    } finally { space.remove(); }
});

test('a revocation that lands before the spawn prevents the spawn', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        const read = space.ledger.read.bind(space.ledger);
        (space.ledger as unknown as { read: (id: string) => Promise<unknown> }).read = async (id: string) => {
            const record = await read(id);
            // The abort arrives while the ledger is being read, before the process is created.
            await space.executor.revoke(id, 'cancelled');
            return record;
        };
        const outcome = await space.executor.start(reservation, { argv: ['/bin/echo', 'never'] });
        assert.equal(outcome.state, 'revoked');
        assert.equal(outcome.reason, 'cancelled');
        assert.equal(space.children.length, 0);
    } finally { space.remove(); }
});

test('a path that changes while the sandbox is built is refused before the spawn', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        // The grant is the real directory when it is authorized; by the time the sandbox is built it has been replaced by
        // a symlink, so the path the execution would receive is no longer the path that was authorized.
        const moved = join(space.root, 'moved');
        space.gateSandbox((async () => {
            renameSync(space.work, moved);
            symlinkSync(moved, space.work);
        })());
        await assert.rejects(space.executor.start(reservation, { argv: ['/bin/echo'] }),
            (error: CapabilityDenied) => error.code === 'path-changed');
        assert.equal(space.children.length, 0);
    } finally { space.remove(); }
});

test('revoke and stopAll stop the process in memory before writing the ledger', async () => {
    const space = setup();
    try {
        // A lock held by another process makes every ledger write fail; the process must still be stopped.
        const runOnce = async (kind: 'revoke' | 'stopAll') => {
            const task = await space.ledger.openTask({ uses: 2, runtimeSeconds: 100 });
            const reservation = await space.ledger.reserve(task.id, space.capability());
            const before = space.children.length;
            const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
            await until(() => space.children.length > before);
            const child = space.children[before]!;
            writeFileSync(join(space.state, 'ledger.lock'), JSON.stringify({ pid: 999_999 }));
            try {
                if (kind === 'revoke') await assert.rejects(space.executor.revoke(reservation.executionId, 'manual'));
                else await assert.rejects(space.executor.stopAll('manual'));
                assert.equal(space.signals.some(entry => entry.pid === child.child.pid), true);
            } finally { rmSync(join(space.state, 'ledger.lock'), { force: true }); }
            child.child.exit(null);
            await running.catch(() => undefined);
        };
        await runOnce('revoke');
        await runOnce('stopAll');
    } finally { space.remove(); }
});

test('a closed executor no longer reacts to a ledger revocation', async () => {
    const space = setup();
    try {
        const { reservation } = await reserved(space);
        const running = space.executor.start(reservation, { argv: ['/bin/echo'] });
        await until(() => space.children.length > 0);
        const child = space.children[0]!;
        space.executor.close();
        // The subscription is released, so the ledger's notification cannot reach a closed executor.
        await space.ledger.revoke(reservation.executionId, 'manual');
        assert.equal(space.signals.some(entry => entry.pid === child.child.pid), false);
        child.child.exit(null);
        await running.catch(() => undefined);
    } finally { space.remove(); }
});
