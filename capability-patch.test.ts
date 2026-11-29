import { test } from 'node:test';
import { identityName, ownIdentity } from './capability-proc.ts';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CapabilityRuntime } from './capability-runtime.ts';
import { CapabilityDenied } from './capability.ts';
import { CapabilityAudit } from './capability-audit.ts';
import { normalizeCapabilityPolicy } from './capability-profile.ts';
import { CapabilityWorkspace } from './capability-workspace.ts';
import { CapabilityPatchManager, patchDigest, patchLockName } from './capability-patch.ts';
import { writeJsonFile } from './capability-state.ts';

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-patch-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    const audit = new CapabilityAudit(join(state, 'audit.jsonl'));
    let now = 1_000_000;
    const policy = normalizeCapabilityPolicy({
        networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies,
    });
    // The provider is the same wiring the runtime does: a manager may be created after the workspace, but a release
    // before it exists is an error rather than "no references".
    let manager: CapabilityPatchManager | undefined;
    const workspace = new CapabilityWorkspace({
        directory: state, policy, audit, clock: () => now,
        references: () => {
            if (!manager) throw new Error('References are not wired');
            return manager.referencedCopyIds();
        },
    });
    const patches = new CapabilityPatchManager({ directory: state, policy, audit, workspace, clock: () => now, lockTimeoutMs: 200, lockRetryMs: 1 });
    manager = patches;
    let copyRoot = '';
    const space = {
        root, work, copies, state, audit, policy, workspace, patches,
        advance: (ms: number) => { now += ms; },
        clock: () => now,
        write: (path: string, content: string, mode = 0o644) => {
            const target = join(work, path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, content);
            chmodSync(target, mode);
        },
        copy: (path: string, content: string) => {
            const target = join(copyRoot, path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, content);
        },
        removeCopy: (path: string) => rmSync(join(copyRoot, path)),
        async make(paths: string[], overrides: Record<string, unknown> = {}) {
            const manifest = await workspace.create({ sourceRoot: work, paths, ttlSeconds: 600, taskId: 'task-' + 'a'.repeat(16), ...overrides });
            copyRoot = manifest.copyRoot;
            return manifest;
        },
        close: () => { patches.close(); workspace.close(); audit.close(); },
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
    return space;
}

test('prepares modify, add and delete entries from the copy without reading it at approval', async () => {
    const space = setup();
    try {
        space.write('keep.txt', 'same');
        space.write('change.txt', 'before');
        space.write('gone.txt', 'remove me');
        const manifest = await space.make(['keep.txt', 'change.txt', 'gone.txt']);
        space.copy('change.txt', 'after');
        space.copy('added.txt', 'new file');
        space.removeCopy('gone.txt');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        assert.deepEqual(prepared.entries.map(entry => [entry.path, entry.kind]), [
            ['added.txt', 'add'], ['change.txt', 'modify'], ['gone.txt', 'delete'],
        ]);
        assert.equal(prepared.entries.some(entry => entry.path === 'keep.txt'), false);
        assert.equal(prepared.digest.startsWith('sha256:'), true);
        assert.equal(prepared.state, 'proposed');
        const previews = space.patches.render(prepared);
        assert.equal(previews.length, 3);
        assert.equal(previews[1]!.preview, '1: after');
        const detail = space.patches.renderEntry(prepared, 1);
        assert.equal(detail.before, 'before');
        assert.equal(detail.after, 'after');
    } finally { space.close(); space.remove(); }
});

test('applies an approved set, keeps a backup and records the journal', async () => {
    const space = setup();
    try {
        space.write('change.txt', 'before', 0o640);
        space.write('gone.txt', 'remove me');
        const manifest = await space.make(['change.txt', 'gone.txt']);
        space.copy('change.txt', 'after');
        space.copy('added.txt', 'new');
        space.removeCopy('gone.txt');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        const approved = await space.patches.approve(prepared);
        assert.equal(approved.state, 'approved');
        const report = await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
        assert.deepEqual(report.failed, []);
        assert.equal(readFileSync(join(space.work, 'change.txt'), 'utf8'), 'after');
        assert.equal(readFileSync(join(space.work, 'added.txt'), 'utf8'), 'new');
        assert.equal(existsSync(join(space.work, 'gone.txt')), false);
        assert.equal(space.patches.read(approved.patchSetId).state, 'applied');
        assert.equal(existsSync(join(space.state, `${approved.patchSetId}.journal.json`)), true);
        assert.deepEqual(space.patches.lockedRoots(), []);
    } finally { space.close(); space.remove(); }
});

test('refuses to apply without a matching approval and refuses a stale digest', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        await assert.rejects(space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
        const approved = await space.patches.approve(prepared);
        await assert.rejects(space.patches.apply({ patchSetId: approved.patchSetId, digest: 'sha256:' + '0'.repeat(64) }),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
        assert.equal(space.patches.lockedRoots().length, 1);
    } finally { space.close(); space.remove(); }
});

test('stops with patch-stale when the original changed after the approval', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        space.write('b.txt', 'before b');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'after a');
        space.copy('b.txt', 'after b');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        await space.patches.approve(prepared);
        space.write('b.txt', 'external edit');
        await assert.rejects(space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
            (error: CapabilityDenied) => error.code === 'patch-stale');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
        assert.equal(readFileSync(join(space.work, 'b.txt'), 'utf8'), 'external edit');
        // The original changed under the apply: it stopped, and the untouched remainder could still be offered again.
        assert.equal(space.patches.read(prepared.patchSetId).state, 'stopped');
    } finally { space.close(); space.remove(); }
});

test('rechecks the policy before every write and reports a partial result', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        await space.patches.approve(prepared);
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'a.txt')], protectedPaths: [space.state] },
        });
        try {
            const report = await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
            // The policy denies the target now, which re-planning cannot fix: the set is retired, not merely stopped.
            assert.equal(report.state, 'retired');
            assert.equal(report.failed[0]!.code, 'policy-ceiling');
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
        } finally { narrowed.close(); }
    } finally { space.close(); space.remove(); }
});

test('refuses a write grant for a root with an unapplied patch set', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        const { assertCapabilityWithinPolicy } = await import('./capability-profile.ts');
        const { normalizeCapability } = await import('./capability.ts');
        const capability = normalizeCapability({ fs: { write: [space.work] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        assert.throws(() => assertCapabilityWithinPolicy(capability, space.policy, () => space.patches.lockedRoots()),
            (error: CapabilityDenied) => error.code === 'patch-locked');
        assert.doesNotThrow(() => assertCapabilityWithinPolicy(capability, space.policy));
    } finally { space.close(); space.remove(); }
});

test('rebuilds the approval target when only some files are selected', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        const subset = await space.patches.select(prepared, ['b.txt']);
        assert.notEqual(subset.patchSetId, prepared.patchSetId);
        assert.notEqual(subset.digest, prepared.digest);
        assert.deepEqual(subset.entries.map(entry => entry.path), ['b.txt']);
        assert.equal(space.patches.read(prepared.patchSetId).state, 'superseded');
        const approved = await space.patches.approve(subset);
        const report = await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'a0');
        assert.equal(readFileSync(join(space.work, 'b.txt'), 'utf8'), 'b1');
        await assert.rejects(space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('refuses concurrent applies of the same patch set', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const approval = { patchSetId: prepared.patchSetId, digest: prepared.digest };
        const results = await Promise.allSettled([space.patches.apply(approval), space.patches.apply(approval)]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        const rejected = results.find(result => result.status === 'rejected');
        assert.equal(rejected!.status === 'rejected' && (rejected as PromiseRejectedResult).reason.code, 'patch-locked');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'after');
    } finally { space.close(); space.remove(); }
});

test('aborts unapplied patch sets when the task ends, and removes only a lock whose holder is proved gone', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        await space.patches.approve(prepared);
        assert.deepEqual(await space.patches.abortForTask('task-' + 'a'.repeat(16)), [prepared.patchSetId]);
        assert.equal(space.patches.read(prepared.patchSetId).state, 'retired');
        await assert.rejects(space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
        const { ownIdentity } = await import('./capability-proc.ts');
        const own = ownIdentity();
        const lock = join(space.state, patchLockName(space.work));
        // The recorded process is gone: the pid exists with another start time.
        writeFileSync(lock, JSON.stringify({ ...own, startTicks: own.startTicks! + 1, root: space.work }));
        await space.patches.recover();
        assert.equal(existsSync(lock), false);
        writeFileSync(lock, JSON.stringify({ ...own, root: space.work }));
        await space.patches.recover();
        assert.equal(existsSync(lock), true, 'a live holder keeps its lock');
        // A holder that cannot be judged (another PID namespace, or a pid without its start time) is not proved gone.
        for (const holder of [{ ...own, scope: '0'.repeat(16) }, { pid: own.pid, scope: own.scope }]) {
            writeFileSync(lock, JSON.stringify({ ...holder, root: space.work }));
            await space.patches.recover();
            assert.equal(existsSync(lock), true, JSON.stringify(holder));
        }
    } finally { space.close(); space.remove(); }
});

test('reconciles an interrupted apply without re-applying the rest', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        space.write('b.txt', 'before');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'after');
        space.copy('b.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const report = await space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
        assert.equal(report.state, 'applied');
        const journalPath = join(space.state, `${prepared.patchSetId}.journal.json`);
        const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
        journal.phase = 'applying';
        journal.taskId = prepared.taskId;
        journal.entries[0]!.state = 'applied';
        journal.entries[1]!.state = 'staged';
        writeFileSync(journalPath, JSON.stringify(journal));
        writeFileSync(join(space.work, '.b.txt.hiraishi-' + prepared.patchSetId + '-1.tmp'), 'after');
        writeFileSync(join(space.work, '.a.txt.hiraishi-' + prepared.patchSetId + '-0.tmp'), 'stale partial write');
        const { PrivateDirectory, writeJsonFile } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try {
            journal.phase = 'applying';
            writeJsonFile(directory, `${prepared.patchSetId}.journal.json`, journal);
            writeJsonFile(directory, `${prepared.patchSetId}.json`, { ...space.patches.read(prepared.patchSetId), state: 'applying' });
        } finally { directory.close(); }
        const recovered = await space.patches.recover();
        assert.equal(recovered.length, 1);
        assert.deepEqual(recovered[0]!.applied, [0, 1]);
        assert.deepEqual(recovered[0]!.pending, []);
        assert.equal(recovered[0]!.state, 'applied');
        assert.equal(existsSync(join(space.work, '.b.txt.hiraishi-' + prepared.patchSetId + '-1.tmp')), false);
        assert.equal(existsSync(join(space.work, '.a.txt.hiraishi-' + prepared.patchSetId + '-0.tmp')), true);
        assert.equal(readFileSync(join(space.work, 'b.txt'), 'utf8'), 'after');
    } finally { space.close(); space.remove(); }
});

test('rejects tampered patch metadata and unknown entries', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        const { PrivateDirectory, writeJsonFile } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try { writeJsonFile(directory, `${prepared.patchSetId}.json`, { ...prepared, entries: [{ ...prepared.entries[0]!, mode: 0o777 }] }); }
        finally { directory.close(); }
        assert.throws(() => space.patches.read(prepared.patchSetId), (error: CapabilityDenied) => error.code === 'patch-rejected');
        assert.throws(() => space.patches.renderEntry(prepared, 9), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('ends the task through the runtime by aborting its patches and blocks new writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-rt-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    writeFileSync(join(work, 'a.txt'), 'before');
    const runtime = new CapabilityRuntime({
        directory: state, systemReads: [process.execPath], lockTimeoutMs: 1000, killGraceMs: 0,
        policy: { networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies },
    });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 3, runtimeSeconds: 100 });
        const copy = await runtime.createCopy({ sourceRoot: work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
        writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
        const prepared = await runtime.preparePatch(copy, task.id);
        await runtime.approvePatch(prepared.patchSetId);
        const request = () => ({ fs: { write: [work] }, runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        await assert.rejects(runtime.reserve(task.id, request()), (error: CapabilityDenied) => error.code === 'patch-locked');
        await runtime.endTask(task.id);
        assert.equal(runtime.readPatch(prepared.patchSetId).state, 'retired');
    } finally { runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test('fails closed when patch metadata is unreadable', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        writeFileSync(join(space.state, `${prepared.patchSetId}.json`), '{"broken":');
        assert.throws(() => space.patches.lockedRoots(), (error: CapabilityDenied) => error.code === 'journal-unavailable');
    } finally { space.close(); space.remove(); }
});

test('requires a valid task and refuses a patch for another task', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        await assert.rejects(space.patches.prepare(manifest, 'not-a-task'), (error: CapabilityDenied) => error.code === 'patch-rejected');
        await assert.rejects(space.patches.prepare(manifest, 'task-' + 'b'.repeat(16)), (error: CapabilityDenied) => error.code === 'patch-rejected');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        assert.equal(prepared.taskId, 'task-' + 'a'.repeat(16));
    } finally { space.close(); space.remove(); }
});

test('only a task copy can be granted, never copyWriteRoot itself', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        const { assertCapabilityWithinPolicy } = await import('./capability-profile.ts');
        const { normalizeCapability } = await import('./capability.ts');
        const request = (write: string[]) => normalizeCapability({ fs: { write }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        const scope = { taskId: 'task-' + 'a'.repeat(16), roots: () => space.workspace.copyRootsForTask('task-' + 'a'.repeat(16)) };
        mkdirSync(join(manifest.copyRoot, 'sub'));
        assert.doesNotThrow(() => assertCapabilityWithinPolicy(request([join(manifest.copyRoot, 'sub')]), space.policy, undefined, scope));
        assert.throws(() => assertCapabilityWithinPolicy(request([space.copies]), space.policy, undefined, scope),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
        const other = { taskId: 'task-' + 'b'.repeat(16), roots: () => space.workspace.copyRootsForTask('task-' + 'b'.repeat(16)) };
        assert.throws(() => assertCapabilityWithinPolicy(request([join(manifest.copyRoot, 'sub')]), space.policy, undefined, other),
            (error: CapabilityDenied) => error.code === 'policy-ceiling');
    } finally { space.close(); space.remove(); }
});

test('expires a patch set at approval and apply time', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt'], { ttlSeconds: 1 });
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        space.advance(2000);
        await assert.rejects(space.patches.approve(prepared), (error: CapabilityDenied) => error.code === 'copy-expired');
    } finally { space.close(); space.remove(); }
});

test('records a mode-only change and keeps reads available while a patch is pending', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'same', 0o644);
        const manifest = await space.make(['a.txt']);
        chmodSync(join(manifest.copyRoot, 'a.txt'), 0o600);
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        assert.equal(prepared.entries.length, 1);
        assert.equal(prepared.entries[0]!.kind, 'modify');
        assert.equal(prepared.entries[0]!.beforeMode, 0o644);
        assert.equal(prepared.entries[0]!.afterMode, 0o600);
        assert.equal(prepared.entries[0]!.beforeHash, prepared.entries[0]!.afterHash);
        const approved = await space.patches.approve(prepared);
        await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(statSync(join(space.work, 'a.txt')).mode & 0o777, 0o600);
        const { assertCapabilityWithinPolicy } = await import('./capability-profile.ts');
        const { normalizeCapability } = await import('./capability.ts');
        space.write('b.txt', 'b');
        const readOnly = normalizeCapability({ fs: { read: [space.work] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        await space.make(['b.txt']);
        assert.doesNotThrow(() => assertCapabilityWithinPolicy(readOnly, space.policy, () => space.patches.lockedRoots()));
    } finally { space.close(); space.remove(); }
});

test('serializes different patch sets for the same root', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const first = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const second = await space.make(['b.txt']);
        space.copy('b.txt', 'b1');
        const one = await space.patches.approve(await space.patches.prepare(first, 'task-' + 'a'.repeat(16)));
        const two = await space.patches.approve(await space.patches.prepare(second, 'task-' + 'a'.repeat(16)));
        const [reportOne, reportTwo] = await Promise.all([
            space.patches.apply({ patchSetId: one.patchSetId, digest: one.digest }),
            space.patches.apply({ patchSetId: two.patchSetId, digest: two.digest }),
        ]);
        assert.equal(reportOne.state, 'applied');
        assert.equal(reportTwo.state, 'applied');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'a1');
        assert.equal(readFileSync(join(space.work, 'b.txt'), 'utf8'), 'b1');
    } finally { space.close(); space.remove(); }
});

test('keeps the applied entries and offers the rest as a new proposal', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        try {
            const report = await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
            assert.equal(report.state, 'partial');
            assert.deepEqual(report.applied, [0]);
            const remainder = await space.patches.replan(prepared.patchSetId);
            assert.deepEqual(remainder.entries.map(entry => entry.path), ['b.txt']);
            assert.equal(remainder.state, 'proposed');
            assert.notEqual(remainder.digest, prepared.digest);
        } finally { narrowed.close(); }
    } finally { space.close(); space.remove(); }
});

test('queues an abort behind a running apply and drains before returning', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const applying = space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
        const aborted = space.patches.abortForTask('task-' + 'a'.repeat(16));
        await space.patches.drain();
        await Promise.all([applying, aborted]);
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'a1');
        assert.equal(space.patches.read(prepared.patchSetId).state, 'applied');
    } finally { space.close(); space.remove(); }
});

test('refuses a fifo and fails closed when audit append fails before the write', async () => {
    const { execFileSync } = await import('node:child_process');
    const space = setup();
    try {
        space.write('a.txt', 'before');
        execFileSync('mkfifo', [join(space.work, 'pipe')]);
        await assert.rejects(space.workspace.create({ sourceRoot: space.work, paths: ['pipe'], ttlSeconds: 60, taskId: 'task-' + 'a'.repeat(16) }),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        let calls = 0;
        const brokenAudit = {
            path: space.audit.path,
            append() { calls += 1; if (calls > 0) throw new Error('audit unavailable'); },
            close() { /* noop */ },
        } as unknown as CapabilityAudit;
        const manager = new CapabilityPatchManager({ directory: space.state, policy: space.policy, workspace: space.workspace, audit: brokenAudit, clock: space.clock });
        try {
            await assert.rejects(manager.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
                (error: CapabilityDenied) => error.code === 'audit-unavailable');
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
        } finally { manager.close(); }
    } finally { space.close(); space.remove(); }
});

test('rejects a manifest whose copy root is outside the configured copy root', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        const tampered = { ...manifest, copyRoot: join(space.work, 'fake'), digest: '' };
        const { copyDigest } = await import('./capability-workspace.ts');
        tampered.digest = copyDigest(tampered as never);
        writeFileSync(join(space.state, `${manifest.copyId}.manifest.json`), JSON.stringify(tampered));
        assert.throws(() => space.workspace.readManifest(manifest.copyId), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        assert.throws(() => space.workspace.assertManifestLocation(tampered as never), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('runtime refuses a patch for a closed task', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-rt2-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    writeFileSync(join(work, 'a.txt'), 'before');
    const runtime = new CapabilityRuntime({
        directory: state, systemReads: [process.execPath], lockTimeoutMs: 1000, policyVersion: 1, killGraceMs: 0,
        policy: { networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies },
    });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        const copy = await runtime.createCopy({ sourceRoot: work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
        assert.equal(copy.policyVersion, 1);
        writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
        await runtime.endTask(task.id);
        await assert.rejects(runtime.preparePatch(copy, task.id), (error: CapabilityDenied) => error.code === 'task-closed');
    } finally { runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test('packaging lists the new capability modules', async () => {
    const { readFileSync: read } = await import('node:fs');
    const manifest = JSON.parse(read(new URL('./package.json', import.meta.url), 'utf8'));
    for (const file of ['capability-workspace.ts', 'capability-patch.ts'])
        assert.equal(manifest.files.includes(file), true, `${file} must be published`);
});

test('refuses a copy entry that became a symlink before scanning', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        space.write('outside-secret.txt', 'secret');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const { symlinkSync, unlinkSync } = await import('node:fs');
        const target = join(manifest.copyRoot, 'a.txt');
        unlinkSync(target);
        symlinkSync(join(space.work, 'outside-secret.txt'), target);
        await assert.rejects(space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('does not clean its own lock while an apply is in flight', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const { ownIdentity } = await import('./capability-proc.ts');
        const lock = join(space.state, patchLockName(space.work));
        writeFileSync(lock, JSON.stringify({ ...ownIdentity(), root: space.work, token: 'held' }));
        const applying = space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
        await space.patches.recover();
        assert.equal(existsSync(lock), true);
        await assert.rejects(applying, (error: CapabilityDenied) => error.code === 'patch-locked');
    } finally { space.close(); space.remove(); }
});

test('detects a replaced source root even when the copy has no files', async () => {
    const space = setup();
    try {
        mkdirSync(join(space.work, 'inner'));
        const manifest = await space.make([]);
        assert.deepEqual(manifest.entries, []);
        const moved = join(space.root, 'moved');
        renameSync(space.work, moved);
        mkdirSync(space.work, { mode: 0o700 });
        await assert.rejects(space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)),
            (error: CapabilityDenied) => error.code === 'patch-stale');
    } finally { space.close(); space.remove(); }
});

test('never overwrites a file that appeared before an add', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('added.txt', 'from copy');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        writeFileSync(join(space.work, 'added.txt'), 'concurrent writer');
        const report = await space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
        assert.equal(report.state, 'stopped');
        assert.equal(report.failed[0]!.code, 'patch-stale');
        assert.equal(readFileSync(join(space.work, 'added.txt'), 'utf8'), 'concurrent writer');
    } finally { space.close(); space.remove(); }
});

test('applies the remainder only after it is re-approved', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        try {
            await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
            const remainder = await space.patches.replan(prepared.patchSetId);
            assert.equal(space.patches.read(prepared.patchSetId).state, 'superseded');
            await assert.rejects(space.patches.apply({ patchSetId: remainder.patchSetId, digest: remainder.digest }),
                (error: CapabilityDenied) => error.code === 'patch-rejected');
            const approved = await space.patches.approve(remainder);
            const report = await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
            assert.equal(report.state, 'applied');
            assert.equal(readFileSync(join(space.work, 'b.txt'), 'utf8'), 'b1');
        } finally { narrowed.close(); }
    } finally { space.close(); space.remove(); }
});

test('aborts a patch set that was left applying without a journal', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        const { PrivateDirectory, writeJsonFile } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try { writeJsonFile(directory, `${prepared.patchSetId}.json`, { ...prepared, state: 'applying' }); }
        finally { directory.close(); }
        const recovered = await space.patches.recover();
        assert.equal(recovered.length, 0);
        assert.equal(space.patches.read(prepared.patchSetId).state, 'stopped');
    } finally { space.close(); space.remove(); }
});

test('keeps a lock owned by a live process', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        await space.make(['a.txt']);
        const { processStartTicks } = await import('./capability-proc.ts');
        const lock = join(space.state, patchLockName(space.work));
        let startTicks: number;
        try { startTicks = processStartTicks(1); }
        catch { return; }
        writeFileSync(lock, JSON.stringify({ pid: 1, startTicks, root: space.work }));
        await space.patches.recover();
        assert.equal(existsSync(lock), true);
    } finally { space.close(); space.remove(); }
});

test('does not call a mode-mismatched target applied during recovery', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'same', 0o644);
        const manifest = await space.make(['a.txt']);
        chmodSync(join(manifest.copyRoot, 'a.txt'), 0o600);
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const { PrivateDirectory, writeJsonFile } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try {
            writeJsonFile(directory, `${prepared.patchSetId}.json`, { ...prepared, state: 'applying' });
            writeJsonFile(directory, `${prepared.patchSetId}.journal.json`, {
                version: 1, patchSetId: prepared.patchSetId, digest: prepared.digest, root: prepared.root, taskId: prepared.taskId,
                phase: 'applying', auditPending: false, startedAt: 1, entries: [{ index: 0, path: 'a.txt', kind: 'modify', state: 'staged' }],
            });
        } finally { directory.close(); }
        const recovered = await space.patches.recover();
        assert.equal(recovered.length, 1);
        assert.deepEqual(recovered[0]!.pending, [0]);
        assert.equal(space.patches.read(prepared.patchSetId).state, 'stopped');
    } finally { space.close(); space.remove(); }
});

test('refuses to apply after the patch set expired', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt'], { ttlSeconds: 5 });
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        space.advance(6000);
        await assert.rejects(space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
            (error: CapabilityDenied) => error.code === 'copy-expired');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
    } finally { space.close(); space.remove(); }
});

test('refuses recovery when patch metadata is unreadable', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        writeFileSync(join(space.state, `${prepared.patchSetId}.json`), 'not json');
        await assert.rejects(space.patches.recover(), (error: CapabilityDenied) => error.code === 'journal-unavailable');
    } finally { space.close(); space.remove(); }
});

test('re-sends a pending apply audit during recovery', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const { PrivateDirectory, writeJsonFile } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try {
            writeJsonFile(directory, `${prepared.patchSetId}.json`, { ...prepared, state: 'stopped' });
            writeJsonFile(directory, `${prepared.patchSetId}.journal.json`, {
                version: 1, patchSetId: prepared.patchSetId, digest: prepared.digest, root: prepared.root, taskId: prepared.taskId,
                phase: 'aborted', auditPending: true, startedAt: 1, finishedAt: 2,
                entries: [{ index: 0, path: 'a.txt', kind: 'modify', state: 'pending' }],
            });
        } finally { directory.close(); }
        await space.patches.recover();
        const journal = JSON.parse(readFileSync(join(space.state, `${prepared.patchSetId}.journal.json`), 'utf8'));
        assert.equal(journal.auditPending, false);
    } finally { space.close(); space.remove(); }
});

const task = 'task-' + 'a'.repeat(16);

// The instance of a process that is gone: the same pid with another start time. A manager given it stands for the process
// that crashed, so a later manager may recover what it left.
function goneInstance(): string {
    const own = ownIdentity();
    return `${identityName({ ...own, startTicks: own.startTicks! + 1 })}-${randomBytes(4).toString('hex')}`;
}

function managerWith(space: ReturnType<typeof setup>, extra: Record<string, unknown>) {
    return new CapabilityPatchManager({
        directory: space.state, policy: space.policy, audit: space.audit, workspace: space.workspace,
        clock: space.clock, lockTimeoutMs: 200, lockRetryMs: 1, ...extra,
    });
}

test('an abort while the journal is applying keeps the set terminal and recovery still reports what landed', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const hooked = managerWith(space, {
            instance: goneInstance(),
            journalHook: (_name: string, value: unknown) => {
                const doc = value as { entries?: { state: string }[] };
                if (doc.entries?.some(entry => entry.state === 'applied')) throw new CapabilityDenied('journal-unavailable', 'journal write failed after rename');
            },
        });
        try {
            const prepared = await hooked.prepare(manifest, task);
            const approved = await hooked.approve(prepared);
            await assert.rejects(hooked.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
                (error: CapabilityDenied) => error.code === 'journal-unavailable');
            // The rename already reached the target, but the journal still says staged.
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'after');
            assert.deepEqual(await hooked.abortForTask(task), [approved.patchSetId]);
            assert.equal(hooked.read(approved.patchSetId).state, 'retired');
            assert.deepEqual(hooked.lockedRoots(), []);
        } finally { hooked.close(); }
        const clean = managerWith(space, {});
        try {
            const results = await clean.recover();
            assert.equal(results.length, 1);
            assert.deepEqual(results[0]!.applied, [0]);
            // The report says what the filesystem shows: every selected entry reached its target. The set stays retired
            // because that is the decision the task end already took; recovery does not revive it.
            assert.equal(results[0]!.state, 'applied');
            // The terminal set state is authoritative: recovery must not revive it and lock the root again.
            assert.equal(clean.read(results[0]!.patchSetId).state, 'retired');
            assert.deepEqual(clean.lockedRoots(), []);
        } finally { clean.close(); }
    } finally { space.close(); space.remove(); }
});

test('apply writes only through the root descriptor it verified', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.prepare(manifest, task);
        const approved = await space.patches.approve(prepared);
        // Make verifySource pass so the check under test is the identity of the directory that is opened for the write.
        const verify = space.workspace.verifySource;
        (space.workspace as unknown as { verifySource: () => void }).verifySource = () => undefined;
        renameSync(space.work, join(space.root, 'work-moved'));
        mkdirSync(space.work);
        writeFileSync(join(space.work, 'a.txt'), 'decoy');
        try {
            await assert.rejects(space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
                (error: CapabilityDenied) => error.code === 'patch-stale');
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'decoy');
        } finally { (space.workspace as unknown as { verifySource: typeof verify }).verifySource = verify; }
    } finally { space.close(); space.remove(); }
});

test('a .git directory inside the copy is refused as a patch entry', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        space.write('.git/hooks/existing', 'x');
        const manifest = await space.make(['a.txt']);
        space.copy('.git/hooks/pre-commit', '#!/bin/sh\n');
        await assert.rejects(space.patches.prepare(manifest, task), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('a hard link inside the copy is refused', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        space.write('outside.txt', 'outside');
        const manifest = await space.make(['a.txt']);
        const { linkSync } = await import('node:fs');
        linkSync(join(space.work, 'outside.txt'), join(manifest.copyRoot, 'linked.txt'));
        await assert.rejects(space.patches.prepare(manifest, task), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('an add below a directory that does not exist is refused at prepare time', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        const manifest = await space.make(['a.txt']);
        space.copy('newdir/inside.txt', 'new');
        await assert.rejects(space.patches.prepare(manifest, task), (error: CapabilityDenied) => error.code === 'patch-rejected');
        assert.equal(existsSync(join(space.work, 'newdir')), false);
    } finally { space.close(); space.remove(); }
});

test('a newer preparation supersedes earlier proposals and the root stays usable', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const first = await space.patches.prepare(manifest, task);
        const second = await space.patches.prepare(manifest, task);
        assert.equal(space.patches.read(first.patchSetId).state, 'superseded');
        assert.equal(second.state, 'proposed');
        // Approving a set retires every other proposal on the same root, so the root is free for the apply.
        const approved = await space.patches.approve(second);
        // The superseded proposal no longer holds anything; the approved set that can still be applied does.
        assert.deepEqual(space.patches.lockedRoots(), [approved.root]);
        const report = await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
    } finally { space.close(); space.remove(); }
});

test('selecting from an object that is no longer proposed is refused', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        space.write('b.txt', 'before');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'after');
        space.copy('b.txt', 'after');
        const prepared = await space.patches.prepare(manifest, task);
        const selected = await space.patches.select(prepared, ['a.txt']);
        assert.equal(space.patches.read(prepared.patchSetId).state, 'superseded');
        await assert.rejects(space.patches.select(prepared, ['a.txt']), (error: CapabilityDenied) => error.code === 'patch-rejected');
        assert.equal(space.patches.read(selected.patchSetId).state, 'proposed');
    } finally { space.close(); space.remove(); }
});

test('recovery survives a target tree that disappeared, and unreadable locks are kept', async () => {
    const space = setup();
    try {
        const { writeFileSync: write, rmSync: remove } = await import('node:fs');
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        let journals = 0;
        const hooked = managerWith(space, {
            instance: goneInstance(),
            journalHook: () => { if (++journals > 1) throw new CapabilityDenied('journal-unavailable', 'stop after the journal'); },
        });
        try {
            const prepared = await hooked.prepare(manifest, task);
            const approved = await hooked.approve(prepared);
            await assert.rejects(hooked.apply({ patchSetId: approved.patchSetId, digest: approved.digest }));
        } finally { hooked.close(); }
        remove(space.work, { recursive: true, force: true });
        const clean = managerWith(space, {});
        try {
            const results = await clean.recover();
            assert.equal(results.length, 1);
            assert.deepEqual(results[0]!.pending, [0]);
            const unreadable = join(space.state, patchLockName(space.work));
            write(unreadable, 'not json');
            // A lock whose payload cannot be read is left for a human instead of being deleted by recovery.
            assert.deepEqual(await clean.recover(), []);
            assert.equal(existsSync(unreadable), true);
        } finally { clean.close(); }
    } finally { space.close(); space.remove(); }
});

test('a live apply lock makes recovery skip the set instead of rewriting its journal', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        let journals = 0;
        const hooked = managerWith(space, {
            journalHook: () => { if (++journals > 1) throw new CapabilityDenied('journal-unavailable', 'stop after the journal'); },
        });
        try {
            const prepared = await hooked.prepare(manifest, task);
            const approved = await hooked.approve(prepared);
            await assert.rejects(hooked.apply({ patchSetId: approved.patchSetId, digest: approved.digest }));
            const lock = join(space.state, patchLockName(space.work));
            const { writeFileSync: write } = await import('node:fs');
            const { processStartTicks } = await import('./capability-proc.ts');
            write(lock, JSON.stringify({ pid: process.pid, startTicks: processStartTicks(process.pid), token: 'other', at: Date.now() }));
            const clean = managerWith(space, {});
            try {
                assert.deepEqual(await clean.recover(), []);
                assert.equal(existsSync(lock), true);
            } finally { clean.close(); }
        } finally { hooked.close(); }
    } finally { space.close(); space.remove(); }
});

test('the approval summary shows modes and world-writable results are refused', async () => {
    const space = setup();
    try {
        space.write('run.sh', 'echo before', 0o644);
        const manifest = await space.make(['run.sh']);
        space.copy('run.sh', 'echo after');
        const { chmodSync } = await import('node:fs');
        chmodSync(join(manifest.copyRoot, 'run.sh'), 0o755);
        const prepared = await space.patches.prepare(manifest, task);
        const summary = space.patches.render(prepared)[0]!;
        assert.equal(summary.beforeMode, 0o644);
        assert.equal(summary.afterMode, 0o755);
        chmodSync(join(manifest.copyRoot, 'run.sh'), 0o666);
        await assert.rejects(space.patches.prepare(manifest, task), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('a failed temporary write is removed and unreadable metadata stops an abort', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const hooked = managerWith(space, { journalHook: () => { throw new CapabilityDenied('journal-unavailable', 'stop'); } });
        let approvedId = '';
        try {
            const prepared = await hooked.prepare(manifest, task);
            const approved = await hooked.approve(prepared);
            approvedId = approved.patchSetId;
            await assert.rejects(hooked.apply({ patchSetId: approved.patchSetId, digest: approved.digest }));
        } finally { hooked.close(); }
        assert.equal(existsSync(join(space.work, `.a.txt.hiraishi-${approvedId}-0.tmp`)), false);
        const { writeFileSync: write } = await import('node:fs');
        write(join(space.state, `${approvedId}.json`), '{');
        await assert.rejects(space.patches.abortForTask(task), (error: CapabilityDenied) => error.code === 'journal-unavailable');
    } finally { space.close(); space.remove(); }
});

test('a patch whose blobs exceed maxTotalBytes is refused', async () => {
    const space = setup();
    try {
        space.write('a.txt', '0123456789');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', '0123456789');
        space.copy('b.txt', 'more bytes');
        const tiny = managerWith(space, { maxTotalBytes: 8 });
        try { await assert.rejects(tiny.prepare(manifest, task), (error: CapabilityDenied) => error.code === 'copy-limit'); }
        finally { tiny.close(); }
    } finally { space.close(); space.remove(); }
});

test('a mode change is refused only when it adds group or world write bits', async () => {
    const space = setup();
    try {
        // An existing 0664 file that is modified keeps the mode it already has: refusing that would make every
        // umask-002 workspace unwritable.
        space.write('group.txt', 'before', 0o664);
        const manifest = await space.make(['group.txt']);
        space.copy('group.txt', 'after');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        assert.deepEqual(prepared.entries.map(entry => [entry.kind, entry.beforeMode, entry.afterMode]), [['modify', 0o664, 0o664]]);

        // Adding the group-write bit to a file that did not have it is refused.
        space.write('plain.txt', 'before', 0o644);
        const second = await space.make(['plain.txt']);
        space.copy('plain.txt', 'after');
        chmodSync(join(second.copyRoot, 'plain.txt'), 0o664);
        await assert.rejects(space.patches.prepare(second, 'task-' + 'a'.repeat(16)),
            (error: CapabilityDenied) => error.code === 'patch-rejected');

        // A new file that is group-writable is refused as well.
        const third = await space.make(['group.txt']);
        space.copy('group.txt', 'new', );
        chmodSync(join(third.copyRoot, 'group.txt'), 0o664);
        space.copy('added.txt', 'added');
        chmodSync(join(third.copyRoot, 'added.txt'), 0o664);
        await assert.rejects(space.patches.prepare(third, 'task-' + 'a'.repeat(16)),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('approving a set retires a proposal from another copy of the same root', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const first = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const firstSet = await space.patches.prepare(first, 'task-' + 'a'.repeat(16));
        // A second copy of the same source, with its own proposal.
        const second = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const secondSet = await space.patches.prepare(second, 'task-' + 'a'.repeat(16));
        assert.deepEqual(space.patches.lockedRoots().sort(), [firstSet.root]);
        const approved = await space.patches.approve(secondSet);
        assert.equal(space.patches.read(firstSet.patchSetId).state, 'superseded');
        // Only the approved set holds the root; the proposal from the other copy is superseded.
        assert.deepEqual(space.patches.lockedRoots(), [approved.root]);
        const report = await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
    } finally { space.close(); space.remove(); }
});

test('rejecting a recovered set makes its journal terminal without claiming nothing landed', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        space.write('b.txt', 'before');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'after');
        space.copy('b.txt', 'after');
        const patchModule = await import('./capability-patch.ts');
        let writes = 0;
        const manager = new patchModule.CapabilityPatchManager({
            directory: space.state, policy: space.policy, audit: space.audit, workspace: space.workspace, clock: space.clock,
            lockTimeoutMs: 200, lockRetryMs: 1,
            journalHook: () => { writes += 1; if (writes === 4) throw new Error('journal unavailable'); },
        });
        try {
            const prepared = await manager.prepare(manifest, 'task-' + 'a'.repeat(16));
            const approved = await manager.approve(prepared);
            // The journal cannot record the second entry, so the run stops with the first entry applied.
            const report = await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
            assert.equal(report.state, 'partial');
            await manager.reject(approved.patchSetId, 'no');
            const journal = JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8'));
            // The phase describes the entries, not the decision: one entry landed, so the journal says partial even
            // though the set is aborted. 'aborted' therefore always means "nothing landed".
            assert.equal(journal.phase, 'partial');
            assert.equal(typeof journal.finishedAt, 'number');
            assert.equal(manager.read(approved.patchSetId).state, 'retired');
        } finally { manager.close(); }
    } finally { space.close(); space.remove(); }
});

test('recovery does not judge or clean a root that was replaced', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        space.write('b.txt', 'before');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'after');
        space.copy('b.txt', 'after');
        const patchModule = await import('./capability-patch.ts');
        // A journal hook that fails on the second entry leaves the set applying with the first rename done.
        let writes = 0;
        const manager = new patchModule.CapabilityPatchManager({
            directory: space.state, policy: space.policy, audit: space.audit, workspace: space.workspace, clock: space.clock,
            lockTimeoutMs: 200, lockRetryMs: 1,
            journalHook: () => { writes += 1; if (writes === 3) throw new Error('journal unavailable'); },
        });
        try {
            const prepared = await manager.prepare(manifest, 'task-' + 'a'.repeat(16));
            const approved = await manager.approve(prepared);
            await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }));
            // The approved root is replaced by a look-alike tree that already contains the approved content.
            const moved = `${space.work}.moved`;
            renameSync(space.work, moved);
            mkdirSync(space.work, { mode: 0o700 });
            writeFileSync(join(space.work, 'a.txt'), 'after');
            writeFileSync(join(space.work, 'b.txt'), 'after');
            const recovered = await manager.recover();
            // Without the approved identity nothing is judged applied on the replacement tree.
            assert.deepEqual(recovered.flatMap(entry => entry.applied), []);
            assert.notEqual(manager.read(approved.patchSetId).state, 'applied');
        } finally { manager.close(); }
    } finally { space.close(); space.remove(); }
});

test('an added file is not written when its parent directory was swapped after the approval', async () => {
    const space = setup();
    try {
        // An add has no manifest entry of its own, so verifySource cannot notice that the parent changed; the parent's
        // identity recorded at prepare is what stops the write.
        mkdirSync(join(space.work, 'pub'), { mode: 0o700 });
        const manifest = await space.make([]);
        space.copy('pub/added.txt', 'new file');
        const prepared = await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16));
        assert.deepEqual(prepared.entries.map(entry => entry.kind), ['add']);
        const approved = await space.patches.approve(prepared);
        // The approved parent is moved away and a different directory with the same name takes its place. Every path
        // string still matches.
        renameSync(join(space.work, 'pub'), join(space.work, 'pub-old'));
        mkdirSync(join(space.work, 'pub'), { mode: 0o700 });
        const report = await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'stopped');
        assert.deepEqual(report.failed.map(entry => entry.code), ['patch-stale']);
        assert.equal(existsSync(join(space.work, 'pub', 'added.txt')), false);
    } finally { space.close(); space.remove(); }
});

test('a directory moved during the apply is not chased by path and its original is never deleted', async () => {
    const space = setup();
    try {
        space.write('pub/a.txt', 'before');
        const manifest = await space.make(['pub/a.txt']);
        space.copy('pub/a.txt', 'after');
        // The write is placed through the directory the approval pinned, and the directory is renamed afterwards. The
        // inode is what the write goes through, so the content lands in the renamed directory; the apply does not follow
        // the old path and does not remove anything to "undo" it.
        const hooked = managerWith(space, {
            journalHook: (name: string, value: unknown) => {
                if (!name.endsWith('.journal.json')) return;
                if (!JSON.stringify(value).includes('"staged"')) return;
                if (existsSync(join(space.work, 'pub'))) renameSync(join(space.work, 'pub'), join(space.work, 'moved'));
            },
        });
        try {
            const prepared = await hooked.prepare(manifest, task);
            const approved = await hooked.approve(prepared);
            const report = await hooked.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
            assert.equal(report.state, 'applied');
            assert.equal(readFileSync(join(space.work, 'moved', 'a.txt'), 'utf8'), 'after');
        } finally { hooked.close(); }
    } finally { space.close(); space.remove(); }
});

test('a set that was already replanned cannot produce a second successor', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, task));
        // The second entry is refused at apply time, so the set stops with an unapplied remainder.
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        try {
            const report = await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest });
            assert.equal(report.state, 'partial');
        } finally { narrowed.close(); }
        // The task is still open, so the remainder is offered as a new proposal and the stopped set is superseded.
        const successor = await space.patches.replan(prepared.patchSetId);
        assert.notEqual(successor.patchSetId, prepared.patchSetId);
        assert.equal(space.patches.read(prepared.patchSetId).state, 'superseded');
        // A second replan is refused before anything is written: no new set file appears (rebuild() persists first).
        const sets = () => readdirSync(space.state).filter(name => /^patch-[0-9a-f]{16}\.json$/.test(name)).sort();
        const before = sets();
        await assert.rejects(space.patches.replan(prepared.patchSetId), (error: CapabilityDenied) => error.code === 'patch-rejected');
        assert.deepEqual(sets(), before);
        assert.equal(successor.state, 'proposed');
        // A terminal set cannot be retired a second time by a rejection either.
        await space.patches.reject(successor.patchSetId);
        await assert.rejects(space.patches.reject(successor.patchSetId), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('a stopped set whose remainder is still offerable keeps its copy and its root', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, task));
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        try { assert.equal((await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest })).state, 'partial'); }
        finally { narrowed.close(); }
        // The run stopped with an unapplied remainder and the task is still open, so the tree the next proposal would
        // read must survive and the root stays locked against a concurrent copy.
        assert.equal(space.patches.read(prepared.patchSetId).state, 'partial');
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), true);
        assert.deepEqual(space.patches.lockedRoots(), [space.work]);
        await assert.rejects(space.workspace.release(manifest.copyId, 'manual'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        const successor = await space.patches.replan(prepared.patchSetId);
        const stored = JSON.parse(readFileSync(join(space.state, `${successor.patchSetId}.json`), 'utf8'));
        // The successor names the set it replaced, and it was written before the predecessor was superseded.
        assert.equal(stored.replannedFrom, prepared.patchSetId);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), true);
        // The successor was proposed, not applied; rejecting it retires the last proposal for this copy.
        await space.patches.reject(successor.patchSetId);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), false);
        assert.deepEqual(space.patches.lockedRoots(), []);
        await space.workspace.release(manifest.copyId, 'manual');
    } finally { space.close(); space.remove(); }
});

test('a task end retires an offerable remainder and releases its copy and root at once', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, task));
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        try { assert.equal((await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest })).state, 'partial'); }
        finally { narrowed.close(); }
        assert.deepEqual(space.patches.lockedRoots(), [space.work]);
        await space.patches.abortForTask(task);
        // The task ended, so the set is retired, not stopped: nothing may revive it, and it holds nothing any more.
        assert.equal(space.patches.read(prepared.patchSetId).state, 'retired');
        assert.deepEqual(space.patches.lockedRoots(), []);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), false);
        await assert.rejects(space.patches.replan(prepared.patchSetId), (error: CapabilityDenied) => error.code === 'patch-rejected');
        await space.workspace.release(manifest.copyId, 'manual');
    } finally { space.close(); space.remove(); }
});

test('a set whose window closed releases its root and its copy', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, task));
        assert.deepEqual(space.patches.lockedRoots(), [space.work]);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), true);
        // Past its own deadline the set can neither be applied nor replanned, so it holds nothing.
        space.advance(700_000);
        assert.deepEqual(space.patches.lockedRoots(), []);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), false);
        await space.workspace.release(manifest.copyId, 'manual');
        assert.equal(space.patches.read(approved.patchSetId).state, 'approved');
    } finally { space.close(); space.remove(); }
});

test('recovery writes the slots it judged as applied, so replan never offers them again', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        // The journal write after the rename cannot be recorded: the file lands but the slot stays 'staged'.
        const hooked = managerWith(space, {
            instance: goneInstance(),
            journalHook: (name: string, value: unknown) => {
                if (!name.endsWith('.journal.json')) return;
                const doc = value as { entries?: { state: string }[] };
                if (doc.entries?.some(entry => entry.state === 'applied')) throw new CapabilityDenied('journal-unavailable', 'journal write failed after rename');
            },
        });
        let prepared;
        try {
            prepared = await hooked.approve(await hooked.prepare(manifest, task));
            await assert.rejects(hooked.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }),
                (error: CapabilityDenied) => error.code === 'journal-unavailable');
        } finally { hooked.close(); }
        const clean = managerWith(space, {});
        try {
            const results = await clean.recover();
            assert.deepEqual(results[0]!.applied, [0]);
            const journal = JSON.parse(readFileSync(join(space.state, `${prepared.patchSetId}.journal.json`), 'utf8'));
            // The applied slot is persisted as applied; a staged slot would be offered again by replan.
            assert.deepEqual(journal.entries.map((entry: { state: string }) => entry.state), ['applied', 'pending']);
            assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'a1');
            // The remainder is the only thing offered: an entry that already landed must not be proposed again.
            const successor = await clean.replan(results[0]!.patchSetId);
            assert.deepEqual(successor.entries.map(entry => entry.path), ['b.txt']);
            assert.equal(successor.replannedFrom, results[0]!.patchSetId);
        } finally { clean.close(); }
    } finally { space.close(); space.remove(); }
});

test('an approval whose audit line cannot be written stays a proposal', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const prepared = await space.patches.prepare(manifest, task);
        let failing = true;
        const audit = {
            path: space.audit.path,
            append(record: { type: string }) {
                if (failing && record.type === 'patch-approve') throw new Error('audit write failed');
                return space.audit.append(record as never);
            },
            close() { /* borrowed */ },
        } as unknown as CapabilityAudit;
        const manager = new CapabilityPatchManager({
            directory: space.state, policy: space.policy, audit, workspace: space.workspace, clock: space.clock, lockTimeoutMs: 200, lockRetryMs: 1,
        });
        try {
            await assert.rejects(manager.approve(prepared), (error: CapabilityDenied) => error.code === 'audit-unavailable');
            // Nothing the log never saw became approved, so the set is still a proposal and can be approved later.
            assert.equal(manager.read(prepared.patchSetId).state, 'proposed');
            failing = false;
            assert.equal((await manager.approve(prepared)).state, 'approved');
        } finally { manager.close(); }
    } finally { space.close(); space.remove(); }
});

test('a copy that an unapplied patch set still needs cannot be released', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const prepared = await space.patches.prepare(manifest, task);
        // Release and garbage collection make the same decision from the same provider: a tree an unapplied set still
        // needs is not removable, whether it is released explicitly or collected.
        await assert.rejects(space.workspace.release(manifest.copyId, 'manual'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        const garbage = await space.workspace.collectGarbage(space.clock() + 10_000);
        assert.equal(garbage.copies.includes(manifest.copyId), false);
        assert.equal(existsSync(manifest.copyRoot), true);
        await space.patches.abortForTask(task);
        await space.workspace.release(manifest.copyId, 'manual');
        assert.equal(existsSync(manifest.copyRoot), false);
    } finally { space.close(); space.remove(); }
});

test('applies to a nested root wait for the ancestor that is already applying', async () => {
    const space = setup();
    try {
        space.write('sub/a.txt', 'a0');
        space.write('sub/b.txt', 'b0');
        const outerManifest = await space.make(['sub/a.txt'], { sourceRoot: space.work });
        space.copy('sub/a.txt', 'a1');
        // A second set whose root is the nested directory: the two roots are different names, so only the ancestor lock
        // can keep them apart.
        const innerManifest = await space.make(['b.txt'], { sourceRoot: join(space.work, 'sub') });
        space.copy('b.txt', 'b1');
        const first = await space.patches.approve(await space.patches.prepare(outerManifest, task));
        const second = await space.patches.approve(await space.patches.prepare(innerManifest, task));
        let release!: () => void;
        const barrier = new Promise<void>(resolve => { release = resolve; });
        // The outer apply holds the ancestor lock while it waits. The nested apply must not run in that window: without
        // the ancestor locks it would be free to proceed, because its own root is a different name.
        const outer = space.patches.apply({ patchSetId: first.patchSetId, digest: first.digest }, { assertRunnable: () => barrier });
        await new Promise(resolve => setTimeout(resolve, 20));
        const inner = space.patches.apply({ patchSetId: second.patchSetId, digest: second.digest });
        const raced = await Promise.race([
            inner.then(() => 'inner-finished'),
            new Promise(resolve => setTimeout(() => resolve('blocked'), 60)),
        ]);
        release();
        const one = await outer;
        const two = await inner;
        assert.equal(raced, 'blocked');
        assert.equal(one.state, 'applied');
        assert.equal(two.state, 'applied');
        assert.equal(readFileSync(join(space.work, 'sub/a.txt'), 'utf8'), 'a1');
        assert.equal(readFileSync(join(space.work, 'sub/b.txt'), 'utf8'), 'b1');
    } finally { space.close(); space.remove(); }
});

test('a refused configuration does not leak the state directory descriptor', () => {
    const space = setup();
    try {
        const count = () => readdirSync('/proc/self/fd').length;
        const before = count();
        for (let index = 0; index < 10; index++)
            assert.throws(() => new CapabilityPatchManager({ directory: space.state, policy: space.policy, audit: space.audit, workspace: space.workspace, maxEntries: 0 }));
        assert.equal(count(), before);
    } finally { space.close(); space.remove(); }
});

test('the runtime wires release to the patch manager, so a referenced copy cannot be released through it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-rt-release-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    writeFileSync(join(work, 'a.txt'), 'before');
    const runtime = new CapabilityRuntime({
        directory: state, systemReads: [process.execPath], lockTimeoutMs: 1000, killGraceMs: 0,
        policy: { networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies },
    });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 2, runtimeSeconds: 100 });
        const copy = await runtime.createCopy({ sourceRoot: work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
        writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
        const prepared = await runtime.preparePatch(copy, task.id);
        // The runtime owns the ordering, so the provider it installs is what release consults.
        await assert.rejects(runtime.releaseCopy(copy.copyId, 'manual'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        assert.equal(existsSync(copy.copyRoot), true);
        await runtime.endTask(task.id);
        assert.equal(runtime.readPatch(prepared.patchSetId).state, 'retired');
        await runtime.releaseCopy(copy.copyId, 'manual');
        assert.equal(existsSync(copy.copyRoot), false);
    } finally { runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a stopped set keeps its root until its owner retires it, whoever looks', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        space.copy('a.txt', 'a1');
        space.copy('b.txt', 'b1');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const narrowed = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        try { assert.equal((await narrowed.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest })).state, 'partial'); }
        finally { narrowed.close(); }
        // The answer comes from the set, not from anybody's ledger: another instance sharing the directory sees the same
        // held root, and cannot end the set itself.
        const other = new CapabilityPatchManager({ directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock, policy: space.policy });
        try {
            assert.deepEqual(other.lockedRoots(), [space.work]);
            assert.deepEqual(await other.abortForTask('task-' + 'a'.repeat(16)), []);
            assert.deepEqual(await other.abortOwned('policy-change'), []);
            assert.deepEqual(other.lockedRoots(), [space.work]);
        } finally { other.close(); }
        // The task end of the owner is what releases it.
        assert.deepEqual(await space.patches.abortForTask('task-' + 'a'.repeat(16)), [prepared.patchSetId]);
        assert.deepEqual(space.patches.lockedRoots(), []);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), false);
        await assert.rejects(space.patches.replan(prepared.patchSetId), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('a set that is being applied keeps its root even after its window closed', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        // An apply that is in flight cannot be interrupted by the clock: the files are being written now.
        const { patchDigest } = await import('./capability-patch.ts');
        const applying = { ...approved, state: 'applying' as const };
        const { PrivateDirectory, writeJsonFile: write } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try { write(directory, `${applying.patchSetId}.json`, { ...applying, digest: patchDigest(applying as never) }); }
        finally { directory.close(); }
        space.advance(700_000);
        assert.deepEqual(space.patches.lockedRoots(), [space.work]);
        assert.equal(space.patches.referencedCopyIds().has(manifest.copyId), true);
    } finally { space.close(); space.remove(); }
});

test('a failed approval does not retire the other proposals for its root', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        // The audit refuses the approval line, so the transition that persists it fails. Competitors must not have been
        // retired before the approval was durable.
        const failing = {
            path: space.audit.path,
            append: (record: { type?: string }) => { if (record.type === 'patch-approve') throw new Error('audit unavailable'); space.audit.append(record as never); },
            close: () => undefined,
        } as unknown as import('./capability-audit.ts').CapabilityAudit;
        const manager = new CapabilityPatchManager({
            directory: space.state, policy: space.policy, workspace: space.workspace, clock: space.clock,
            lockTimeoutMs: 200, lockRetryMs: 1, audit: failing,
        });
        try {
            space.write('b.txt', 'b0');
            // Two proposals on the same root, each with its own change in its own copy.
            const first = await space.make(['a.txt', 'b.txt']);
            space.copy('a.txt', 'a1');
            const second = await manager.prepare(first, 'task-' + 'a'.repeat(16));
            const other = await space.make(['a.txt', 'b.txt']);
            space.copy('b.txt', 'b1');
            const third = await manager.prepare(other, 'task-' + 'a'.repeat(16));
            await assert.rejects(manager.approve(third), (error: CapabilityDenied) => error.code === 'audit-unavailable');
            // Both are still proposals: the failed approval retired nobody.
            assert.equal(space.patches.read(second.patchSetId).state, 'proposed');
            assert.equal(space.patches.read(third.patchSetId).state, 'proposed');
        } finally { manager.close(); }
    } finally { space.close(); space.remove(); }
});

test('recovery leaves an undecidable slot staged and the journal applying', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        const { PrivateDirectory, writeJsonFile: write } = await import('./capability-state.ts');
        const directory = new PrivateDirectory(space.state);
        try {
            write(directory, `${prepared.patchSetId}.json`, { ...prepared, state: 'applying' });
            write(directory, `${prepared.patchSetId}.journal.json`, {
                version: 1, patchSetId: prepared.patchSetId, digest: prepared.digest, root: prepared.root, taskId: prepared.taskId,
                phase: 'applying', auditPending: false, startedAt: 1, entries: [{ index: 0, path: 'a.txt', kind: 'modify', state: 'staged' }],
            });
        } finally { directory.close(); }
        // The approved root is replaced by another directory at the same path: recovery cannot judge whether the entry
        // landed, so it must not rewrite the slot as pending.
        const approvedRoot = join(space.root, 'approved-root');
        renameSync(space.work, approvedRoot);
        mkdirSync(space.work, { mode: 0o700 });
        const results = await space.patches.recover();
        assert.equal(results.length, 1);
        assert.equal(results[0]!.state, 'applying');
        const journal = JSON.parse(readFileSync(join(space.state, `${prepared.patchSetId}.journal.json`), 'utf8'));
        assert.equal(journal.phase, 'applying');
        assert.equal(journal.entries[0].state, 'staged');
        // The set stays applying, so the root it was approved for stays held.
        assert.equal(space.patches.read(prepared.patchSetId).state, 'applying');
    } finally { space.close(); space.remove(); }
});

test('a terminal set and its blobs are collected after the retention, never before', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'a1');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        await space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        // The set is terminal but still inside its retention: keeping it is what lets a human read what it did.
        space.advance(6 * 24 * 60 * 60 * 1000);
        const held = await space.patches.collectGarbage();
        assert.deepEqual(held.sets, []);
        assert.equal(existsSync(join(space.state, `${approved.patchSetId}.json`)), true);
        space.advance(2 * 24 * 60 * 60 * 1000);
        const collected = await space.patches.collectGarbage();
        assert.deepEqual(collected.sets, [approved.patchSetId]);
        assert.equal(collected.blobs > 0, true);
        assert.equal(existsSync(join(space.state, `${approved.patchSetId}.json`)), false);
        assert.deepEqual(readdirSync(space.state).filter(name => name.startsWith(approved.patchSetId)), []);
    } finally { space.close(); space.remove(); }
});

test('a failure to record where an apply stopped does not replace the error that stopped it', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const prepared = await space.patches.approve(await space.patches.prepare(manifest, 'task-' + 'a'.repeat(16)));
        // After the lock is taken, the original changes (so the apply must stop with patch-stale) and the state directory
        // becomes unwritable (so the transition that records where it stopped fails too).
        const sabotage = () => {
            space.write('a.txt', 'external edit');
            chmodSync(space.state, 0o500);
        };
        try {
            await assert.rejects(space.patches.apply({ patchSetId: prepared.patchSetId, digest: prepared.digest }, { assertRunnable: sabotage }),
                (error: CapabilityDenied) => error.code === 'patch-stale');
        } finally { chmodSync(space.state, 0o700); }
    } finally { space.close(); space.remove(); }
});

test('an apply takes the locks of every ancestor of its root, whatever this process\'s write ceiling is', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        // A manager whose write ceiling is exactly the root still meets another process, whose ceiling is a parent, on
        // the parent's lock.
        const held: string[][] = [];
        const narrow = managerWith(space, {
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state], copyWriteRoot: space.copies },
            journalHook: () => { held.push(readdirSync(space.state).filter(name => /^apply-[0-9a-f]{16}\.lock$/.test(name))); },
        });
        try {
            const approved = await narrow.approve(await narrow.prepare(manifest, task));
            await narrow.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        } finally { narrow.close(); }
        assert.equal(held.length > 0, true);
        for (const ancestor of [space.work, dirname(space.work), dirname(dirname(space.work))])
            assert.equal(held[0]!.includes(patchLockName(ancestor)), true, ancestor);
    } finally { space.close(); space.remove(); }
});

test('a set left applying without a journal is reconciled only under its root lock', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, task));
        const applying = { ...approved, state: 'applying' as const };
        writeFileSync(join(space.state, `${approved.patchSetId}.json`), JSON.stringify({ ...applying, digest: patchDigest(applying) }));
        // A live holder is between marking the set applying and writing its journal: recovery must wait, not decide.
        const lock = join(space.state, patchLockName(space.work));
        writeFileSync(lock, JSON.stringify({ ...ownIdentity(), root: space.work, token: 'held' }));
        await space.patches.recover();
        assert.equal(space.patches.read(approved.patchSetId).state, 'applying');
        rmSync(lock);
        await space.patches.recover();
        assert.equal(space.patches.read(approved.patchSetId).state, 'stopped');
    } finally { space.close(); space.remove(); }
});

test('a refusal that ends an apply leads to the same state whether or not the process crashed before recording it', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, task));
        // The journal was finalised (nothing landed, the entry was refused by the policy), and the process died before the
        // set left 'applying'. Without the crash the set would have been retired; recovery must reach the same answer.
        const applying = { ...approved, state: 'applying' as const };
        const set = { ...applying, digest: patchDigest(applying) };
        writeFileSync(join(space.state, `${approved.patchSetId}.json`), JSON.stringify(set));
        writeFileSync(join(space.state, `${approved.patchSetId}.journal.json`), JSON.stringify({
            version: 1, patchSetId: set.patchSetId, digest: set.digest, root: set.root, taskId: set.taskId, phase: 'aborted', auditPending: false,
            entries: [{ index: 0, path: 'a.txt', kind: 'modify', state: 'failed', error: 'policy-ceiling' }],
        }));
        await space.patches.recover();
        assert.equal(space.patches.read(approved.patchSetId).state, 'retired');
    } finally { space.close(); space.remove(); }
});

test('a change set that would write into a denied path is refused when it is prepared, not only when it is applied', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        mkdirSync(join(space.work, 'secret'));
        const manifest = await space.make(['a.txt']);
        space.copy('secret/key', 'planted');
        const denying = managerWith(space, {
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'secret')], protectedPaths: [space.state], copyWriteRoot: space.copies },
        });
        try {
            await assert.rejects(denying.prepare(manifest, task), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        } finally { denying.close(); }
    } finally { space.close(); space.remove(); }
});

test('a rejection that arrives during an apply waits for it instead of being overwritten by it', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, task));
        let release!: () => void;
        const paused = new Promise<void>(resolve => { release = resolve; });
        let reached!: () => void;
        const inside = new Promise<void>(resolve => { reached = resolve; });
        // The apply has read the approved set and is about to start writing.
        const applying = space.patches.apply({ patchSetId: approved.patchSetId, digest: approved.digest }, { assertRunnable: async () => { reached(); await paused; } });
        await inside;
        const rejecting = space.patches.reject(approved.patchSetId);
        release();
        assert.equal((await applying).state, 'applied');
        await assert.rejects(rejecting, (error: CapabilityDenied) => error.code === 'patch-rejected' && /already terminal/.test(error.message));
        assert.equal(space.patches.read(approved.patchSetId).state, 'applied');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'after');
    } finally { space.close(); space.remove(); }
});

test('a state change is written only over the state it was decided from', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        space.copy('a.txt', 'after');
        const approved = await space.patches.approve(await space.patches.prepare(manifest, task));
        // Somebody else retired the set after this caller read it.
        await space.patches.reject(approved.patchSetId);
        const transition = (space.patches as unknown as { transition: (set: unknown, state: string) => unknown }).transition.bind(space.patches);
        assert.throws(() => transition(approved, 'applying'), (error: CapabilityDenied) => error.code === 'patch-rejected' && /changed since it was read/.test(error.message));
        assert.equal(space.patches.read(approved.patchSetId).state, 'retired');
    } finally { space.close(); space.remove(); }
});
