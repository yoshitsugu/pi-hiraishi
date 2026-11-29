import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAuthzPolicy, CapabilityAuthz, requestFor } from './authz.ts';
import { CapabilityDenied } from './capability.ts';
import { CapabilityRuntime } from './capability-runtime.ts';
import { CapabilityAudit } from './capability-audit.ts';
import type { CapabilitySpawn } from './capability-executor.ts';
import { ceilingViolations, sandboxPaths, srtPackageRoot, validateConfig, within } from './policy.ts';
import { expand } from './policy.ts';
import { canonicalPath } from './policy.ts';
import hiraishi from './hiraishi.ts';
import { SandboxSession } from './session.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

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

// A gate is built from the sets its session was launched with; a test builds them the same way.
function launchSets(config: ReturnType<typeof validateConfig>, cwd: string, base: string) {
    const session = mkdtempSync(join(base, 'session-'));
    for (const name of ['work', 'home']) mkdirSync(join(session, name));
    return sandboxPaths({
        cwd: canonicalPath(cwd), config, temp: join(session, 'work'), home: join(session, 'home'), srtRoot: srtPackageRoot,
        runtimeRoot: fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, ''), configPath: join(session, 'config.json'),
    });
}

// The grants a parent's host bridge passes to a child its gate authorized.
const parentGrants = (auditPath: string, stateDir: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ parent: { gate: { auditPath, stateDir, authorizationId: 'auth-' + 'c'.repeat(16) } }, ...extra });

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-authz-int-'));
    const work = join(root, 'work');
    const secret = join(work, 'secret');
    const state = join(root, 'state');
    mkdirSync(secret, { recursive: true });
    mkdirSync(state, { mode: 0o700 });
    const config = validateConfig({
        readWrite: [work], denyRead: [secret],
        authz: { enabled: true, stateDir: state, limits: { copyFiles: 10, copyBytes: 1024 * 1024, maxAuthorizationsPerTask: 100 } },
    });
    let now = 1_000_000;
    const make = (): CapabilityAuthz => new CapabilityAuthz({
        config, cwd: work, directory: state, auditPath: join(state, 'audit.jsonl'), clock: () => now, lockTimeoutMs: 1000,
        paths: launchSets(config, work, root),
    });
    return {
        root, work, secret, state, config,
        make,
        audit: () => readFileSync(join(state, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
        close: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('all seven entries produce authorize/settle pairs and the delegation line', async () => {
    const space = setup();
    try {
        const authz = space.make();
        try {
            await authz.start();
            await authz.beginTurn();
            const inputs: [Parameters<CapabilityAuthz['enter']>[0], unknown][] = [
                ['read', { path: join(space.work, 'file.txt') }],
                ['write', { path: join(space.work, 'new.txt') }],
                ['edit', { path: join(space.work, 'new.txt') }],
                ['bash', { command: 'true' }],
                ['user_bash', { command: '!true', path: space.work }],
                ['host', { command: 'demo', operation: 'run' }],
                ['subagent', { permissions: { readOnly: [space.work], readWrite: [space.work] } }],
            ];
            writeFileSync(join(space.work, 'file.txt'), 'x');
            const handles = [];
            for (const [entry, input] of inputs) {
                const handle = await authz.enter(entry, input, entry === 'user_bash' ? { cwd: space.work } : {});
                assert.equal(handle.entry, entry);
                // Inside a turn user_bash shares the turn's task, so the call itself opens nothing.
                if (entry === 'user_bash') assert.equal(handle.openedTask, false);
                await authz.finish(handle, true);
                handles.push(handle);
            }
            const lines = space.audit();
            const authorize = lines.filter(line => line.type === 'authorize');
            const settle = lines.filter(line => line.type === 'settle');
            assert.equal(authorize.length, 7);
            assert.equal(settle.length, 7);
            for (const handle of handles) {
                const issued = authorize.filter(line => line.authorizationId === handle.authorizationId);
                const settled = settle.filter(line => line.authorizationId === handle.authorizationId);
                assert.equal(issued.length, 1, `authorize for ${handle.entry}`);
                assert.equal(settled.length, 1, `settle for ${handle.entry}`);
                assert.equal(String(settled[0]!.reason).includes(`entry:${handle.entry}`), true);
            }
            await authz.endTurn();
            assert.deepEqual(await authz.runtime.listRunning(), []);
        } finally { authz.close(); }
    } finally { space.close(); }
});

test('denied bodies are refused while their siblings pass, and the refusals are audited', async () => {
    const space = setup();
    try {
        const authz = space.make();
        try {
            await authz.start();
            await authz.beginTurn();
            writeFileSync(join(space.work, 'file.txt'), 'x');
            writeFileSync(join(space.secret, 'key'), 'k');
            const ok = await authz.enter('read', { path: join(space.work, 'file.txt') });
            await authz.settle(ok, true);
            await assert.rejects(authz.enter('read', { path: join(space.secret, 'key') }), (error: CapabilityDenied) => error.code === 'policy-ceiling');
            const refused = space.audit().filter(line => line.type === 'gate-refused');
            assert.equal(refused.length, 1);
            assert.equal(String(refused[0]!.reason).includes('entry:read; code:policy-ceiling'), true);
            await authz.endTurn();
        } finally { authz.close(); }
    } finally { space.close(); }
});

test('endTask terminates the capability executor and refuses new records (the existing runner is not touched)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-authz-run-'));
    const work = join(root, 'work');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    const children: FakeChild[] = [];
    const signals: { pid: number; signal: NodeJS.Signals }[] = [];
    const runtime = new CapabilityRuntime({
        directory: state, systemReads: [process.execPath], lockTimeoutMs: 1000, killGraceMs: 0,
        policy: { networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state] },
        sandbox: async () => ({ argv: ['/bin/true'], env: {} as NodeJS.ProcessEnv }),
        spawn: ((argv: string[]) => { const child = new FakeChild(7000 + children.length); children.push(child); return child; }) as CapabilitySpawn,
        signalGroup: (pid: number, signal: NodeJS.Signals) => signals.push({ pid, signal }),
        procStartTicks: () => 42,
    });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 1, runtimeSeconds: 100 });
        assert.equal((await runtime.readTask(task.id))?.remainingUses, 1);
        const running = runtime.run(task.id, { runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }, { argv: ['/bin/true'] });
        await until(() => children.length === 1);
        await runtime.endTask(task.id);
        await until(() => signals.some(entry => entry.signal === 'SIGKILL' && entry.pid === children[0]!.pid));
        children[0]!.exit(null);
        assert.equal((await running).reason, 'task-end');
        // The end is a terminal record: the task is closed and cannot be reused by a later turn.
        assert.notEqual((await runtime.readTask(task.id))?.closedAt, undefined);
        await assert.rejects(runtime.reserve(task.id, { runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }),
            (error: CapabilityDenied) => error.code === 'task-closed');
        await assert.rejects(runtime.authorize(task.id, { runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } }),
            (error: CapabilityDenied) => error.code === 'task-closed');
    } finally { runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test('delegation is judged once against ceilingOf, and never again by the gate', () => {
    const ceiling = { networkMode: 'off' as const, readOnly: ['/work'], readWrite: ['/work'] };
    assert.deepEqual(ceilingViolations({ readOnly: ['/work/sub'] }, ceiling), []);
    assert.equal(ceilingViolations({ readOnly: ['/etc'] }, ceiling).length, 1);
    // Delegation is judged once, by runSubagent / the host bridge, against ceilingOf(). The gate maps a host entry to the
    // session it is called from and never refuses the child cwd, because that is the bridge's decision (with its own
    // approval dialog) and refusing first would remove the dialog.
    const state = mkdtempSync(join(tmpdir(), 'hiraishi-host-ceiling-'));
    try {
        const policy = buildAuthzPolicy(validateConfig({ maxReadWrite: [canonicalPath(homedir())] }), { roots: { read: [state], write: [state] } }, state, join(state, 'audit.jsonl'));
        const request = requestFor('host', { command: 'demo', operation: 'run', cwd: canonicalPath(homedir()) }, state, policy) as { fs: { read: string[] } };
        assert.deepEqual(request.fs.read, [canonicalPath(state)]);
    } finally { rmSync(state, { recursive: true, force: true }); }
});

test('a host delegation line names the child and carries the parent authorization', async () => {
    const space = setup();
    try {
        const authz = space.make();
        try {
            await authz.start();
            await authz.beginTurn();
            const handle = await authz.enter('host', { command: 'demo', operation: 'run', name: 'worker' });
            await authz.recordDelegation('host', 'demo run worker', handle);
            await authz.settle(handle, true);
            const delegation = space.audit().find(line => line.type === 'delegation')!;
            assert.equal(delegation.authorizationId, handle.authorizationId);
            assert.equal(delegation.taskId, handle.taskId);
            assert.equal(String(delegation.reason).includes('child:demo run worker'), true);
            await authz.endTurn();
        } finally { authz.close(); }
    } finally { space.close(); }
});

// ---------------------------------------------------------------------------------------------------------------
// End-to-end wiring: the real extension, a fake pi, and a fake SandboxSession. Nothing below reaches SRT, so the
// actual guards and gates in hiraishi.ts are exercised rather than a helper that mirrors them.
// ---------------------------------------------------------------------------------------------------------------

const sessionPrototype = SandboxSession.prototype as unknown as Record<string, unknown>;
const savedSession = {
    start: sessionPrototype.start, stop: sessionPrototype.stop, request: sessionPrototype.request,
};

// Every sandbox the extension opens (the top-level session and each subagent child) records the sets it was launched
// with, so a wiring test can assert what those sessions deny without running SRT.
const launchedPaths: { stateDir?: string; auditPath?: string; denyRead: string[] }[] = [];

function installFakeSession(): void {
    sessionPrototype.start = async function (this: Record<string, unknown>) {
        const directory = mkdtempSync(join(tmpdir(), 'hiraishi-fake-'));
        for (const name of ['work', 'home', 'runtime']) mkdirSync(join(directory, name), { mode: 0o700 });
        this['directory'] = directory;
        // The real launch() computes the sets once and hands the same object to the runner and the gate.
        const { sandboxPaths, srtPackageRoot } = await import('./policy.ts');
        this['pathSets'] = sandboxPaths({
            cwd: this['cwd'] as string, config: this['config'] as never, temp: join(directory, 'work'), home: join(directory, 'home'),
            agentDir: this['agentDir'] as string, srtRoot: srtPackageRoot,
            runtimeRoot: fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, ''), configPath: this['configPath'] as string,
            ...(this['authzState'] ? { authzState: this['authzState'] as { stateDir: string; auditPath: string } } : {}),
        });
        const sets = this['pathSets'] as { binds: { denyRead: string[] } };
        launchedPaths.push({
            ...(this['authzState'] ? (this['authzState'] as { stateDir: string; auditPath: string }) : {}),
            denyRead: [...sets.binds.denyRead],
        });
        this['state'] = 'ready';
    };
    sessionPrototype.stop = async function (this: Record<string, unknown>) {
        const directory = this['directory'] as string | undefined;
        this['state'] = 'stopped';
        if (directory) { rmSync(directory, { recursive: true, force: true }); this['directory'] = undefined; }
        this['pathSets'] = undefined;
    };
    sessionPrototype.request = async function (request: { op: string; path?: string }) {
        // A read is answered from the real file so the edit tool sees the content it expects; everything else is a
        // successful no-op, because the point of this harness is the wiring, not the file transfer.
        const data = request.op === 'read' && request.path ? readFileSync(request.path) : Buffer.from('ok');
        return { type: 'result', id: 0, exitCode: 0, data: data.toString('base64') };
    };
}

function restoreSession(): void {
    sessionPrototype.start = savedSession.start;
    sessionPrototype.stop = savedSession.stop;
    sessionPrototype.request = savedSession.request;
}

function wiring(options: { flags?: Record<string, string>; config?: Record<string, unknown>; complete?: (call: number) => unknown } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-wiring-'));
    const work = join(root, 'work');
    const state = join(root, 'state');
    mkdirSync(work);
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(join(work, 'a.txt'), 'x');
    const configPath = join(root, 'config.json');
    writeFileSync(configPath, JSON.stringify({
        readWrite: [work],
        hostCommands: [
            { name: 'echo', path: '/bin/echo', operations: [{ name: 'run', argv: ['hello'] }, { name: 'task', argv: ['{task}'] }] },
            { name: 'false', path: '/bin/false', operations: [{ name: 'run', argv: ['x'] }] },
            { name: 'child', path: '/bin/echo', operations: [
                { name: 'run', argv: ['{hiraishi}', '--hiraishi-grants', '{grants}'] },
                { name: 'cwd', argv: ['{hiraishi}', '--hiraishi-grants', '{grants}', '{cwd}'] },
            ] },
        ],
        authz: { enabled: true, stateDir: state, limits: { copyFiles: 10, copyBytes: 1024 * 1024, maxAuthorizationsPerTask: 100 } },
        ...(options.config ?? {}),
    }));
    const handlers = new Map<string, any>();
    const tools = new Map<string, any>();
    const registeredFlags = new Set<string>();
    const statuses: string[] = [];
    // pi's own rules, which the fake must keep: getFlag answers only for a flag that has been registered, and the
    // registration happens inside the extension factory. A factory-time read of --hiraishi-grants is therefore
    // undefined, and only a read from a later hook (session_start) sees the value.
    const pi = {
        on: (name: string, callback: unknown) => { handlers.set(name, callback); },
        registerTool: (tool: any) => { tools.set(tool.name, { ...tool, sourceInfo: { source: 'extension', path: new URL('./hiraishi.ts', import.meta.url).pathname } }); },
        getAllTools: () => [...tools.values()],
        registerCommand: () => undefined,
        registerFlag: (name: string) => { registeredFlags.add(name); },
        getFlag: (name: string) => registeredFlags.has(name) ? options.flags?.[name] : undefined,
    } as unknown as ExtensionAPI;
    const previousConfig = process.env.HIRAISHI_CONFIG;
    // The extension reads the config path once, when it is installed, so the environment has to point at this fixture
    // before hiraishi(pi) runs.
    process.env.HIRAISHI_CONFIG = configPath;
    const notices: string[] = [];
    // A model is registered so a subagent call can reach its own validation instead of stopping at "no model": the
    // point of these tests is the wiring, and the fake session never runs SRT.
    const model = { provider: 'test', id: 'test', input: ['text'] };
    let completions = 0;
    const ctx: any = {
        cwd: work, hasUI: false, shutdown() {}, signal: new AbortController().signal, model,
        modelRegistry: { find: () => model, complete: async () => options.complete?.(completions++) ?? ({ stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }) },
        tools: [{ name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: {} } }],
        ui: { setStatus: (_key: string, text: string) => statuses.push(text), notify: (text: string) => notices.push(text), select: async () => undefined },
        // pi runs a nested tool call through the same pipeline a model call takes: the tool_call hook, then the tool.
        executeTool: async (name: string, args: unknown) => {
            const verdict = handlers.get('tool_call')({ toolName: name, input: args }, ctx);
            if (verdict?.block) return { result: { content: [{ type: 'text', text: verdict.reason }] }, isError: true };
            try { return { result: await tools.get(name).execute('nested', args, undefined, undefined, ctx), isError: false }; }
            catch (error) { return { result: { content: [{ type: 'text', text: (error as Error).message }] }, isError: true }; }
        },
    };
    hiraishi(pi);
    // The ledger is per instance: <stateDir>/instances/<instanceId>/ledger.json. The id is fixed per process (pid + start
    // time + random), so one configuration can be used by two processes without contending for one owner lease.
    const instanceDirectories = () => readdirSync(join(state, 'instances'));
    const instance = () => join(state, 'instances', instanceDirectories()[0]!);
    const ledger = () => JSON.parse(readFileSync(join(instance(), 'ledger.json'), 'utf8'));
    const audit = () => {
        try {
            const directory = join(state, 'audit');
            const name = readdirSync(directory).find(entry => entry.endsWith('.jsonl'))!;
            return readFileSync(join(directory, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        } catch { return []; }
    };
    return {
        root, work, state, instance, configPath, handlers, tools, ctx, notices, statuses, ledger, audit,
        openTasks: () => Object.values(ledger().tasks as Record<string, { closedAt?: number }>).filter(task => task.closedAt === undefined),
        remove: () => {
            if (previousConfig === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = previousConfig;
            rmSync(root, { recursive: true, force: true });
        },
    };
}

test('the real extension wires every entry through the gate, end to end', async () => {
    const h = wiring();
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        // The top-level session must deny the gate's state directory; the gate's own protectedPaths cannot help a process
        // whose bash grant covers it, so this is an explicit session input.
        assert.equal(launchedPaths.length, 1);
        assert.equal(launchedPaths[0]!.stateDir, canonicalPath(h.state));
        assert.ok(launchedPaths[0]!.denyRead.includes(canonicalPath(h.state)));
        const run = (name: string, input: unknown) => h.tools.get(name).execute('call', input, undefined, undefined, h.ctx);
        await run('read', { path: join(h.work, 'a.txt') });
        await run('write', { path: join(h.work, 'b.txt'), content: 'y' });
        await run('edit', { path: join(h.work, 'a.txt'), edits: [{ oldText: 'x', newText: 'z' }] });
        await run('bash', { command: 'true' });
        // Outside a turn: user_bash, host and subagent each open and close their own task.
        await h.handlers.get('user_bash')({}, h.ctx).operations.exec('true', h.work, { onData() {} });
        const host = await run('hiraishi_host', { command: 'echo', operation: 'run' });
        assert.equal(host.details.status, 'complete', JSON.stringify(host.content));
        // An operation that launches this extension records the delegation before the child can start.
        const child = await run('hiraishi_host', { command: 'child', operation: 'run' });
        assert.equal(child.details.status, 'complete', JSON.stringify(child.content));
        await run('hiraishi_subagent', { task: 'review', mode: 'review' });
        // Every session this process opened, including the subagent's child, was told to deny the gate's state.
        assert.equal(launchedPaths.length >= 2, true);
        for (const launch of launchedPaths) assert.equal(launch.denyRead.includes(canonicalPath(h.state)), true);
        const lines = h.audit();
        const authorize = lines.filter(line => line.type === 'authorize');
        const settle = lines.filter(line => line.type === 'settle');
        assert.equal(new Set(authorize.map(line => line.authorizationId)).size, 8);
        assert.equal(new Set(settle.map(line => line.authorizationId)).size, 8);
        const delegation = lines.filter(line => line.type === 'delegation').map(line => String(line.reason));
        assert.equal(delegation.length, 2);
        assert.ok(delegation.some(reason => reason.includes('child:hiraishi_subagent')));
        assert.ok(delegation.some(reason => reason.includes('child:child run')));
        // Every entry was a just-in-time task here, and every one of them is closed.
        assert.deepEqual(h.openTasks(), []);
        const instance = h.instance();
        await h.handlers.get('session_shutdown')();
        // Nothing was left open, so the instance removes its own directory instead of waiting for a later adoption.
        assert.equal(existsSync(instance), false);
    } finally {
        restoreSession();
        h.remove();
    }
});

test('a shutdown failure does not make the next session unusable', async () => {
    const h = wiring();
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        await h.handlers.get('agent_start')();
        // The ledger cannot be read, so closing the turn fails. The file is restored afterwards, which is what the next
        // session needs: the point is that one failed shutdown must not poison the retirement that every start awaits.
        const ledgerPath = join(h.instance(), 'ledger.json');
        const saved = readFileSync(ledgerPath);
        writeFileSync(ledgerPath, '{ not json');
        await h.handlers.get('session_shutdown')();
        writeFileSync(ledgerPath, saved);
        // The failed close is recorded but must not be awaited by the next start.
        await h.handlers.get('session_start')({}, h.ctx);
        await h.tools.get('read').execute('call', { path: join(h.work, 'a.txt') }, undefined, undefined, h.ctx);
        assert.equal(h.notices.some(text => /Hiraishi authz is unavailable/.test(text)), false);
        await h.handlers.get('session_shutdown')();
    } finally {
        restoreSession();
        h.remove();
    }
});

test('a subagent entry records the delegation and leaves workspace validation in one place', async () => {
    const h = wiring();
    installFakeSession();
    try {
        mkdirSync(join(h.work, 'sub'));
        writeFileSync(join(h.work, 'sub', 'a.txt'), 'x');
        await h.handlers.get('session_start')({}, h.ctx);
        await h.tools.get('hiraishi_subagent').execute('call',
            { task: 'review', permissions: { reason: 'test', workspace: join(h.work, 'sub') } }, undefined, undefined, h.ctx);
        // The entry is recorded against the session the tool call runs in, and the delegation line names the workspace
        // the child will use.
        const delegation = h.audit().filter(line => line.type === 'delegation');
        assert.equal(delegation.length, 1);
        assert.equal(String(delegation[0]!.reason).includes(`workspace=${join(h.work, 'sub')}`), true);
        // A workspace outside the parent cwd is refused by runSubagent with a structured result, exactly as it is with
        // authz disabled: the gate no longer evaluates the child's cwd before runSubagent can.
        const outside = await h.tools.get('hiraishi_subagent').execute('call',
            { task: 'review', permissions: { reason: 'test', workspace: join(h.root, 'elsewhere') } }, undefined, undefined, h.ctx);
        assert.equal(outside.details.status, 'failed');
        assert.equal(h.openTasks().length, 0);
        await h.handlers.get('session_shutdown')();
    } finally {
        restoreSession();
        h.remove();
    }
});

test('a tool call is refused while the gate is configured but unavailable', async () => {
    const h = wiring();
    installFakeSession();
    try {
        // An owner record that names a pid this process cannot prove is gone (no start time: "unknown") makes the gate's
        // own start fail; the sandbox itself still comes up.
        const layout = (await import('./policy.ts')).authzDirectories(validateConfig({
            authz: { enabled: true, stateDir: h.state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } },
        }));
        mkdirSync(layout.directory, { recursive: true, mode: 0o700 });
        writeFileSync(join(layout.directory, 'owner.json'), JSON.stringify({ pid: process.pid, at: 1 }));
        await h.handlers.get('session_start')({}, h.ctx);
        const verdict = h.handlers.get('tool_call')({ toolName: 'read' }, h.ctx);
        assert.equal(verdict.block, true);
        assert.match(String(verdict.reason), /authz is unavailable/);
        // The refusal is recorded with the cause the gate found, not a generic code.
        const refused = h.audit().filter(line => line.type === 'gate-refused').map(line => String(line.reason));
        assert.equal(refused.some(reason => reason.startsWith('entry:authz; code:ledger-owned; tool:read;')), true, JSON.stringify(refused));
        await h.handlers.get('session_shutdown')();
    } finally {
        restoreSession();
        h.remove();
    }
});

test('a child whose grants name its parent\'s gate keeps its own gate off', async () => {
    // The log's parent directory is part of the audit's contract (the gate refuses a parent anyone else may write), so this
    // test owns it instead of borrowing whatever the environment's TMPDIR happens to be.
    const parent = mkdtempSync(join(tmpdir(), 'hiraishi-delegated-'));
    const childLog = join(parent, 'delegated.jsonl');
    const h = wiring({ flags: { 'hiraishi-grants': parentGrants(childLog, parent) } });
    installFakeSession();
    try {
        // The value is only visible because the fake pi models pi's registration rule; a factory-time read would return
        // undefined and the child would start its own gate.
        await h.handlers.get('session_start')({}, h.ctx);
        // The status line says delegated, and no gate was created for the instance.
        assert.equal(h.statuses.some(text => text.includes('authz:delegated')), true);
        assert.equal(existsSync(join(h.state, 'instances')), false);
        const lines = readFileSync(childLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        assert.deepEqual(lines.map(line => line.type), ['delegation']);
        assert.equal(String(lines[0]!.reason).includes('child:delegated'), true);
        // An entry runs without an authorization record, because this session has no gate.
        await h.tools.get('read').execute('call', { path: join(h.work, 'a.txt') }, undefined, undefined, h.ctx);
        assert.deepEqual(h.audit(), []);
        await h.handlers.get('session_shutdown')();
    } finally {
        restoreSession();
        h.remove();
        rmSync(parent, { recursive: true, force: true });
    }
});

test('a delegated child whose delegation line cannot be written does not start its session', async () => {
    const open = mkdtempSync(join(tmpdir(), 'hiraishi-open-'));
    chmodSync(open, 0o777);
    const childLog = join(open, 'delegated.jsonl');
    const h = wiring({ flags: { 'hiraishi-grants': parentGrants(childLog, open) } });
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        // The line is the only record that this process runs without a gate, so a log that cannot be opened ends the
        // session: nothing is written silently, nothing runs untraced, and the reason reaches the user.
        assert.equal(existsSync(childLog), false);
        assert.equal(h.statuses.some(text => text.includes('authz:delegated')), false);
        assert.equal(h.notices.filter(text => /Hiraishi unavailable/.test(text) && text.includes(open)).length, 1);
        await assert.rejects(h.tools.get('read').execute('call', { path: join(h.work, 'a.txt') }, undefined, undefined, h.ctx), /mode 0700/);
        const verdict = h.handlers.get('tool_call')({ toolName: 'read' }, h.ctx);
        assert.equal(verdict.block, true);
        assert.match(String(verdict.reason), /delegation line/);
        assert.match(String(verdict.reason), /mode 0700/);
    } finally {
        restoreSession();
        h.remove();
        chmodSync(open, 0o700);
        rmSync(open, { recursive: true, force: true });
    }
});

test('a gate whose first start failed recovers on the next entry without a new session', async () => {
    const h = wiring();
    installFakeSession();
    try {
        // An owner record that cannot be proved gone makes the gate's own recovery fail while the sandbox comes up.
        const layout = (await import('./policy.ts')).authzDirectories(validateConfig({
            authz: { enabled: true, stateDir: h.state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 10 } },
        }));
        mkdirSync(layout.directory, { recursive: true, mode: 0o700 });
        writeFileSync(join(layout.directory, 'owner.json'), JSON.stringify({ pid: process.pid, at: 1 }));
        await h.handlers.get('session_start')({}, h.ctx);
        assert.equal(h.handlers.get('tool_call')({ toolName: 'read' }, h.ctx).block, true);
        // The reason for the failure is gone. The gate was kept, so the next turn's availability retry makes it usable
        // again; a session that never had a turn recovers on the entry itself.
        rmSync(join(layout.directory, 'owner.json'), { force: true });
        await h.tools.get('read').execute('call', { path: join(h.work, 'a.txt') }, undefined, undefined, h.ctx);
        assert.equal(h.audit().some(line => line.type === 'authorize'), true);
        assert.equal(h.audit().some(line => line.type === 'settle'), true);
        await h.handlers.get('session_shutdown')();
    } finally {
        restoreSession();
        h.remove();
    }
});

// ---------------------------------------------------------------------------------------------------------------
// Wiring through the real extension: each test drives hiraishi.ts with the fake pi above, so what is checked is the
// decision the extension actually makes, not a helper that mirrors it.
// ---------------------------------------------------------------------------------------------------------------

const run = (h: ReturnType<typeof wiring>, name: string, input: unknown) => h.tools.get(name).execute('call', input, undefined, undefined, h.ctx);
const settles = (h: ReturnType<typeof wiring>, entry: string) => h.audit().filter(line => line.type === 'settle' && String(line.reason).includes(`entry:${entry}`)).map(line => line.state);

test('a child started by the host bridge is told, in its grants, which gate and which authorization cover it', async () => {
    const h = wiring();
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        // /bin/echo prints the argv it was given, so the result is the child's command line.
        const result = await run(h, 'hiraishi_host', { command: 'child', operation: 'run' });
        assert.equal(result.details.status, 'complete');
        const [path, flag, grants] = String(result.content[0].text).trim().split(' ');
        assert.match(path!, /hiraishi\.ts$/);
        assert.equal(flag, '--hiraishi-grants');
        const layout = (await import('./policy.ts')).authzDirectories(validateConfig({
            authz: { enabled: true, stateDir: h.state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } },
        }));
        const host = h.audit().filter(line => line.type === 'authorize' && String(line.reason).includes('entry:host'));
        assert.deepEqual(JSON.parse(grants!).parent, { gate: { auditPath: layout.auditPath, stateDir: layout.stateDir, authorizationId: host.at(-1)!.authorizationId } });
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('a session whose gate is off tells its child nothing about a gate, even with a state directory configured', async () => {
    const h = wiring({ config: { authz: { enabled: false, stateDir: '/nonexistent-state', limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } } } });
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        const result = await run(h, 'hiraishi_host', { command: 'child', operation: 'run' });
        assert.equal(result.details.status, 'complete', JSON.stringify(result.content));
        assert.deepEqual(JSON.parse(String(result.content[0].text).trim().split(' ')[2]!).parent, {});
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('the host gate settles with what the command did and records the child workspace it was given', async () => {
    const h = wiring();
    installFakeSession();
    try {
        mkdirSync(join(h.work, 'sub'));
        await h.handlers.get('session_start')({}, h.ctx);
        assert.equal((await run(h, 'hiraishi_host', { command: 'echo', operation: 'run' })).details.status, 'complete');
        assert.equal((await run(h, 'hiraishi_host', { command: 'false', operation: 'run' })).details.status, 'failed');
        // The record says whether the command ran: one that ran and failed may still have had its effects, and a request
        // that never reached the command (a task the operation requires is missing) is revoked.
        assert.equal((await run(h, 'hiraishi_host', { command: 'echo', operation: 'task' })).details.status, 'blocked');
        assert.deepEqual(settles(h, 'host'), ['consumed', 'consumed', 'revoked']);
        // The delegation line names the workspace the child actually received: the resolved path, not the spelling.
        const result = await run(h, 'hiraishi_host', { command: 'child', operation: 'cwd', cwd: `${h.work}/./sub/` });
        assert.equal(result.details.status, 'complete');
        const delegation = h.audit().filter(line => line.type === 'delegation').map(line => String(line.reason));
        assert.deepEqual(delegation, [`entry:host; code:ok; child:child cwd cwd=${canonicalPath(join(h.work, 'sub'))}`]);
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('a subagent settles with its outcome and records a delegation only for a child that starts', async () => {
    const h = wiring();
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        assert.equal((await run(h, 'hiraishi_subagent', { task: 'review' })).details.status, 'complete');
        // Permissions beyond the session ceiling without asking the user: refused before any child exists.
        const refused = await run(h, 'hiraishi_subagent', { task: 'review', permissions: { reason: 'test', readWrite: [h.root] } });
        assert.equal(refused.details.status, 'blocked');
        // A workspace outside the parent is refused by the one validation in runSubagent.
        const invalid = await run(h, 'hiraishi_subagent', { task: 'review', permissions: { reason: 'test', workspace: h.root } });
        assert.equal(invalid.details.status, 'failed');
        // Only a child that was started is consumed; a refused or invalid request never had one.
        assert.deepEqual(settles(h, 'subagent'), ['consumed', 'revoked', 'revoked']);
        const delegation = h.audit().filter(line => line.type === 'delegation').map(line => String(line.reason));
        assert.deepEqual(delegation, [`entry:subagent; code:ok; child:hiraishi_subagent workspace=${canonicalPath(h.work)}`]);
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('a tool call inside a subagent is judged by the child session it runs in', async () => {
    const calls: unknown[] = [];
    const h = wiring({
        complete: call => {
            const next = calls.shift();
            return next ? { stopReason: 'toolUse', content: [{ type: 'toolCall', id: `call-${call}`, name: 'read', arguments: next }] }
                : { stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };
        },
    });
    installFakeSession();
    try {
        mkdirSync(join(h.work, 'sub'));
        writeFileSync(join(h.work, 'sub', 'only-in-child.txt'), 'child');
        // A relative path resolves against the child's workspace, and a file of the parent outside it is beyond the
        // child's ceiling even though the parent session could read it.
        calls.push({ path: 'only-in-child.txt' });
        await h.handlers.get('session_start')({}, h.ctx);
        const first = await run(h, 'hiraishi_subagent', { task: 'review', permissions: { reason: 'test', workspace: join(h.work, 'sub') } });
        assert.equal(first.details.status, 'complete', JSON.stringify(first.content));
        assert.equal(h.audit().some(line => line.type === 'gate-refused'), false);
        calls.push({ path: join(h.work, 'a.txt') });
        const second = await run(h, 'hiraishi_subagent', { task: 'review', permissions: { reason: 'test', workspace: join(h.work, 'sub') } });
        assert.equal(second.details.status, 'blocked', JSON.stringify(second.content));
        assert.equal(h.audit().some(line => line.type === 'gate-refused' && String(line.reason).includes('entry:read; code:policy-ceiling')), true);
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('the gate refuses a path the session sandbox was not started with, even when the parent configuration could delegate it', async () => {
    const h = wiring({ config: { maxReadWrite: [] } });
    installFakeSession();
    try {
        const outside = join(h.root, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'x.txt'), 'x');
        await h.handlers.get('session_start')({}, h.ctx);
        await assert.rejects(run(h, 'read', { path: join(outside, 'x.txt') }), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('a delegated child denies its own state too, names itself in its one line, and writes it only once it starts', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'hiraishi-delegated-'));
    const childLog = join(parent, 'delegated.jsonl');
    // A permission request the non-interactive child cannot approve: the session does not start.
    const h = wiring({ flags: { 'hiraishi-grants': parentGrants(childLog, parent, { readOnly: ['/usr/share'] }) } });
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        assert.equal(existsSync(childLog), false);
    } finally { restoreSession(); h.remove(); }
    const ok = wiring({ flags: { 'hiraishi-grants': parentGrants(childLog, parent) } });
    installFakeSession();
    try {
        launchedPaths.length = 0;
        await ok.handlers.get('session_start')({}, ok.ctx);
        const lines = readFileSync(childLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        assert.equal(lines.length, 1);
        assert.equal(lines[0].pid, process.pid);
        assert.equal(lines[0].authorizationId, 'auth-' + 'c'.repeat(16));
        assert.match(String(lines[0].reason), new RegExp(`child:delegated; instance:\\S+; cwd:${canonicalPath(ok.work)}`));
        // The child has no gate of its own; its sandbox denies the state of the gate that covers it, its parent's.
        assert.equal(launchedPaths.length, 1);
        assert.equal(launchedPaths[0]!.denyRead.includes(canonicalPath(parent)), true);
        await ok.handlers.get('session_shutdown')();
    } finally { restoreSession(); ok.remove(); rmSync(parent, { recursive: true, force: true }); }
});

test('a refusal outside the gate is written through the gate\'s own log handle, with the code of its cause', async () => {
    const h = wiring();
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        const verdict = h.handlers.get('tool_call')({ toolName: 'custom_tool' }, h.ctx);
        assert.equal(verdict.block, true);
        const refused = h.audit().filter(line => line.type === 'gate-refused');
        assert.equal(refused.length, 1);
        assert.match(String(refused[0].reason), /^entry:authz; code:unsupported-capability; tool:custom_tool; unadapted tool/);
        // One log, one writer in this process: no second descriptor was opened on the gate's log for the refusal.
        const directory = join(h.state, 'audit');
        const log = join(directory, readdirSync(directory).find(name => name.endsWith('.jsonl'))!);
        const handles = readdirSync('/proc/self/fd').filter(fd => { try { return readlinkSync(`/proc/self/fd/${fd}`) === log; } catch { return false; } });
        assert.equal(handles.length, 1);
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('a start reclaims the instance of a process that is gone from the configured state directory', async () => {
    const h = wiring();
    installFakeSession();
    try {
        const { identityName, ownIdentity } = await import('./capability-proc.ts');
        const own = ownIdentity();
        const gone = `${identityName({ ...own, startTicks: own.startTicks! + 1 })}-0badc0de`;
        const audit = new CapabilityAudit(join(h.root, 'previous.jsonl'));
        mkdirSync(join(h.state, 'instances'), { mode: 0o700 });
        const { CapabilityLedger } = await import('./capability-ledger.ts');
        const previous = new CapabilityLedger({ directory: join(h.state, 'instances', gone), audit, lockTimeoutMs: 200 });
        try { await previous.openTask({ uses: 1, runtimeSeconds: 10 }); } finally { previous.close(); audit.close(); }
        await h.handlers.get('session_start')({}, h.ctx);
        assert.equal(existsSync(join(h.state, 'instances', gone)), false);
        assert.equal(h.audit().some(line => line.type === 'recover' && String(line.reason).startsWith(`adopted:${gone};`)), true);
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); }
});

test('a session the parent marked as delegated says so and records it, whatever its own configuration says about the gate', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'hiraishi-delegated-off-'));
    const childLog = join(parent, 'delegated.jsonl');
    const h = wiring({
        flags: { 'hiraishi-grants': parentGrants(childLog, parent) },
        config: { authz: { enabled: false, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } } },
    });
    installFakeSession();
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        assert.equal(h.statuses.at(-1)?.includes('authz:delegated'), true);
        assert.equal(readFileSync(childLog, 'utf8').trim().split('\n').length, 1);
        await h.handlers.get('session_shutdown')();
    } finally { restoreSession(); h.remove(); rmSync(parent, { recursive: true, force: true }); }
});



test('a subagent whose delegation cannot be recorded is not started', async () => {
    const h = wiring();
    installFakeSession();
    const original = CapabilityAuthz.prototype.recordDelegation;
    CapabilityAuthz.prototype.recordDelegation = async function () { throw new CapabilityDenied('audit-unavailable', 'the log is full'); };
    try {
        await h.handlers.get('session_start')({}, h.ctx);
        launchedPaths.length = 0;
        const result = await run(h, 'hiraishi_subagent', { task: 'review' });
        assert.equal(result.details.status, 'blocked', JSON.stringify(result.content));
        assert.match(String(result.content[0].text), /delegation could not be recorded/);
        // No child sandbox was opened, and the record says so.
        assert.equal(launchedPaths.length, 0);
        assert.deepEqual(settles(h, 'subagent'), ['revoked']);
        await h.handlers.get('session_shutdown')();
    } finally { CapabilityAuthz.prototype.recordDelegation = original; restoreSession(); h.remove(); }
});

test('an entry refused because the gate could not be created is recorded like any other refusal', async () => {
    const h = wiring();
    installFakeSession();
    try {
        // The state directory is not private, so the gate is never created; the log's own directory is.
        mkdirSync(join(h.state, 'audit'), { mode: 0o700 });
        chmodSync(h.state, 0o755);
        await h.handlers.get('session_start')({}, h.ctx);
        await assert.rejects(h.handlers.get('user_bash')({}, h.ctx).operations.exec('true', h.work, { onData() {} }), /authz is unavailable/);
        const directory = join(h.state, 'audit');
        const lines = readdirSync(directory).flatMap(name => readFileSync(join(directory, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
        assert.equal(lines.some(line => line.type === 'gate-refused' && String(line.reason).startsWith('entry:authz; code:ledger-unavailable; tool:user_bash;')), true, JSON.stringify(lines));
        await h.handlers.get('session_shutdown')();
    } finally { chmodSync(h.state, 0o700); restoreSession(); h.remove(); }
});
