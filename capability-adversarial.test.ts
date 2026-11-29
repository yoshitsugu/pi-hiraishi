import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityDenied, normalizeCapability } from './capability.ts';
import { CapabilityAudit } from './capability-audit.ts';
import { assertCapabilityWithinPolicy, normalizeCapabilityPolicy } from './capability-profile.ts';
import { CapabilityRuntime } from './capability-runtime.ts';
import { CapabilityWorkspace, copyDigest } from './capability-workspace.ts';
import { CapabilityPatchManager, validateJournal } from './capability-patch.ts';
import { identityName, ownIdentity } from './capability-proc.ts';

const taskId = 'task-' + 'a'.repeat(16);

function setup(overrides: { policy?: Record<string, unknown> } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-adv-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    const audit = new CapabilityAudit(join(state, 'audit.jsonl'));
    let now = 1_000_000;
    const policy = normalizeCapabilityPolicy({
        networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies,
        ...(overrides.policy ?? {}),
    } as never);
    const managers: CapabilityPatchManager[] = [];
    const workspace = new CapabilityWorkspace({
        directory: state, policy, audit, clock: () => now,
        references: () => new Set(managers.flatMap(item => [...item.referencedCopyIds()])),
    });
    const patches = (options: Record<string, unknown> = {}) => {
        const manager = new CapabilityPatchManager({
            directory: state, policy, audit, workspace, clock: () => now, lockTimeoutMs: 200, lockRetryMs: 1, ...options,
        });
        managers.push(manager);
        return manager;
    };
    return {
        root, work, copies, state, audit, policy, workspace, patches,
        advance: (ms: number) => { now += ms; },
        clock: () => now,
        write: (path: string, content: string, mode = 0o644) => {
            const target = join(work, path);
            mkdirSync(join(target, '..'), { recursive: true });
            writeFileSync(target, content);
            chmodSync(target, mode);
        },
        make: async (paths: string[], ttlSeconds = 600) => workspace.create({ sourceRoot: work, paths, ttlSeconds, taskId }),
        async approve(manager: CapabilityPatchManager, manifest: Awaited<ReturnType<typeof workspace.create>>) {
            return manager.approve(await manager.prepare(manifest, taskId));
        },
        auditLines: () => readFileSync(join(state, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
        close: () => { for (const manager of managers) manager.close(); workspace.close(); audit.close(); },
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('symlink replacement of a parent before copy creation is refused', async () => {
    const space = setup();
    try {
        space.write('src/a.txt', 'alpha');
        const outside = join(space.root, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'a.txt'), 'stolen');
        renameSync(join(space.work, 'src'), join(space.root, 'src-moved'));
        symlinkSync(outside, join(space.work, 'src'));
        await assert.rejects(space.make(['src/a.txt']), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        assert.equal(readFileSync(join(space.root, 'src-moved', 'a.txt'), 'utf8'), 'alpha');
    } finally { space.close(); space.remove(); }
});

test('a file replaced by a symlink between create and prepare is refused', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        unlinkSync(join(manifest.copyRoot, 'a.txt'));
        symlinkSync(join(space.work, 'a.txt'), join(manifest.copyRoot, 'a.txt'));
        const manager = space.patches();
        await assert.rejects(manager.prepare(manifest, taskId), (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('applyEntry rejects a symlinked parent directly (the apply layer, not verifySource)', async () => {
    const space = setup();
    try {
        space.write('dir/a.txt', 'before');
        const manifest = await space.make(['dir/a.txt']);
        writeFileSync(join(manifest.copyRoot, 'dir/a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        const elsewhere = join(space.root, 'elsewhere');
        mkdirSync(elsewhere);
        writeFileSync(join(elsewhere, 'a.txt'), 'before');
        renameSync(join(space.work, 'dir'), join(space.root, 'dir-moved'));
        symlinkSync(elsewhere, join(space.work, 'dir'));
        const rootFd = openSync(space.work, 'r');
        try {
            assert.throws(() => (manager as unknown as { applyEntry: (...args: unknown[]) => void }).applyEntry(approved, approved.entries[0]!,
                rootFd, fstatSync(rootFd).dev, { lockedRoots: () => [] }), (error: CapabilityDenied) => error.code === 'patch-stale');
        } finally { closeSync(rootFd); }
        assert.equal(readFileSync(join(elsewhere, 'a.txt'), 'utf8'), 'before');
    } finally { space.close(); space.remove(); }
});

test('the integrated parent swap is refused by verifySource before any write', async () => {
    const space = setup();
    try {
        space.write('dir/a.txt', 'before');
        const manifest = await space.make(['dir/a.txt']);
        writeFileSync(join(manifest.copyRoot, 'dir/a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        renameSync(join(space.work, 'dir'), join(space.root, 'dir-moved'));
        symlinkSync(space.root, join(space.work, 'dir'));
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'patch-stale');
        assert.equal(readFileSync(join(space.root, 'dir-moved', 'a.txt'), 'utf8'), 'before');
    } finally { space.close(); space.remove(); }
});

test('readTarget rejects a final-component symlink, and apply reports patch-stale', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        const decoy = join(space.root, 'decoy.txt');
        writeFileSync(decoy, 'before');
        unlinkSync(join(space.work, 'a.txt'));
        symlinkSync(decoy, join(space.work, 'a.txt'));
        const rootFd = openSync(space.work, 'r');
        try {
            // The target is no longer the approved regular file, so it is reported like any other changed original.
            assert.throws(() => (manager as unknown as { readTarget: (...args: unknown[]) => Buffer }).readTarget(rootFd, 'a.txt', approved.entries[0]!),
                (error: CapabilityDenied) => error.code === 'patch-stale');
        } finally { closeSync(rootFd); }
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'patch-stale');
        assert.equal(readFileSync(decoy, 'utf8'), 'before');
    } finally { space.close(); space.remove(); }
});

test('hard links are refused at copy time', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        linkSync(join(space.work, 'a.txt'), join(space.work, 'linked.txt'));
        await assert.rejects(space.make(['a.txt']), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('a hard link to a denied file is still refused by the nlink check', async () => {
    const space = setup();
    try {
        const secret = join(space.work, 'secret.txt');
        writeFileSync(secret, 's');
        linkSync(secret, join(space.work, 'alias.txt'));
        const guarded = new CapabilityWorkspace({
            directory: space.state,
            policy: normalizeCapabilityPolicy({
                networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [secret],
                protectedPaths: [space.state], copyWriteRoot: space.copies,
            }),
            audit: space.audit,
            references: () => new Set(),
        });
        try {
            await assert.rejects(guarded.create({ sourceRoot: space.work, paths: ['alias.txt'], ttlSeconds: 60, taskId }),
                (error: CapabilityDenied) => error.code === 'copy-unavailable');
        } finally { guarded.close(); }
    } finally { space.close(); space.remove(); }
});

test('a tampered sourceDev with a recomputed digest is rejected as stale', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const manifest = await space.make(['a.txt']);
        const tampered = { ...manifest, sourceDev: manifest.sourceDev + 1, digest: '' };
        tampered.digest = copyDigest(tampered as never);
        assert.throws(() => space.workspace.verifySource(tampered as never), (error: CapabilityDenied) => error.code === 'patch-stale');
    } finally { space.close(); space.remove(); }
});

test('a real spawn through the executor does not inherit an extra descriptor', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-fd-'));
    const work = join(root, 'work');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    const marker = join(root, 'extra-fd-target');
    writeFileSync(marker, 'x');
    const extra = openSync(marker, 'r');
    const runtime = new CapabilityRuntime({
        directory: state, systemReads: [process.execPath], lockTimeoutMs: 1000, killGraceMs: 0, procStartTicks: () => 42,
        policy: { networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state] },
        // The link targets are printed, not just the numbers: a name-only listing cannot prove which files are
        // reachable through the inherited descriptors.
        sandbox: async () => ({ argv: ['/bin/sh', '-c', 'echo FD_BEGIN; for fd in /proc/self/fd/*; do printf "%s -> %s\\n" "$fd" "$(readlink "$fd")"; done; echo FD_END; exit 0'], env: {} as NodeJS.ProcessEnv }),
    });
    try {
        await runtime.recover();
        const task = await runtime.startTask({ uses: 1, runtimeSeconds: 100 });
        const outcome = await runtime.run(task.id, { runtime: { cwd: work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } },
            { argv: ['/bin/sh', '-c', 'true'] });
        assert.equal(outcome.exitCode, 0);
        assert.equal(outcome.state, 'consumed');
        // A failed listing must fail the test, not silently pass: the sentinels prove the command ran to completion.
        assert.equal(outcome.output.includes('FD_BEGIN'), true, outcome.output);
        assert.equal(outcome.output.includes('FD_END'), true, outcome.output);
        assert.equal(outcome.output.includes(marker), false, `child saw the inherited descriptor: ${outcome.output}`);
    } finally { closeSync(extra); runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a /proc/self/fd grant resolves to the real path and is still denied', async () => {
    const space = setup();
    try {
        const secret = join(space.work, 'secret.txt');
        writeFileSync(secret, 's');
        const policy = normalizeCapabilityPolicy({
            networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [secret], protectedPaths: [space.state],
        });
        const fd = openSync(secret, 'r');
        try {
            const capability = normalizeCapability({ fs: { read: [`/proc/self/fd/${fd}`] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
            assert.equal(capability.fs.read[0], secret);
            assert.throws(() => assertCapabilityWithinPolicy(capability, policy), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        } finally { closeSync(fd); }
    } finally { space.close(); space.remove(); }
});

test('a world-writable parent for copyWriteRoot is refused and the real /tmp is untouched', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const parent = join(space.root, 'loose');
        mkdirSync(parent, { mode: 0o777 });
        chmodSync(parent, 0o777);
        const copies = join(parent, 'copies');
        mkdirSync(copies, { mode: 0o700 });
        const policy = normalizeCapabilityPolicy({
            networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state], copyWriteRoot: copies,
        });
        assert.throws(() => new CapabilityWorkspace({ directory: space.state, policy, audit: space.audit, clock: space.clock, references: () => new Set() }),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
        chmodSync(parent, 0o700);
    } finally { space.close(); space.remove(); }
});

test('a linked-worktree .git file is never copied or patched', async () => {
    const space = setup();
    try {
        writeFileSync(join(space.work, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
        space.write('a.txt', 'alpha');
        await assert.rejects(space.make(['.git']), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        const report = await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
        assert.deepEqual(manager.read(approved.patchSetId).entries.map(entry => entry.path), ['a.txt']);
        assert.equal(existsSync(join(manifest.copyRoot, '.git')), false);
        assert.equal(readFileSync(join(space.work, '.git'), 'utf8'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    } finally { space.close(); space.remove(); }
});

test('a fifo is refused inside an isolated child process with a hard timeout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-fifo-'));
    try {
        const work = join(root, 'work');
        const copies = join(root, 'copies');
        const state = join(root, 'state');
        mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
        execFileSync('mkfifo', [join(work, 'pipe')]);
        const moduleUrl = new URL('./capability-workspace.ts', import.meta.url).href;
        const script = `
            const { CapabilityWorkspace } = await import(${JSON.stringify(moduleUrl)});
            const { CapabilityAudit } = await import(${JSON.stringify(new URL('./capability-audit.ts', import.meta.url).href)});
            const audit = new CapabilityAudit(${JSON.stringify(join(state, 'audit.jsonl'))});
            const policy = { networkMode: 'off', readOnly: [${JSON.stringify(work)}], readWrite: [${JSON.stringify(work)}],
                denyRead: [], protectedPaths: [${JSON.stringify(state)}], copyWriteRoot: ${JSON.stringify(copies)} };
            const workspace = new CapabilityWorkspace({ directory: ${JSON.stringify(state)}, policy, audit, references: () => new Set() });
            try {
                await workspace.create({ sourceRoot: ${JSON.stringify(work)}, paths: ['pipe'], ttlSeconds: 60, taskId: ${JSON.stringify(taskId)} });
                process.exit(3);
            } catch (error) {
                process.exit(error.code === 'copy-unavailable' ? 0 : 4);
            }
        `;
        const code = await new Promise<number>((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
            const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fifo child timed out')); }, 5000);
            const errors: Buffer[] = [];
            child.stderr!.on('data', chunk => errors.push(chunk as Buffer));
            child.once('error', error => { clearTimeout(timer); reject(error); });
            child.once('close', exit => { clearTimeout(timer); if (exit !== 0) reject(new Error(`fifo child exited ${exit}: ${Buffer.concat(errors).toString('utf8')}`)); else resolve(exit); });
        });
        assert.equal(code, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a device file is refused', async () => {
    const space = setup();
    try {
        const devWorkspace = new CapabilityWorkspace({
            references: () => new Set(),
            directory: space.state,
            policy: normalizeCapabilityPolicy({
                networkMode: 'off', readOnly: ['/dev'], readWrite: ['/dev'], denyRead: [], protectedPaths: [space.state], copyWriteRoot: space.copies,
            }),
            audit: space.audit,
        });
        try {
            await assert.rejects(devWorkspace.create({ sourceRoot: '/dev', paths: ['null'], ttlSeconds: 60, taskId }),
                (error: CapabilityDenied) => error.code === 'copy-unavailable');
        } finally { devWorkspace.close(); }
    } finally { space.close(); space.remove(); }
});

test('a pre-created temporary file aborts the apply and stays untouched', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        const squatter = join(space.work, `.a.txt.hiraishi-${approved.patchSetId}-0.tmp`);
        writeFileSync(squatter, 'squatter');
        const report = await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        // The pre-existing name makes the entry fail before anything is written: the set stops with nothing landed, and
        // the reason is that the target directory changed since the approval, not that the journal is unusable.
        assert.equal(report.state, 'stopped');
        assert.equal(report.failed[0]!.code, 'patch-stale');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
        assert.equal(readFileSync(squatter, 'utf8'), 'squatter');
    } finally { space.close(); space.remove(); }
});

test('a truncated or tampered journal stops recovery and is never applied', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        writeFileSync(join(space.state, `${approved.patchSetId}.journal.json`), '{"version":1,"patchSetId":"');
        await assert.rejects(manager.recover(), (error: CapabilityDenied) => error.code === 'journal-unavailable');
        writeFileSync(join(space.state, `${approved.patchSetId}.journal.json`), JSON.stringify({
            version: 1, patchSetId: approved.patchSetId, digest: 'sha256:' + '0'.repeat(64), root: approved.root, taskId,
            phase: 'applying', auditPending: true, entries: [{ index: 0, path: 'a.txt', kind: 'modify', state: 'pending' }],
        }));
        await assert.rejects(manager.recover(), (error: CapabilityDenied) => error.code === 'journal-unavailable');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
    } finally { space.close(); space.remove(); }
});

test('post-rename fsync failure leaves the entry staged and recovery reconciles it', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches({ fsyncDirectory: () => { throw new Error('injected fsync failure'); } });
        const approved = await space.approve(manager, manifest);
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'journal-unavailable');
        assert.equal(manager.read(approved.patchSetId).state, 'applying');
        const journal = JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8'));
        assert.equal(journal.phase, 'applying');
        assert.equal(journal.entries[0].state, 'staged');
        const recovered = await manager.recover();
        assert.equal(recovered[0]!.state, 'applied');
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
        assert.equal(manager.read(approved.patchSetId).state, 'applied');
    } finally { space.close(); space.remove(); }
});

test('a delete-only fsync failure leaves the entry staged and recovery finishes it', async () => {
    const space = setup();
    try {
        space.write('gone.txt', 'x');
        const manifest = await space.make(['gone.txt']);
        unlinkSync(join(manifest.copyRoot, 'gone.txt'));
        const manager = space.patches({ fsyncDirectory: () => { throw new Error('injected fsync failure'); } });
        const approved = await space.approve(manager, manifest);
        assert.equal(approved.entries[0]!.kind, 'delete');
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'journal-unavailable');
        assert.equal(manager.read(approved.patchSetId).state, 'applying');
        const journal = JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8'));
        assert.equal(journal.phase, 'applying');
        assert.equal(journal.entries[0].state, 'staged');
        assert.equal(existsSync(join(space.work, 'gone.txt')), false);
        const recovered = await manager.recover();
        assert.equal(recovered[0]!.state, 'applied');
        assert.equal(manager.read(approved.patchSetId).state, 'applied');
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'patch-rejected');
    } finally { space.close(); space.remove(); }
});

test('concurrent applies of one patch set are rejected with patch-locked', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        const approval = { patchSetId: approved.patchSetId, digest: approved.digest };
        const results = await Promise.allSettled([manager.apply(approval), manager.apply(approval)]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
        assert.equal((rejected.reason as CapabilityDenied).code, 'patch-locked');
    } finally { space.close(); space.remove(); }
});

test('a final audit failure is reported and recovery resends exactly one line', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        let applies = 0;
        let failNext = 0;
        const real = space.audit;
        const flaky = {
            path: real.path,
            append(record: { type: string }) {
                if (record.type === 'patch-apply') {
                    applies += 1;
                    if (applies === 2 && failNext === 0) { failNext = 1; throw new Error('audit unavailable'); }
                }
                real.append(record as never);
            },
            close() { /* shared */ },
        } as unknown as CapabilityAudit;
        const manager = space.patches({ audit: flaky });
        const approved = await space.approve(manager, manifest);
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'audit-unavailable');
        const journal = JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8'));
        assert.equal(journal.auditPending, true);
        const before = space.auditLines().filter(line => line.type === 'patch-recover').length;
        failNext = 1;
        await manager.recover();
        const after = space.auditLines().filter(line => line.type === 'patch-recover').length;
        assert.equal(after - before, 1);
        assert.equal(JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8')).auditPending, false);
    } finally { space.close(); space.remove(); }
});

test('a zero-entry apply records that nothing landed and retires the set', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'a1');
        // The preparation and approval are judged by the session policy; the narrowed policy below is the one that
        // refuses the write at apply time.
        const approved = await space.approve(space.patches(), manifest);
        const denied = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [space.work], protectedPaths: [space.state] },
        });
        try {
            const report = await denied.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
            // Nothing landed, and re-planning cannot fix a policy refusal: the set is retired with an 'aborted' journal.
            assert.equal(report.state, 'retired');
            assert.deepEqual(report.applied, []);
            assert.deepEqual(report.failed.map(entry => entry.code), ['policy-ceiling']);
            assert.equal(JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8')).phase, 'aborted');
        } finally { denied.close(); }
    } finally { space.close(); space.remove(); }
});

test('replan hands the remaining entries back as a proposal and requires a new approval', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a0');
        space.write('b.txt', 'b0');
        const manifest = await space.make(['a.txt', 'b.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'a1');
        writeFileSync(join(manifest.copyRoot, 'b.txt'), 'b1');
        const denied = new CapabilityPatchManager({
            directory: space.state, workspace: space.workspace, audit: space.audit, clock: space.clock,
            policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [join(space.work, 'b.txt')], protectedPaths: [space.state] },
        });
        const manager = space.patches();
        try {
            // Preparation and approval use the session policy; only the apply runs under the narrowed one.
            const approved = await space.approve(manager, manifest);
            const report = await denied.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
            assert.equal(report.state, 'partial');
            assert.deepEqual(report.applied, [0]);
            const remainder = await manager.replan(approved.patchSetId);
            assert.deepEqual(remainder.entries.map(entry => entry.path), ['b.txt']);
            assert.notEqual(remainder.patchSetId, approved.patchSetId);
            assert.notEqual(remainder.digest, approved.digest);
            assert.equal(manager.read(approved.patchSetId).state, 'superseded');
            await assert.rejects(manager.apply({ patchSetId: remainder.patchSetId, digest: remainder.digest }),
                (error: CapabilityDenied) => error.code === 'patch-rejected');
            const reapproved = await manager.approve(remainder);
            const second = await manager.apply({ patchSetId: reapproved.patchSetId, digest: reapproved.digest });
            assert.equal(second.state, 'applied');
            assert.equal(readFileSync(join(space.work, 'b.txt'), 'utf8'), 'b1');
        } finally { denied.close(); }
    } finally { space.close(); space.remove(); }
});

test('an add target that appears before apply is not overwritten', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'added.txt'), 'from copy');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        writeFileSync(join(space.work, 'added.txt'), 'squatter');
        const report = await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'stopped');
        assert.equal(report.failed[0]!.code, 'patch-stale');
        assert.equal(readFileSync(join(space.work, 'added.txt'), 'utf8'), 'squatter');
    } finally { space.close(); space.remove(); }
});

test('an expired approval is refused', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt'], 5);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        space.advance(6000);
        await assert.rejects(manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest }),
            (error: CapabilityDenied) => error.code === 'copy-expired');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'before');
    } finally { space.close(); space.remove(); }
});

test('a tampered copy after approval does not change what is applied', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const manager = space.patches();
        const approved = await space.approve(manager, manifest);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'tampered');
        rmSync(join(manifest.copyRoot, 'other.txt'), { force: true });
        const report = await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
        assert.equal(readFileSync(join(space.work, 'a.txt'), 'utf8'), 'after');
    } finally { space.close(); space.remove(); }
});

test('the journal hook only observes validated journal documents', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        const seen: { name: string; value: unknown }[] = [];
        const manager = space.patches({ journalHook: (name: string, value: unknown) => { seen.push({ name, value }); } });
        const approved = await space.approve(manager, manifest);
        await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(seen.length > 0, true);
        for (const entry of seen) {
            assert.equal(entry.name, `${approved.patchSetId}.journal.json`);
            const validated = validateJournal(entry.value, approved);
            assert.equal(validated.patchSetId, approved.patchSetId);
            assert.equal(validated.digest, approved.digest);
        }
        assert.ok(seen.some(entry => (entry.value as { phase?: string }).phase === 'applying'));
        assert.ok(seen.some(entry => (entry.value as { phase?: string }).phase === 'applied'));
        assert.equal(statSync(join(space.state, `${approved.patchSetId}.journal.json`)).isFile(), true);
    } finally { space.close(); space.remove(); }
});

test('the persist layer rejects an invalid journal before writing or calling the hook', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        let hookCalls = 0;
        const manager = space.patches({ journalHook: () => { hookCalls += 1; } });
        const approved = await space.approve(manager, manifest);
        hookCalls = 0;
        const invalid = {
            version: 1, patchSetId: approved.patchSetId, digest: 'sha256:' + '0'.repeat(64), root: approved.root, taskId,
            phase: 'applying', auditPending: false,
            entries: [{ index: 0, path: 'a.txt', kind: 'modify', state: 'pending' }],
        };
        assert.throws(() => (manager as unknown as { persistJournal: (...args: unknown[]) => void }).persistJournal(invalid as never, approved),
            (error: CapabilityDenied) => error.code === 'journal-unavailable');
        assert.equal(hookCalls, 0);
        assert.equal(existsSync(join(space.state, `${approved.patchSetId}.journal.json`)), false);
    } finally { space.close(); space.remove(); }
});

test('the journal hook receives a frozen copy and cannot change what is stored', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'before');
        const manifest = await space.make(['a.txt']);
        writeFileSync(join(manifest.copyRoot, 'a.txt'), 'after');
        let attempted = 0;
        const manager = space.patches({
            journalHook: (_name: string, value: unknown) => {
                attempted += 1;
                try { (value as { phase?: string }).phase = 'aborted'; } catch { /* frozen */ }
                try { (value as { pending?: boolean }).pending = true; } catch { /* frozen */ }
            },
        });
        const approved = await space.approve(manager, manifest);
        const report = await manager.apply({ patchSetId: approved.patchSetId, digest: approved.digest });
        assert.equal(report.state, 'applied');
        assert.equal(attempted > 0, true);
        const stored = JSON.parse(readFileSync(join(space.state, `${approved.patchSetId}.journal.json`), 'utf8'));
        assert.equal(stored.phase, 'applied');
        assert.equal(stored.pending, undefined);
        assert.equal(stored.entries.length, 1);
    } finally { space.close(); space.remove(); }
});

function runtimeSpace() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-rtadv-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    for (const path of [work, copies, state]) mkdirSync(path, { mode: 0o700 });
    const options = {
        directory: state, systemReads: [process.execPath], lockTimeoutMs: 1000, killGraceMs: 0,
        policy: { networkMode: 'off' as const, readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies },
        sandbox: async () => ({ argv: ['/bin/echo'], env: {} as NodeJS.ProcessEnv }),
        spawn: () => { throw new Error('no process is expected in this test'); },
    };
    return {
        root, work, copies, state,
        make: (instance?: string) => new CapabilityRuntime({ ...options, ...(instance ? { instance } : {}) }),
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('recovery aborts a patch set whose task the previous process left open', async () => {
    const space = runtimeSpace();
    // The previous process is gone: the same pid now has another start time.
    const own = ownIdentity();
    const first = space.make(`${identityName({ ...own, startTicks: own.startTicks! + 1 })}-0badf00d`);
    let setId = '';
    try {
        await first.recover();
        const task = await first.startTask({ uses: 5, runtimeSeconds: 100 });
        writeFileSync(join(space.work, 'a.txt'), 'before');
        const copy = await first.createCopy({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 600, taskId: task.id });
        writeFileSync(join(copy.copyRoot, 'a.txt'), 'after');
        const prepared = await first.preparePatch(copy, task.id);
        await first.approvePatch(prepared.patchSetId);
        setId = prepared.patchSetId;
    } finally { first.close(); }
    const second = space.make();
    try {
        // The process died without endTask: the ledger closes the task, and the patch set must not keep holding the root
        // with a task that can never apply it again.
        await second.recover();
        assert.equal(second.readPatch(setId).state, 'retired');
        const task = await second.startTask({ uses: 1, runtimeSeconds: 100 });
        const granted = await second.reserve(task.id, { fs: { write: [space.work] }, runtime: { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        assert.equal(granted.taskId, task.id);
    } finally { second.close(); space.remove(); }
});

test('recovery can be retried when a later startup step fails', async () => {
    const space = runtimeSpace();
    const runtime = space.make();
    const patches = (runtime as unknown as { patches: { recover: (...args: unknown[]) => Promise<unknown> } }).patches;
    const original = patches.recover.bind(patches);
    let fail = true;
    patches.recover = async (...args: unknown[]) => {
        if (fail) { fail = false; throw new Error('patch reconciliation failed'); }
        return original(...args);
    };
    try {
        await assert.rejects(runtime.recover(), /patch reconciliation failed/);
        // The ledger already finished its own recovery. A second call must continue the remaining steps, not refuse.
        await runtime.recover();
        const task = await runtime.startTask({ uses: 1, runtimeSeconds: 10 });
        assert.equal(task.remainingUses, 1);
    } finally { runtime.close(); space.remove(); }
});
