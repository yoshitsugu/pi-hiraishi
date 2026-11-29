import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityAudit } from './capability-audit.ts';
import { CapabilityDenied, normalizeCapability } from './capability.ts';
import { CapabilityLedger } from './capability-ledger.ts';
import { SandboxSession } from './session.ts';
import { buildAuthzPolicy, CapabilityAuthz, createAuthz, nearestExistingAncestor, recordDelegatedChild, refusalAuditPathFor, requestFor, resolveTarget } from './authz.ts';
import { authzDirectories, canonicalPath, ceilingOf, ceilingViolations, mergeGrants, restrictGrants, sandboxPaths, srtPackageRoot, validateConfig, within, type Config, type SandboxPathSets } from './policy.ts';
import { assertCapabilityWithinPolicy } from './capability-profile.ts';
import { instanceIdPattern } from './capability-proc.ts';

// A gate is always built from the sets its session was launched with. A test builds them the way a session does, with a
// private temp/home below `base`, so what the gate is judged by is what SRT would be given.
function launchSets(config: Config, cwd: string, base: string): SandboxPathSets {
    const session = mkdtempSync(join(base, 'session-'));
    for (const name of ['work', 'home']) mkdirSync(join(session, name));
    return sandboxPaths({
        cwd: canonicalPath(cwd), config, temp: join(session, 'work'), home: join(session, 'home'), srtRoot: srtPackageRoot,
        runtimeRoot: dirname(fileURLToPath(import.meta.url)), configPath: join(session, 'config.json'),
    });
}

function setup(overrides: { cwd?: string; denyRead?: string[] } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-authz-'));
    const state = join(root, 'state');
    const work = overrides.cwd ?? join(root, 'work');
    mkdirSync(state, { mode: 0o700 });
    if (!overrides.cwd) mkdirSync(work, { mode: 0o700 });
    const config = validateConfig({
        readWrite: [work],
        ...(overrides.denyRead ? { denyRead: overrides.denyRead } : {}),
        authz: { enabled: true, stateDir: state, limits: { copyFiles: 100, copyBytes: 1024 * 1024, maxAuthorizationsPerTask: 2 } },
    });
    let now = 1_000_000;
    return {
        root, state, work, config,
        auditPath: join(state, 'audit.jsonl'),
        clock: () => now,
        paths: () => launchSets(config, work, root),
        make: () => new CapabilityAuthz({ config, cwd: work, directory: state, auditPath: join(state, 'audit.jsonl'), clock: () => now, lockTimeoutMs: 200, paths: launchSets(config, work, root) }),
        audit: () => readFileSync(join(state, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('config: authz is optional, backward compatible, and validated when present', () => {
    assert.equal(validateConfig({}).authz, undefined);
    assert.equal(validateConfig({ readOnly: ['/tmp'] }).authz, undefined);
    assert.throws(() => validateConfig({ authz: { enabled: true } }), /stateDir/);
    assert.throws(() => validateConfig({ authz: { enabled: true, stateDir: '/tmp', limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 }, extra: 1 } }), /unknown setting/);
    assert.throws(() => validateConfig({ authz: { enabled: 'yes' } }), /enabled/);
    assert.throws(() => validateConfig({ authz: { enabled: true, stateDir: '/tmp', limits: { copyFiles: 0, copyBytes: 1, maxAuthorizationsPerTask: 1 } } }), /copyFiles/);
    assert.equal(validateConfig({ authz: { enabled: false } }).authz?.enabled, false);
});

test('nearestExistingAncestor never returns / and resolves the deepest existing directory', () => {
    const base = mkdtempSync(join(tmpdir(), 'hiraishi-ancestor-'));
    try {
        mkdirSync(join(base, 'work'), { mode: 0o700 });
        assert.equal(nearestExistingAncestor(join(base, 'work', 'new', 'deep', 'file.txt')), join(base, 'work'));
    } finally { rmSync(base, { recursive: true, force: true }); }
});

test('request mapping grants the narrowest existing directory, not a broad ceiling root', () => {
    const base = mkdtempSync(join(tmpdir(), 'hiraishi-grant-'));
    try {
        mkdirSync(join(base, 'work/public'), { recursive: true });
        mkdirSync(join(base, 'work/secret'), { recursive: true });
        mkdirSync(join(base, 'docs'));
        const policy = { networkMode: 'off' as const, readOnly: [base, join(base, 'docs')], readWrite: [base], denyRead: [join(base, 'work/secret')], protectedPaths: [] };
        const allowed = requestFor('read', { path: join(base, 'work/public/x.txt') }, join(base, 'work'), policy) as { fs: { read: string[] } };
        assert.equal(allowed.fs.read[0], join(base, 'work/public'));
        const created = requestFor('write', { path: join(base, 'work/public/missing/deep/file.txt') }, join(base, 'work'), policy) as { fs: { write: string[] } };
        assert.equal(created.fs.write[0], join(base, 'work/public'));
        assert.throws(() => requestFor('read', { path: join(base, 'work/secret/x.txt') }, join(base, 'work'), policy),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        assert.throws(() => requestFor('write', { path: join(base, 'work/secret/new.txt') }, join(base, 'work'), policy),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
    } finally { rmSync(base, { recursive: true, force: true }); }
});

test('authorize and settle are recorded, and a terminal settle is a no-op', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const taskId = await authz.beginTurn();
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(handle.taskId, taskId);
        await authz.settle(handle, true);
        await authz.settle(handle, true);
        await authz.endTurn();
        const lines = space.audit();
        assert.equal(lines.filter(line => line.type === 'authorize').length, 1);
        assert.equal(lines.filter(line => line.type === 'settle').length, 1);
        assert.match(lines.find(line => line.type === 'authorize')!.reason, /entry:read; code:ok/);
    } finally { authz.close(); space.remove(); }
});

test('settle does not throw when the task ends concurrently', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        await Promise.all([authz.endTurn(), authz.settle(handle, true), authz.settle(handle, false)]);
        assert.equal(authz.isAvailable, true);
    } finally { authz.close(); space.remove(); }
});

test('a denial is audited with its code', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        await assert.rejects(authz.enter('read', { path: join(space.root, 'elsewhere', 'x') }), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        const denied = space.audit().filter(line => line.type === 'gate-refused');
        assert.equal(denied.length, 1);
        assert.equal(denied[0]!.reason.includes('entry:read; code:policy-ceiling'), true);
    } finally { authz.close(); space.remove(); }
});

test('refuses beyond maxAuthorizationsPerTask without refunding', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        for (let index = 0; index < 2; index++) {
            const handle = await authz.enter('read', { path: join(space.work, `f${index}.txt`) });
            await authz.settle(handle, true);
        }
        await assert.rejects(authz.enter('read', { path: join(space.work, 'f3.txt') }),
            (error: CapabilityDenied) => error.code === 'budget-uses');
        assert.equal(space.audit().filter(line => line.type === 'authorize').length, 2);
    } finally { authz.close(); space.remove(); }
});

test('user_bash outside a turn opens and closes a just-in-time task', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const handle = await authz.enter('user_bash', { command: 'true', path: space.work });
        await authz.finish(handle, true);
        assert.equal(authz.isAvailable, true);
        assert.deepEqual(await authz.runtime.listRunning(), []);
    } finally { authz.close(); space.remove(); }
});

test('a tool executed outside a turn gets its own short-lived task', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(handle.openedTask, true);
        await authz.finish(handle, true);
        assert.deepEqual(await authz.runtime.listRunning(), []);
        assert.equal(authz.isAvailable, true);
    } finally { authz.close(); space.remove(); }
});

test('fails closed when the state directory is unusable or the ledger is locked', async () => {
    const space = setup();
    try {
        const bad = mkdtempSync(join(tmpdir(), 'hiraishi-authz-bad-'));
        chmodSync(bad, 0o755);
        try {
            const config = validateConfig({ readWrite: [space.work], authz: { enabled: true, stateDir: bad, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } } });
            assert.throws(() => createAuthz(config, space.work, { paths: space.paths() }), /0700/);
        } finally { rmSync(bad, { recursive: true, force: true }); }
        const locked = space.make();
        writeFileSync(join(space.state, 'ledger.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
        await assert.rejects(locked.start(), (error: CapabilityDenied) => ['ledger-locked', 'ledger-unavailable', 'ledger-owned'].includes(error.code));
        assert.equal(locked.isAvailable, false);
        // The refusal names the cause the gate recorded, not a generic one.
        await assert.rejects(locked.enter('read', { path: join(space.work, 'a.txt') }), (error: CapabilityDenied) => error.code === 'ledger-locked');
        locked.close();
    } finally { space.remove(); }
});

test('existing ledger operations are unchanged and authorizations live apart', async () => {
    const space = setup();
    const audit = new CapabilityAudit(space.auditPath);
    const ledger = new CapabilityLedger({ directory: space.state, audit, clock: space.clock, lockTimeoutMs: 200 });
    try {
        const task = await ledger.openTask({ uses: 1, runtimeSeconds: 100 });
        const capability = normalizeCapability({ runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        const reservation = await ledger.reserve(task.id, capability);
        assert.equal((await ledger.read(reservation.executionId))?.state, 'reserved');
        assert.equal((await ledger.readTask(task.id))?.remainingUses, 0);
        await ledger.activate(reservation.executionId, capability);
        await ledger.beginSpawn(reservation.executionId);
        await ledger.markStarted(reservation.executionId, 4242, 7);
        await ledger.consume(reservation.executionId, { exitCode: 0 });
        assert.equal((await ledger.read(reservation.executionId))?.state, 'consumed');
        assert.equal((await ledger.readTask(task.id))?.authorizationCount, undefined);
    } finally { ledger.close(); audit.close(); space.remove(); }
});

test('recover revokes unsettled authorizations without touching executions', async () => {
    const space = setup();
    const audit = new CapabilityAudit(space.auditPath);
    const ledger = new CapabilityLedger({ directory: space.state, audit, clock: space.clock, lockTimeoutMs: 200 });
    try {
        const task = await ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const capability = normalizeCapability({ runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        const pending = await ledger.openAuthorization(task.id, capability);
        await ledger.recover();
        const record = JSON.parse(readFileSync(join(space.state, 'ledger.json'), 'utf8'));
        assert.equal(record.authorizations[pending.authorizationId].state, 'revoked');
        assert.equal(record.authorizations[pending.authorizationId].reason, 'recovered-unsettled');
        assert.equal((await ledger.settleAuthorization(pending.authorizationId, 'consumed')).changed, false);
    } finally { ledger.close(); audit.close(); space.remove(); }
});

test('delegation is judged against the session ceiling by coverage, not by list membership', () => {
    const ceiling = { networkMode: 'off' as const, readOnly: ['/work', '/docs'], readWrite: ['/work'] };
    assert.deepEqual(ceilingViolations({ readOnly: ['/work/sub'] }, ceiling), []);
    assert.deepEqual(ceilingViolations({ readWrite: ['/work/sub'] }, ceiling), []);
    assert.equal(ceilingViolations({ readOnly: ['/etc'] }, ceiling).length, 1);
    assert.equal(ceilingViolations({ readWrite: ['/docs'] }, ceiling).length, 1);
    // A path that contains a ceiling root is not inside it: coverage is one-directional.
    assert.equal(ceilingViolations({ readOnly: ['/'] }, ceiling).length, 1);
});

test('the gate ceiling is the session root set, and maxReadWrite does not widen it', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-ceiling-'));
    try {
        const [docs, work, maxr, maxw] = ['docs', 'work', 'maxr', 'maxw'].map(name => { mkdirSync(join(root, name)); return canonicalPath(join(root, name)); });
        const config = validateConfig({ readOnly: [docs!], readWrite: [work!], maxReadOnly: [maxr!], maxReadWrite: [maxw!] });
        const policy = buildAuthzPolicy(config, launchSets(config, work!, root), join(root, 'state'), join(root, 'state', 'audit.jsonl'));
        // maxReadOnly/maxReadWrite only raise what a child may be granted; they are not roots of this execution, so the
        // gate must not accept them on its own.
        assert.equal(policy.readOnly.includes(work!), true);
        assert.equal(policy.readWrite.includes(work!), true);
        assert.equal(policy.readOnly.includes(docs!), true);
        assert.equal(policy.readOnly.includes(maxr!), false);
        assert.equal(policy.readOnly.includes(maxw!), false);
        assert.equal(policy.readWrite.includes(maxw!), false);
        assert.throws(() => requestFor('write', { path: join(maxw!, 'file.txt') }, work!, policy),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('extension registers the authz task hooks without changing the tool set', async () => {
    const hiraishi = (await import('./hiraishi.ts')).default;
    const handlers = new Map<string, unknown>();
    const tools: string[] = [];
    const pi = {
        on: (name: string, callback: unknown) => handlers.set(name, callback),
        registerTool: (tool: { name: string }) => tools.push(tool.name),
        registerCommand: () => undefined, registerFlag: () => undefined, getFlag: () => undefined,
        getAllTools: () => [],
    } as never;
    hiraishi(pi);
    for (const event of ['agent_start', 'agent_end', 'agent_settled', 'user_bash', 'tool_call']) assert.equal(handlers.has(event), true, event);
    assert.deepEqual(tools, ['read', 'write', 'edit', 'bash', 'hiraishi_subagent', 'hiraishi_host']);
});

test('only the task opened by the call is closed, and concurrent turns share one start', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const [one, two] = await Promise.all([authz.beginTurn(), authz.beginTurn()]);
        assert.equal(one, two);
        const inTurn = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(inTurn.openedTask, false);
        await authz.settle(inTurn, true);
        assert.equal((await authz.runtime.listRunning(one)).length, 0);
        await authz.endTurn();
        const jit = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(jit.openedTask, true);
        assert.notEqual(jit.taskId, one);
        await authz.finish(jit, true);
        assert.deepEqual(await authz.runtime.listRunning(), []);
    } finally { authz.close(); space.remove(); }
});

test('authorization id is recorded on authorize, settle and delegation lines', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        const handle = await authz.enter('host', { command: 'demo', operation: 'run' });
        await authz.recordDelegation('host', 'demo run', handle);
        await authz.settle(handle, true);
        const lines = space.audit();
        const authorize = lines.find(line => line.type === 'authorize')!;
        const settle = lines.find(line => line.type === 'settle')!;
        const delegation = lines.find(line => line.type === 'delegation')!;
        assert.equal(authorize.authorizationId, handle.authorizationId);
        assert.equal(settle.authorizationId, handle.authorizationId);
        assert.equal(delegation.authorizationId, handle.authorizationId);
        assert.equal(delegation.taskId, handle.taskId);
        assert.match(delegation.reason, /child:demo run/);
    } finally { authz.close(); space.remove(); }
});

test('concurrent authorizations cannot exceed the per-task cap', async () => {
    const space = setup();
    const config = validateConfig({
        readWrite: [space.work],
        authz: { enabled: true, stateDir: space.state, limits: { copyFiles: 10, copyBytes: 1024, maxAuthorizationsPerTask: 1 } },
    });
    const authz = new CapabilityAuthz({ config, cwd: space.work, directory: space.state, auditPath: space.auditPath, clock: space.clock, lockTimeoutMs: 200, paths: launchSets(config, space.work, space.root) });
    try {
        await authz.start();
        await authz.beginTurn();
        const results = await Promise.allSettled([
            authz.enter('read', { path: join(space.work, 'a.txt') }),
            authz.enter('read', { path: join(space.work, 'b.txt') }),
        ]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    } finally { authz.close(); space.remove(); }
});

test('accepts maxAuthorizationsPerTask above the task uses limit', () => {
    const config = validateConfig({ readWrite: ['/tmp'], authz: { enabled: true, stateDir: '/tmp', limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 5000 } } });
    assert.equal(config.authz?.limits.maxAuthorizationsPerTask, 5000);
});

test('a / ceiling still allows existing ancestors', () => {
    const base = mkdtempSync(join(tmpdir(), 'hiraishi-root-'));
    try {
        mkdirSync(join(base, 'work'), { recursive: true });
        const policy = { networkMode: 'off' as const, readOnly: ['/'], readWrite: ['/'], denyRead: [], protectedPaths: [] };
        const request = requestFor('write', { path: join(base, 'work', 'new.txt') }, base, policy) as { fs: { write: string[] } };
        assert.equal(request.fs.write[0], join(base, 'work'));
    } finally { rmSync(base, { recursive: true, force: true }); }
});

test('the ceiling is deduplicated and collapsed, and its size is never a reason to refuse a session', () => {
    const config = validateConfig({});
    const policy = buildAuthzPolicy(config, { roots: { read: ['/usr', '/tmp/a', '/tmp/b', '/tmp', '/tmp/d'], write: ['/tmp/d', '/tmp'] } }, '/tmp/state', '/tmp/state/audit.jsonl');
    // Nested roots collapse to the covering root.
    assert.equal(policy.readOnly.includes('/tmp'), true);
    assert.equal(policy.readOnly.includes('/tmp/a'), false);
    assert.equal(policy.readWrite.includes('/tmp'), true);
    assert.equal(policy.readWrite.includes('/tmp/d'), false);
    assert.equal(policy.readOnly.includes('/usr'), true);
    // A workspace with many sibling repositories is ordinary. The ceiling is a set of roots, not of binds, so a large
    // configuration stays authorizable.
    const crowded = Array.from({ length: 64 }, (_, index) => `/opt/d${index}`);
    const crowdedPolicy = buildAuthzPolicy(config, { roots: { read: ['/usr', '/bin', ...crowded], write: [] } }, '/tmp/state', '/tmp/state/audit.jsonl');
    // 64 configured roots plus the fixed system roots is more than the per-capability path limit. That limit bounds a
    // grant list, never the ceiling, so the policy normalizes without refusing on size.
    assert.equal(crowdedPolicy.readOnly.length > 64, true);
    assert.equal(crowdedPolicy.readOnly.includes('/opt/d63'), true);
});

test('mergeGrants keeps the session authz section', () => {
    const baseline = validateConfig({ readWrite: ['/tmp'], authz: { enabled: true, stateDir: '/tmp', limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 10 } } });
    const merged = mergeGrants(baseline, { readWrite: ['/tmp'] });
    assert.equal(merged.authz?.enabled, true);
    assert.equal(merged.authz?.stateDir, baseline.authz?.stateDir);
    assert.equal(restrictGrants(baseline, {}).authz?.enabled, true);
});

test('an unavailable audit does not block settling a finished entry', async () => {
    const space = setup();
    let failures = 0;
    const failing = {
        path: space.auditPath,
        append(record: { type: string }) { if (record.type === 'settle') { failures += 1; throw new Error('audit unavailable'); } },
        close() { /* external */ },
    } as unknown as CapabilityAudit;
    const authz = new CapabilityAuthz({
        config: space.config, cwd: space.work, directory: space.state, auditPath: space.auditPath, clock: space.clock, audit: failing,
        paths: space.paths(),
    });
    try {
        await authz.start();
        await authz.beginTurn();
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        // Settlement is the way a session recovers from a broken log: blocking it would leave every record reserved.
        await authz.settle(handle, true);
        assert.ok(failures >= 1);
        assert.equal(authz.isAvailable, true);
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('task pruning keeps tasks that authorizations still reference', async () => {
    const space = setup();
    const audit = new CapabilityAudit(space.auditPath);
    const ledger = new CapabilityLedger({ directory: space.state, audit, clock: space.clock, lockTimeoutMs: 200, maxRecords: 1 });
    try {
        const shared = await ledger.openTask({ uses: 1, runtimeSeconds: 10 });
        const capability = normalizeCapability({ runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        const authorization = await ledger.openAuthorization(shared.id, capability);
        await ledger.closeTask(shared.id, 'test');
        for (let index = 0; index < 3; index++) {
            const extra = await ledger.openTask({ uses: 1, runtimeSeconds: 10 });
            await ledger.closeTask(extra.id, 'test');
        }
        const record = JSON.parse(readFileSync(join(space.state, 'ledger.json'), 'utf8'));
        assert.equal(record.authorizations[authorization.authorizationId].taskId, shared.id);
        assert.equal(record.tasks[shared.id] !== undefined, true);
    } finally { ledger.close(); audit.close(); space.remove(); }
});

test('deny inside the workspace does not block root files, root writes or bash', async () => {
    const base = mkdtempSync(join(tmpdir(), 'hiraishi-deny-'));
    try {
        const work = join(base, 'work');
        mkdirSync(join(work, 'secret'), { recursive: true });
        writeFileSync(join(work, 'README.md'), 'hello');
        writeFileSync(join(work, 'secret', 'key'), 'hidden');
        const state = join(base, 'state');
        mkdirSync(state, { mode: 0o700 });
        const config = validateConfig({
            readWrite: [work], denyRead: [join(work, 'secret')],
            authz: { enabled: true, stateDir: state, limits: { copyFiles: 10, copyBytes: 1024, maxAuthorizationsPerTask: 10 } },
        });
        const authz = new CapabilityAuthz({ config, cwd: work, directory: state, auditPath: join(state, 'audit.jsonl'), lockTimeoutMs: 200, paths: launchSets(config, work, base) });
        try {
            await authz.start();
            await authz.beginTurn();
            const read = await authz.enter('read', { path: join(work, 'README.md') });
            await authz.settle(read, true);
            const write = await authz.enter('write', { path: join(work, 'new.txt') });
            await authz.settle(write, true);
            const shell = await authz.enter('bash', { command: 'true' });
            await authz.settle(shell, true);
            await assert.rejects(authz.enter('read', { path: join(work, 'secret', 'key') }), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        } finally { authz.close(); }
    } finally { rmSync(base, { recursive: true, force: true }); }
});

test('user_bash inside a turn shares the turn task, and outside it opens one', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const turn = await authz.beginTurn();
        const inTurn = await authz.enter('user_bash', { command: 'true', path: space.work });
        assert.equal(inTurn.taskId, turn);
        assert.equal(inTurn.openedTask, false);
        await authz.settle(inTurn, true);
        await authz.endTurn();
        const outside = await authz.enter('user_bash', { command: 'true', path: space.work });
        assert.notEqual(outside.taskId, turn);
        assert.equal(outside.openedTask, true);
        await authz.finish(outside, true);
        assert.deepEqual(await authz.runtime.listRunning(), []);
    } finally { authz.close(); space.remove(); }
});

test('a new turn waits for the previous task to finish closing', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const first = await authz.beginTurn();
        const closing = authz.endTurn();
        const second = await authz.beginTurn();
        await closing;
        assert.notEqual(second, first);
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('the per-task authorization counter survives pruning of settled records', async () => {
    const space = setup();
    const audit = new CapabilityAudit(space.auditPath);
    const ledger = new CapabilityLedger({ directory: space.state, audit, clock: space.clock, lockTimeoutMs: 200, maxRecords: 1 });
    try {
        const task = await ledger.openTask({ uses: 2, runtimeSeconds: 100 });
        const capability = normalizeCapability({ runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        const first = await ledger.openAuthorization(task.id, capability, 'entry:read; code:ok', 1);
        await ledger.settleAuthorization(first.authorizationId, 'consumed');
        const other = await ledger.openTask({ uses: 1, runtimeSeconds: 10 });
        const otherAuthorization = await ledger.openAuthorization(other.id, capability, undefined, 5);
        await ledger.settleAuthorization(otherAuthorization.authorizationId, 'consumed');
        await assert.rejects(ledger.openAuthorization(task.id, capability, undefined, 1), (error: CapabilityDenied) => error.code === 'budget-uses');
        const record = JSON.parse(readFileSync(join(space.state, 'ledger.json'), 'utf8'));
        assert.equal(record.tasks[task.id].authorizationCount, 1);
    } finally { ledger.close(); audit.close(); space.remove(); }
});

test('paths with glob metacharacters pass the whole gate, end to end', async () => {
    const space = setup();
    const authz = space.make();
    try {
        mkdirSync(join(space.work, 'app/[slug]'), { recursive: true });
        writeFileSync(join(space.work, 'app/[slug]/page.tsx'), 'route');
        const policy = buildAuthzPolicy(space.config, space.paths(), space.state, space.auditPath);
        const target = join(space.work, 'app/[slug]/page.tsx');
        // An existing file is its own grant, so a literal "[slug]" reaches the capability unchanged.
        const read = requestFor('read', { path: target }, space.work, policy) as { fs: { read: string[] } };
        assert.equal(read.fs.read[0], target);
        // A missing path needs a directory grant. A directory whose name contains glob metacharacters is a literal
        // directory, so the grant is that directory itself: widening it to an ancestor would grant more than the target.
        const write = requestFor('write', { path: join(space.work, 'app/[slug]/missing.tsx') }, space.work, policy) as { fs: { write: string[] } };
        assert.equal(write.fs.write[0], join(space.work, 'app/[slug]'));
        await authz.start();
        await authz.beginTurn();
        // The gate itself must accept the path: normalisation and the ceiling are checked on the real target, so a
        // literal "[slug]" only has to survive the path validation.
        // The test configuration allows two authorizations per task.
        for (const entry of ['read', 'write'] as const) {
            const handle = await authz.enter(entry, { path: target });
            assert.equal(handle.entry, entry);
            await authz.finish(handle, true);
        }
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('the gate accepts the session root set the sandbox was actually started with', () => {
    const space = setup();
    try {
        // The temp root is not a configuration item: it exists only in the session's root set. The gate takes its
        // ceiling from that set, so the entry is accepted exactly because the session was started with it.
        const temp = join(space.root, 'session-temp');
        mkdirSync(temp, { recursive: true });
        const paths = {
            roots: { read: ['/etc/hosts', space.work, temp], write: [space.work, temp] },
            binds: { read: ['/etc/hosts', space.work, temp], write: [space.work, temp], denyRead: [], denyWrite: [], credentials: [] },
        };
        const policy = buildAuthzPolicy(space.config, paths, space.state, space.auditPath);
        const system = requestFor('read', { path: '/etc/hosts' }, space.work, policy) as { fs: { read: string[] } };
        assert.equal(system.fs.read[0], '/etc/hosts');
        const sessionTemp = requestFor('write', { path: join(temp, 'gate-temp.txt') }, space.work, policy) as { fs: { write: string[] } };
        assert.equal(sessionTemp.fs.write[0], temp);
        // The same path is outside the ceiling when the session was not started with it.
        const narrow = buildAuthzPolicy(space.config, space.paths(), space.state, space.auditPath);
        assert.throws(() => requestFor('write', { path: join(temp, 'gate-temp.txt') }, space.work, narrow),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
    } finally { space.remove(); }
});

test('denyRead is judged on the real target for every spelling the tools accept', () => {
    const base = mkdtempSync(join(tmpdir(), 'hiraishi-resolve-'));
    try {
        const work = join(base, 'work');
        mkdirSync(join(work, 'secret'), { recursive: true });
        writeFileSync(join(work, 'secret', 'key'), 'hidden');
        mkdirSync(join(base, 'state'), { mode: 0o700 });
        mkdirSync(join(base, 'outside'));
        symlinkSync(join(work, 'secret'), join(work, 'alias'));
        const config = validateConfig({
            readWrite: [work], denyRead: [join(work, 'secret')],
            authz: { enabled: true, stateDir: join(base, 'state'), limits: { copyFiles: 10, copyBytes: 1024, maxAuthorizationsPerTask: 10 } },
        });
        const policy = buildAuthzPolicy(config, launchSets(config, work, base), join(base, 'state'), join(base, 'state', 'audit.jsonl'));
        const denied = (path: string) => assert.throws(() => requestFor('read', { path }, work, policy, config.denyRead.map(canonicalPath)),
            (error: CapabilityDenied) => error.code === 'policy-ceiling', path);
        denied(join(work, 'secret', 'key'));
        denied(join(work, '..', 'work', 'secret', 'key'));
        denied('@secret/key');
        denied(join(work, 'alias', 'key'));
        const allowed = requestFor('read', { path: join(work, 'secret.txt') }, work, policy, config.denyRead.map(canonicalPath)) as { fs: { read: string[] } };
        assert.equal(allowed.fs.read[0], work);
        assert.equal(resolveTarget('file:///etc/hosts', work), '/etc/hosts');
        assert.equal(resolveTarget('~/x', work), join(homedir(), 'x'));
        // pi normalises unicode spaces first, then "@", then "~", then file:; any other order resolves a different path.
        assert.equal(resolveTarget('@file:///etc/hosts', work), '/etc/hosts');
        assert.equal(resolveTarget(`@${join(work, 'secret', 'key')}`, work), join(work, 'secret', 'key'));
        assert.equal(resolveTarget('~/\u00a0x', work), join(homedir(), ' x'));
    } finally { rmSync(base, { recursive: true, force: true }); }
});

test('stateDir must not sit inside a configured ceiling root', () => {
    const base = mkdtempSync(join(tmpdir(), 'hiraishi-state-'));
    try {
        const state = join(base, 'state');
        mkdirSync(state, { mode: 0o700 });
        const config = validateConfig({
            readWrite: [base], authz: { enabled: true, stateDir: state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } },
        });
        assert.throws(() => createAuthz(config, base, { paths: { roots: { read: [base], write: [base] }, binds: { read: [base], write: [base], denyRead: [], denyWrite: [], credentials: [] } } }), /must not overlap/);
    } finally { rmSync(base, { recursive: true, force: true }); }
});

test('a host entry records only the cwd read and no write grant', () => {
    const space = setup();
    try {
        const policy = buildAuthzPolicy(space.config, space.paths(), space.state, space.auditPath);
        const request = requestFor('host', { command: 'demo', operation: 'run' }, space.work, policy) as { fs: { read: string[]; write?: string[] } };
        assert.deepEqual(request.fs.read, [space.work]);
        assert.equal(request.fs.write, undefined);
    } finally { space.remove(); }
});

test('authz cannot be smuggled through --hiraishi-grants', async () => {
    const { parseGrants } = await import('./policy.ts');
    assert.throws(() => parseGrants(JSON.stringify({ authz: { enabled: false } })), /authz cannot be passed/);
});

test('a failed task close makes the gate unavailable instead of reusing the task', async () => {
    const space = setup();
    const authz = new CapabilityAuthz({ config: space.config, cwd: space.work, directory: space.state, auditPath: space.auditPath, clock: space.clock, lockTimeoutMs: 50, paths: space.paths() });
    try {
        await authz.start();
        await authz.beginTurn();
        // Another live process holds the ledger lock, so the close cannot be written at all.
        writeFileSync(join(space.state, 'ledger.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
        await assert.rejects(authz.endTurn(), (error: CapabilityDenied) => error.code === 'ledger-locked');
        assert.equal(authz.isAvailable, false);
        await assert.rejects(authz.enter('read', { path: join(space.work, 'a.txt') }), (error: CapabilityDenied) => error.code === 'ledger-locked');
        rmSync(join(space.state, 'ledger.lock'), { force: true });
    } finally { authz.close(); space.remove(); }
});

test('a turn that cannot open its task makes the gate unavailable, and the next entry recovers it', async () => {
    const space = setup();
    const authz = new CapabilityAuthz({ config: space.config, cwd: space.work, directory: space.state, auditPath: space.auditPath, clock: space.clock, lockTimeoutMs: 50, paths: space.paths() });
    try {
        await authz.start();
        // Another live process holds the ledger lock, so no task can be opened for the turn.
        const lock = join(space.state, 'ledger.lock');
        writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 1 }));
        await assert.rejects(authz.beginTurn(), (error: CapabilityDenied) => error.code === 'ledger-locked');
        assert.equal(authz.isAvailable, false);
        await assert.rejects(authz.enter('read', { path: join(space.work, 'a.txt') }), (error: CapabilityDenied) => error.code === 'ledger-locked');
        // The lock is gone: the entry itself retries availability, so no new turn or session is needed to recover.
        rmSync(lock, { force: true });
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(authz.isAvailable, true);
        assert.equal((await authz.finish(handle, true)).settled, true);
    } finally { authz.close(); space.remove(); }
});

test('closing during beginTurn never leaves an open task behind', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const original = authz.runtime.startTask.bind(authz.runtime);
        (authz.runtime as unknown as { startTask: typeof original }).startTask = async budget => {
            const task = await original(budget);
            authz.close();
            return task;
        };
        await assert.rejects(authz.beginTurn(), (error: CapabilityDenied) => error.code === 'invalid-transition');
    } finally { space.remove(); }
});

test('the turn task and its authorizations are terminal after endTurn', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const taskId = await authz.beginTurn();
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        await authz.endTurn();
        const task = await authz.runtime.readTask(taskId);
        assert.notEqual(task?.closedAt, undefined);
        assert.equal((await authz.runtime.listRunning(taskId)).length, 0);
        // A settled authorization is terminal even though it is no longer listed as running.
        assert.equal(handle.taskId, taskId);
    } finally { authz.close(); space.remove(); }
});

test('the gate ceiling is the sandbox root set, not the expanded bind list', () => {
    const space = setup();
    try {
        // The binds expand a read root into its siblings; the ceiling is the root the sandbox was configured with.
        const paths = {
            roots: { read: ['/etc/hosts', '/usr/lib/srt', space.work], write: [space.work] },
            binds: { read: ['/etc/hosts', '/usr/lib/srt', '/usr/lib/srt/lib', space.work], write: [space.work], denyRead: [], denyWrite: [], credentials: [] },
        };
        const policy = buildAuthzPolicy(space.config, paths, space.state, space.auditPath);
        for (const root of paths.roots.read) assert.equal(policy.readOnly.includes(canonicalPath(root)), true, root);
        assert.equal(policy.readOnly.includes('/usr/lib/srt/lib'), false);
        assert.equal(policy.readWrite.includes(space.work), true);
        const hosts = requestFor('read', { path: '/etc/hosts' }, space.work, policy) as { fs: { read: string[] } };
        assert.equal(hosts.fs.read[0], '/etc/hosts');
        // A sibling of an allowed file is not in the sandbox set, so the gate refuses it rather than widening /etc.
        assert.throws(() => requestFor('read', { path: '/etc/shadow' }, space.work, policy),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
    } finally { space.remove(); }
});

// The gate and the execution must not disagree in either direction. With authz on, every path SRT would allow has to be
// authorizable, and every path SRT denies has to be refused. This is the test the whole ceiling design exists for.
test('with authz on, the gate accepts every bind SRT is given and refuses every deny target', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-parity-'));
    const work = join(root, 'work');
    const state = join(root, 'state');
    mkdirSync(work, { recursive: true });
    mkdirSync(state, { mode: 0o700 });
    // Many siblings and a bracket in one name: expanding a read grant over a writable child produces exactly this.
    const src = join(root, 'src');
    mkdirSync(src);
    for (let index = 0; index < 70; index++) mkdirSync(join(src, `repo-${index}`));
    mkdirSync(join(src, 'repo[1]'));
    writeFileSync(join(src, 'repo[1]', 'file.txt'), 'x');
    mkdirSync(join(work, 'proj'), { recursive: true });
    mkdirSync(join(work, 'secret'), { recursive: true });
    const session = join(root, 'session');
    mkdirSync(join(session, 'work'), { recursive: true });
    mkdirSync(join(session, 'home'), { recursive: true });
    try {
        const config = validateConfig({ readOnly: [src], readWrite: [join(src, 'repo-0')], denyRead: [join(work, 'secret')] });
        const paths = sandboxPaths({
            cwd: join(work, 'proj'), config, temp: join(session, 'work'), home: join(session, 'home'),
            srtRoot: srtPackageRoot, runtimeRoot: process.cwd(), configPath: join(root, 'config.json'),
            authzState: { stateDir: state, auditPath: join(state, 'audit.jsonl') },
        });
        // The expanded bind list is much larger than the configured roots; that is not a reason to refuse the session.
        assert.ok(paths.binds.read.length > paths.roots.read.length);
        const policy = buildAuthzPolicy(config, paths, state, join(state, 'audit.jsonl'));
        // A bind may be spelled through a symlink (/bin -> /usr/bin); the gate compares canonical paths, so the test does.
        for (const path of paths.binds.read) {
            assert.equal(policy.readOnly.some(entry => within(canonicalPath(path), entry)), true, `read ${path}`);
        }
        for (const path of paths.binds.write) {
            assert.equal(policy.readWrite.some(entry => within(canonicalPath(path), entry)), true, `write ${path}`);
        }
        // The paths SRT denies are the ones the gate refuses: the state directory and the configured denyRead entry.
        assert.equal(paths.binds.denyRead.includes(state), true);
        assert.throws(() => requestFor('read', { path: join(state, 'audit.jsonl') }, join(work, 'proj'), policy, paths.binds.denyRead),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        assert.throws(() => requestFor('write', { path: join(work, 'secret', 'x.txt') }, join(work, 'proj'), policy, paths.binds.denyRead),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        // The ceiling is the configured root, not the expanded bind list: a sibling that only exists because the read
        // grant was split is not a root of its own.
        assert.equal(policy.readOnly.includes(canonicalPath(src)), true);
        assert.equal(policy.readOnly.includes(canonicalPath(join(src, 'repo-5'))), false);
        // The bracket directory is authorizable end to end.
        const bracket = requestFor('read', { path: join(src, 'repo[1]', 'file.txt') }, join(work, 'proj'), policy, paths.binds.denyRead);
        assert.ok(bracket);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child is judged by the root set it runs with, not by the parent ceiling it was raised to', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-delegate-'));
    const work = join(root, 'work');
    const delegated = join(root, 'delegated');
    const state = join(root, 'state');
    for (const path of [work, delegated]) mkdirSync(path);
    mkdirSync(state, { mode: 0o700 });
    try {
        // maxReadWrite grants nothing by itself: it only lets runSubagent / the host bridge raise a child's requested
        // grant. The child's own session then has its own roots, and the gate judges the entry by those.
        const config = validateConfig({ readWrite: [work], maxReadWrite: [delegated] });
        const parent = buildAuthzPolicy(config, launchSets(config, work, root), state, join(state, 'audit.jsonl'));
        const capability = normalizeCapability({ fs: { write: [delegated] }, runtime: { cwd: delegated, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        assert.throws(() => assertCapabilityWithinPolicy(capability, parent),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        const childPaths = {
            roots: { read: [delegated], write: [delegated] },
            binds: { read: [delegated], write: [delegated], denyRead: [], denyWrite: [], credentials: [] },
        };
        const child = buildAuthzPolicy(config, childPaths, state, join(state, 'audit.jsonl'));
        const request = requestFor('host', { command: 'demo', operation: 'run' }, delegated, child) as { fs: { read: string[] }; runtime: { cwd: string } };
        assert.equal(request.runtime.cwd, canonicalPath(delegated));
        assert.doesNotThrow(() => assertCapabilityWithinPolicy(capability, child));
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a settle that lost the race to the task close is reported as a warning, not as success', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        // The turn ends first, so the record is already revoked when the tool reports success.
        await authz.endTurn();
        const finished = await authz.finish(handle, true);
        assert.equal(finished.settled, true);
        assert.equal(finished.state, 'revoked');
        assert.match(String(finished.warning), /settled as revoked although the entry succeeded/);
    } finally { authz.close(); space.remove(); }
});

test('a just-in-time task that cannot be opened leaves the gate unavailable, like a failed turn start', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        // Outside a turn the entry opens its own task; the ledger lock makes that impossible.
        writeFileSync(join(space.state, 'ledger.lock'), JSON.stringify({ pid: 999999, at: Date.now() }));
        try {
            await assert.rejects(authz.enter('read', { path: join(space.work, 'a.txt') }), (error: CapabilityDenied) => error.code === 'ledger-locked');
        } finally {
            rmSync(join(space.state, 'ledger.lock'), { force: true });
        }
        assert.equal(authz.isAvailable, false);
        assert.match(authz.reason, /task start failed/);
    } finally { authz.close(); space.remove(); }
});

test('an unavailable gate is retried at the next turn instead of needing a new session', async () => {
    const space = setup();
    // A live owner of the ledger makes the first start fail.
    writeFileSync(join(space.state, 'owner.json'), JSON.stringify({ pid: 1, at: 1 }));
    const authz = space.make();
    try {
        await assert.rejects(authz.start(), (error: CapabilityDenied) => error.code === 'ledger-owned');
        assert.equal(authz.isAvailable, false);
        // The next turn retries recovery once the obstacle is gone, and the status follows the gate.
        rmSync(join(space.state, 'owner.json'));
        const taskId = await authz.beginTurn();
        assert.match(taskId, /^task-/);
        assert.equal(authz.isAvailable, true);
        assert.equal(authz.reason, '');
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('an entry that arrives while the turn is ending waits and then uses its own task', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const taskId = await authz.beginTurn();
        const ledger = (authz.runtime as unknown as { ledger: { closeTask(taskId: string, reason?: string): Promise<string[]> } }).ledger;
        const original = ledger.closeTask.bind(ledger);
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        ledger.closeTask = async (id: string, reason?: string) => { await barrier; return original(id, reason); };
        try {
            const ending = authz.endTurn();
            // The turn's task is closing. An authorization must not be added to it; the entry waits and opens its own.
            const entering = authz.enter('read', { path: join(space.work, 'a.txt') });
            release();
            await ending;
            const handle = await entering;
            assert.equal(handle.openedTask, true);
            assert.notEqual(handle.taskId, taskId);
            await authz.finish(handle, true);
        } finally { ledger.closeTask = original; }
    } finally { authz.close(); space.remove(); }
});

test('an entry is judged by the ceiling of the session that will run it', async () => {
    const space = setup();
    // The running session is a child sandbox whose own root set is this directory, which the session policy does not
    // hold. The gate must use the child's sets for the entry rather than the outermost policy.
    const child = join(space.root, 'child');
    mkdirSync(child, { mode: 0o700 });
    writeFileSync(join(child, 'file.txt'), 'x');
    const sessionPaths = {
        roots: { read: [space.work], write: [space.work] },
        binds: { read: [space.work], write: [space.work], denyRead: [] as string[], denyWrite: [] as string[], credentials: [] as string[] },
    };
    const authz = new CapabilityAuthz({
        config: space.config, cwd: space.work, directory: space.state, auditPath: space.auditPath, clock: space.clock,
        lockTimeoutMs: 200, paths: sessionPaths,
    });
    try {
        await authz.start();
        await authz.beginTurn();
        const paths = {
            roots: { read: [child], write: [child] },
            binds: { read: [child], write: [child], denyRead: [] as string[], denyWrite: [] as string[], credentials: [] as string[] },
        };
        await assert.rejects(authz.enter('read', { path: join(child, 'file.txt') }),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        const handle = await authz.enter('read', { path: join(child, 'file.txt') }, { cwd: child, paths });
        await authz.finish(handle, true);
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('two processes with the same configuration both run a gate (one state directory per process)', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        const { spawn } = await import('node:child_process');
        const script = `
            import { createAuthz } from ${JSON.stringify(new URL('./authz.ts', import.meta.url).href)};
            import { validateConfig } from ${JSON.stringify(new URL('./policy.ts', import.meta.url).href)};
            const config = validateConfig({ readWrite: [${JSON.stringify(space.work)}], authz: { enabled: true, stateDir: ${JSON.stringify(space.state)}, limits: { copyFiles: 10, copyBytes: 1024, maxAuthorizationsPerTask: 10 } } });
            const authz = createAuthz(config, ${JSON.stringify(space.work)}, { paths: ${JSON.stringify(space.paths())} });
            await authz.start();
            const task = await authz.beginTurn();
            await authz.endTurn();
            authz.close();
            process.stdout.write(task);
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.stderr.on('data', chunk => { err += chunk; });
        const code = await new Promise<number | null>(resolve => child.on('close', resolve));
        assert.equal(code, 0, err);
        assert.match(out, /^task-/);
        // The parent's ledger is untouched by the other process and still works after it exits.
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        await authz.finish(handle, true);
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('a refusal that cannot be recorded stops the gate instead of being dropped', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        // A read-only descriptor under the audit handle makes the next append fail for real.
        const audit = (authz as unknown as { audit: { fd: number } }).audit;
        closeSync(audit.fd);
        audit.fd = openSync(space.auditPath, 'r');
        // The refusal keeps its own reason: an unwritable log does not replace why the entry was refused.
        await assert.rejects(authz.enter('read', { path: join(space.root, 'elsewhere', 'x') }),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        // The entry was refused, and the gate now says it can no longer prove what it decides.
        assert.equal(authz.isAvailable, false);
        assert.match(authz.reason, /refusal could not be recorded/);
        assert.match(authz.reason, /Capability audit is unavailable/);
    } finally { authz.close(); space.remove(); }
});

test('a delegated child leaves one line that names this process and the workspace it serves', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-delegated-'));
    try {
        const state = join(root, 'state');
        mkdirSync(state, { mode: 0o700 });
        const auditPath = join(state, 'audit.jsonl');
        recordDelegatedChild({ auditPath, stateDir: state, authorizationId: 'auth-' + 'b'.repeat(16) }, '/work/child', 'instance-id');
        const lines = readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        assert.equal(lines.length, 1);
        assert.equal(lines[0].type, 'delegation');
        // The line carries the authorization the parent started the child under (the parent's delegation line carries
        // the same id), and names the child's own pid, instance and cwd.
        assert.equal(lines[0].authorizationId, 'auth-' + 'b'.repeat(16));
        assert.equal(lines[0].pid, process.pid);
        assert.match(String(lines[0].reason), /child:delegated; instance:instance-id; cwd:\/work\/child/);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a delegated child throws when its delegation line cannot be written', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-delegated-fail-'));
    try {
        const open = join(root, 'open');
        mkdirSync(open, { mode: 0o777 });
        chmodSync(open, 0o777);
        const auditPath = join(open, 'audit.jsonl');
        // Nothing is written silently: the caller gets the reason and ends the session instead of running ungated.
        assert.throws(() => recordDelegatedChild({ auditPath, stateDir: root, authorizationId: 'auth-' + 'b'.repeat(16) }, root, 'instance-id'),
            (error: CapabilityDenied) => error.code === 'audit-unavailable' && /delegation line/.test(error.message) && error.message.includes(open));
        assert.equal(existsSync(auditPath), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a delegation line that cannot be written stops the gate and blocks the child', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        const handle = await authz.enter('host', { command: 'demo', operation: 'run' });
        const audit = (authz as unknown as { audit: { fd: number } }).audit;
        closeSync(audit.fd);
        audit.fd = openSync(space.auditPath, 'r');
        // The child never starts without the line that names it, and the gate cannot keep claiming availability.
        await assert.rejects(authz.recordDelegation('host', 'demo run', handle),
            (error: CapabilityDenied) => error.code === 'audit-unavailable' && /delegation must be recorded/.test(error.message));
        assert.equal(authz.isAvailable, false);
        assert.match(authz.reason, /delegation could not be recorded/);
    } finally { authz.close(); space.remove(); }
});

test('a disabled authz section neither denies a directory nor creates one', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-disabled-'));
    try {
        const work = join(root, 'work');
        mkdirSync(work);
        const absent = join(root, 'missing-state');
        const config = validateConfig({
            readWrite: [work],
            authz: { enabled: false, stateDir: absent, limits: { copyFiles: 10, copyBytes: 1024, maxAuthorizationsPerTask: 10 } },
        });
        // An inert section must not change the session: no gate, no state directory in the deny set, no directory created.
        assert.equal(createAuthz(config, work, { paths: { roots: { read: [], write: [] }, binds: { read: [], write: [], denyRead: [], denyWrite: [], credentials: [] } } }), undefined);
        assert.equal(config.authz?.stateDir, canonicalPath(absent));
        // The session's deny set takes the state directory only as an explicit input; an inert section never supplies it.
        assert.equal(new SandboxSession(work, join(root, 'config.json'), config).authzState, undefined);
        const session = mkdtempSync(join(tmpdir(), 'hiraishi-session-'));
        mkdirSync(join(session, 'temp')); mkdirSync(join(session, 'home'));
        const paths = sandboxPaths({
            cwd: work, config, temp: join(session, 'temp'), home: join(session, 'home'),
            srtRoot: srtPackageRoot, runtimeRoot: process.cwd(), configPath: join(root, 'config.json'),
            ...(config.authz?.enabled ? { authzState: authzDirectories(config) } : {}),
        });
        rmSync(session, { recursive: true, force: true });
        assert.equal(paths.binds.denyRead.includes(canonicalPath(absent)), false);
        assert.equal(existsSync(absent), false);
        // A refusal is not recorded either, because there is no log the gate owns.
        assert.equal(refusalAuditPathFor(config), undefined);
        assert.equal(existsSync(absent), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a session with 64 configured roots still starts the gate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-manyroots-'));
    try {
        const dirs: string[] = [];
        for (let index = 0; index < 64; index++) { const dir = join(root, `r${index}`); mkdirSync(dir); dirs.push(dir); }
        const work = join(root, 'work');
        mkdirSync(work);
        const state = join(root, 'state');
        mkdirSync(state, { mode: 0o700 });
        const config = validateConfig({
            readOnly: dirs, readWrite: [work],
            authz: { enabled: true, stateDir: state, limits: { copyFiles: 10, copyBytes: 1024, maxAuthorizationsPerTask: 10 } },
        });
        // The ceiling is more than 64 roots once the system roots are added; that is not a capability path count.
        const session = mkdtempSync(join(tmpdir(), 'hiraishi-session-'));
        mkdirSync(join(session, 'temp')); mkdirSync(join(session, 'home'));
        const paths = sandboxPaths({
            cwd: work, config, temp: join(session, 'temp'), home: join(session, 'home'),
            srtRoot: srtPackageRoot, runtimeRoot: process.cwd(), configPath: join(root, 'config.json'),
            authzState: authzDirectories(config),
        });
        rmSync(session, { recursive: true, force: true });
        assert.equal(paths.roots.read.length > 64, true);
        const authz = createAuthz(config, work, { paths });
        assert.ok(authz);
        try { await authz.start(); }
        finally { authz.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a stop during an entry closes the task that entry opened', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        // No turn: this entry opens its own just-in-time task, and the caller never finishes it.
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(handle.openedTask, true);
        await authz.shutdown();
        const ledger = new CapabilityLedger({ directory: authz.directory, audit: new CapabilityAudit(space.auditPath), lockTimeoutMs: 200 });
        try { assert.notEqual((await ledger.readTask(handle.taskId))?.closedAt, undefined); }
        finally { ledger.close(); }
    } finally { space.remove(); }
});

test('the instance layout keeps every piece of state where its lifetime belongs', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-layout-'));
    try {
        const state = join(root, 'state');
        mkdirSync(state, { mode: 0o700 });
        const config = validateConfig({
            authz: { enabled: true, stateDir: state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } },
        });
        const first = authzDirectories(config);
        const second = authzDirectories(config);
        // The instance id is fixed for the process and is not a bare pid: it also carries the start time and a random
        // suffix, so a reused pid or a container sharing pid numbers cannot name the same directory.
        assert.match(first.instance, instanceIdPattern);
        assert.equal(first.instance, second.instance);
        assert.equal(first.directory, join(state, 'instances', first.instance));
        // The audit log lives outside the instance directory, because its lifetime is longer than the ledger's: adoption
        // removes an instance directory and must never remove the log.
        assert.equal(first.auditPath, join(state, 'audit', `${first.instance}.jsonl`));
        assert.equal(existsSync(first.directory) && first.directory.includes('audit'), false);
        // Patch sets and copy manifests live beside the instances, so adopting an instance never removes them.
        assert.equal(first.instances, join(state, 'instances'));
        assert.equal(first.patches, join(state, 'patches'));
        assert.equal(first.copies, join(state, 'copies'));
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a refusal is only written to a log that already exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-refusal-'));
    try {
        const state = join(root, 'state');
        mkdirSync(state, { mode: 0o700 });
        const config = validateConfig({
            authz: { enabled: true, stateDir: state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } },
        });
        // The audit directory does not exist yet: a refusal must not create it.
        assert.equal(refusalAuditPathFor(config), undefined);
        const { auditPath } = authzDirectories(config);
        mkdirSync(join(state, 'audit'), { mode: 0o700 });
        // The path it names is the one outside the instance directory, never the instance's own ledger path.
        assert.equal(refusalAuditPathFor(config), auditPath);
        assert.equal(auditPath.includes('/instances/'), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an audit write that failed once makes the gate unavailable only until the log can be written again', async () => {
    const space = setup();
    const authz = space.make();
    try {
        await authz.start();
        await authz.beginTurn();
        writeFileSync(join(space.work, 'a.txt'), 'x');
        const audit = (authz as unknown as { audit: { fd: number } }).audit;
        const writable = audit.fd;
        audit.fd = openSync(space.auditPath, 'r');
        await assert.rejects(authz.enter('read', { path: join(space.work, 'a.txt') }), (error: CapabilityDenied) => error.code === 'audit-unavailable');
        assert.equal(authz.isAvailable, false);
        // While the log still cannot be written, the retry on the next entry keeps refusing: availability is proved by
        // the audit as well as the ledger.
        await assert.rejects(authz.enter('read', { path: join(space.work, 'a.txt') }), (error: CapabilityDenied) => error.code === 'audit-unavailable');
        assert.equal(authz.isAvailable, false);
        closeSync(audit.fd);
        audit.fd = writable;
        // The failure passed: the next entry recovers the gate without a new session, and the log says what was lost.
        const handle = await authz.enter('read', { path: join(space.work, 'a.txt') });
        assert.equal(authz.isAvailable, true);
        await authz.finish(handle, true);
        assert.equal(space.audit().some(line => line.type === 'audit-failure' && line.reason === 'audit-write-incomplete'), true);
        await authz.endTurn();
    } finally { authz.close(); space.remove(); }
});

test('entries that arrive together after a failed start share one recovery', async () => {
    const space = setup();
    const authz = space.make();
    try {
        writeFileSync(join(space.state, 'ledger.lock'), JSON.stringify({ pid: process.pid, at: 1 }));
        await assert.rejects(authz.start());
        rmSync(join(space.state, 'ledger.lock'), { force: true });
        writeFileSync(join(space.work, 'a.txt'), 'x');
        const results = await Promise.allSettled([1, 2, 3].map(() => authz.enter('user_bash', { command: 'true', path: space.work }, { cwd: space.work })));
        assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled', 'fulfilled'], JSON.stringify(results.map(result => result.status === 'rejected' ? String(result.reason) : 'ok')));
        for (const result of results) if (result.status === 'fulfilled') await authz.finish(result.value, true);
    } finally { authz.close(); space.remove(); }
});
