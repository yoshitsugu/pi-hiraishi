import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CapabilityDenied } from './capability.ts';
import { CapabilityAudit } from './capability-audit.ts';
import { normalizeCapabilityPolicy } from './capability-profile.ts';
import { CapabilityWorkspace, compareBytes, copyDigest, openFileAt, openVerifiedRoot, sha256, validateManifest, validateSegment, validateRelativePath } from './capability-workspace.ts';
import { identityName, ownIdentity, processStartTicks } from './capability-proc.ts';

function setup() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-copy-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    mkdirSync(work, { mode: 0o700 }); mkdirSync(copies, { mode: 0o700 }); mkdirSync(state, { mode: 0o700 });
    const audit = new CapabilityAudit(join(state, 'audit.jsonl'));
    let now = 1_000_000;
    const policy = normalizeCapabilityPolicy({
        networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies,
    });
    const workspace = new CapabilityWorkspace({ directory: state, policy, audit, clock: () => now, references: () => new Set() });
    return {
        root, work, copies, state, audit, policy, workspace,
        advance: (ms: number) => { now += ms; },
        write: (path: string, content: string, mode = 0o644) => {
            const target = join(work, path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, content);
            chmodSync(target, mode);
        },
        close: () => { workspace.close(); audit.close(); },
        remove: () => rmSync(root, { recursive: true, force: true }),
    };
}

const request = (space: ReturnType<typeof setup>, paths: string[], overrides: Record<string, unknown> = {}) => ({
    sourceRoot: space.work, paths, ttlSeconds: 60, taskId: 'task-' + 'a'.repeat(16), ...overrides,
});

test('copies only the listed files and keeps the original untouched', async () => {
    const space = setup();
    try {
        space.write('src/a.txt', 'alpha');
        space.write('src/b.txt', 'beta', 0o755);
        space.write('.env', 'SECRET=1');
        space.write('src/.hidden', 'hidden');
        space.write('.git/config', 'gitdir');
        const manifest = await space.workspace.create(request(space, ['src/a.txt', 'src/b.txt']));
        assert.deepEqual(manifest.entries.map(entry => entry.path), ['src/a.txt', 'src/b.txt']);
        assert.equal(manifest.entries[1]!.mode, 0o755);
        assert.equal(manifest.entries[0]!.hash.startsWith('sha256:'), true);
        assert.equal(readFileSync(join(manifest.copyRoot, 'src/a.txt'), 'utf8'), 'alpha');
        assert.throws(() => readFileSync(join(manifest.copyRoot, '.env'), 'utf8'), /ENOENT/);
        assert.throws(() => readFileSync(join(manifest.copyRoot, '.git/config'), 'utf8'), /ENOENT/);
        writeFileSync(join(manifest.copyRoot, 'src/a.txt'), 'changed in copy');
        assert.equal(readFileSync(join(space.work, 'src/a.txt'), 'utf8'), 'alpha');
        assert.equal(statSync(join(manifest.copyRoot, 'src/b.txt')).nlink, 1);
        space.workspace.verifySource(manifest);
        assert.equal(space.workspace.readManifest(manifest.copyId).digest, manifest.digest);
    } finally { space.close(); space.remove(); }
});

test('refuses paths that leave the root, .git, symlinks, hard links and special files', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        space.write('.git/HEAD', 'ref');
        writeFileSync(join(space.work, 'plain'), 'x');
        symlinkSync(join(space.work, 'a.txt'), join(space.work, 'link'));
        linkSync(join(space.work, 'a.txt'), join(space.work, 'hard'));
        const cases = ['../outside', '/etc/passwd', '.git/HEAD', '.git', 'link', 'hard', 'missing'];
        for (const path of cases) {
            await assert.rejects(space.workspace.create(request(space, [path])),
                (error: CapabilityDenied) => error.code === 'copy-unavailable' || error.code === 'copy-limit', `${path} must be refused`);
        }
        await assert.rejects(space.workspace.create(request(space, ['a\u0000b'])), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        await assert.rejects(space.workspace.create(request(space, ['plain'], { ttlSeconds: 0 })), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        chmodSync(join(space.work, 'a.txt'), 0o4755);
        await assert.rejects(space.workspace.create(request(space, ['a.txt'])), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('enforces the file count and size limits', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'aaaa');
        space.write('b.txt', 'bbbb');
        const workspace = new CapabilityWorkspace({
            references: () => new Set(),
            directory: space.state, policy: space.policy, audit: space.audit,
            limits: { maxFiles: 1, maxFileBytes: 3, maxTotalBytes: 8 },
        });
        try {
            await assert.rejects(workspace.create(request(space, ['a.txt', 'b.txt'])), (error: CapabilityDenied) => error.code === 'copy-limit');
            await assert.rejects(workspace.create(request(space, ['a.txt'])), (error: CapabilityDenied) => error.code === 'copy-limit');
        } finally { workspace.close(); }
    } finally { space.close(); space.remove(); }
});

test('detects a source that changed after the copy was taken', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const manifest = await space.workspace.create(request(space, ['a.txt']));
        space.workspace.verifySource(manifest);
        space.write('a.txt', 'alpha changed');
        assert.throws(() => space.workspace.verifySource(manifest), (error: CapabilityDenied) => error.code === 'patch-stale');
        unlinkSync(join(space.work, 'a.txt'));
        assert.throws(() => space.workspace.verifySource(manifest), (error: CapabilityDenied) => error.code === 'patch-stale');
    } finally { space.close(); space.remove(); }
});

test('orders entries by UTF-8 bytes, not UTF-16 code units', async () => {
    const space = setup();
    try {
        space.write('\u{1F600}.txt', 'emoji');
        space.write('\uFFFD.txt', 'replacement');
        const manifest = await space.workspace.create(request(space, ['\u{1F600}.txt', '\uFFFD.txt']));
        const expected = ['\u{1F600}.txt', '\uFFFD.txt'].sort(compareBytes);
        assert.deepEqual(manifest.entries.map(entry => entry.path), expected);
        assert.equal(compareBytes('\uFFFD.txt', '\u{1F600}.txt') < 0, true);
    } finally { space.close(); space.remove(); }
});

test('collects expired, orphaned and abandoned partial trees of its own without touching live ones', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const shortLived = await space.workspace.create(request(space, ['a.txt'], { ttlSeconds: 1 }));
        const kept = await space.workspace.create(request(space, ['a.txt'], { ttlSeconds: 600 }));
        // Every tree of this instance lives in <copyWriteRoot>/<instance>/; the synthetic orphans are placed there.
        const instanceRoot = join(space.copies, kept.instance);
        mkdirSync(join(instanceRoot, 'copy-' + 'f'.repeat(16)), { recursive: true });
        mkdirSync(join(instanceRoot, 'copy-' + 'e'.repeat(16) + '.partial'), { recursive: true });
        const abandoned = join(instanceRoot, 'copy-' + 'e'.repeat(16) + '.partial');
        const old = new Date(1_000_000 - 10 * 60_000);
        writeFileSync(join(abandoned, 'x'), 'x');
        utimesSync(abandoned, old, old);
        space.advance(2000);
        const report = await space.workspace.collectGarbage();
        assert.equal(report.copies.includes(shortLived.copyId), true);
        assert.equal(report.skipped.includes(kept.copyId), false);
        assert.equal(report.orphans.includes('copy-' + 'f'.repeat(16)), true);
        assert.equal(report.orphans.includes('copy-' + 'e'.repeat(16)), true);
        assert.equal(existsSync(kept.copyRoot), true);
        assert.equal(existsSync(join(instanceRoot, 'copy-' + 'f'.repeat(16))), false);
    } finally { space.close(); space.remove(); }
});

test('requires a dedicated copyWriteRoot and refuses an unusable one', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const withoutCopy = new CapabilityWorkspace({
            references: () => new Set(),
            directory: space.state, policy: { networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state] }, audit: space.audit,
        });
        try {
            await assert.rejects(withoutCopy.create(request(space, ['a.txt'])), (error: CapabilityDenied) => error.code === 'copy-unavailable');
            assert.deepEqual(await withoutCopy.collectGarbage(), { copies: [], orphans: [], skipped: [] });
        } finally { withoutCopy.close(); }
        assert.throws(() => normalizeCapabilityPolicy({
            networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state],
            copyWriteRoot: space.work,
        }), /overlaps policy readOnly/);
        assert.throws(() => normalizeCapabilityPolicy({
            networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state],
            copyWriteRoot: join(space.root, 'missing'),
        }), /copyWriteRoot/);
        assert.throws(() => normalizeCapabilityPolicy({ networkMode: 'off', readOnly: [space.work], readWrite: [space.work], protectedPaths: [space.state] } as never), /denyRead is required/);
        assert.throws(() => normalizeCapabilityPolicy({ networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state], extra: [] } as never), /policy fields/);
        assert.throws(() => normalizeCapabilityPolicy({ networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state], copyWriteRoot: 42 } as never), /copyWriteRoot/);
        const allowed = normalizeCapabilityPolicy({ networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state] });
        assert.deepEqual(Object.keys(allowed).sort(), ['denyRead', 'networkMode', 'protectedPaths', 'readOnly', 'readWrite']);
        await assert.rejects(space.workspace.create(request(space, ['a.txt'], { sourceRoot: space.copies })), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('rejects a tampered manifest digest', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const manifest = await space.workspace.create(request(space, ['a.txt']));
        const tampered = { ...manifest, entries: [{ ...manifest.entries[0]!, bytes: 1 }] };
        assert.throws(() => space.workspace.verifySource(tampered), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('releases a copy and its metadata', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const manifest = await space.workspace.create(request(space, ['a.txt']));
        await space.workspace.release(manifest.copyId, 'test');
        assert.equal(existsSync(manifest.copyRoot), false);
        assert.throws(() => space.workspace.readManifest(manifest.copyId), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('glob metacharacters in names are copyable and control characters are not', async () => {
    const space = setup();
    try {
        space.write('app/[slug]/page.tsx', 'route');
        const manifest = await space.workspace.create(request(space, ['app/[slug]/page.tsx']));
        assert.deepEqual(manifest.entries.map(entry => entry.path), ['app/[slug]/page.tsx']);
        await assert.rejects(space.workspace.create(request(space, ['app/[slug]/bad\nname'])), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('an expired copy no longer grants a write root', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        const manifest = await space.workspace.create(request(space, ['a.txt'], { ttlSeconds: 1 }));
        assert.deepEqual(space.workspace.copyRootsForTask('task-' + 'a'.repeat(16)), [manifest.copyRoot]);
        space.advance(2_000);
        assert.deepEqual(space.workspace.copyRootsForTask('task-' + 'a'.repeat(16)), []);
    } finally { space.close(); space.remove(); }
});

test('a failed removal keeps the manifest so the leftover stays visible', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        const manifest = await space.workspace.create(request(space, ['a.txt']));
        chmodSync(manifest.copyRoot, 0o500);
        await assert.rejects(space.workspace.release(manifest.copyId, 'manual'));
        assert.equal(space.workspace.readManifest(manifest.copyId).copyId, manifest.copyId);
        chmodSync(manifest.copyRoot, 0o700);
        await space.workspace.release(manifest.copyId, 'manual');
        assert.equal(existsSync(manifest.copyRoot), false);
    } finally { space.close(); space.remove(); }
});

test('a group-writable parent of copyWriteRoot is refused', () => {
    const space = setup();
    const parent = mkdtempSync(join(tmpdir(), 'hiraishi-copy-parent-'));
    try {
        const copies = join(parent, 'copies');
        mkdirSync(copies, { mode: 0o700 });
        chmodSync(parent, 0o770);
        const policy = normalizeCapabilityPolicy({
            networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state], copyWriteRoot: copies,
        });
        assert.throws(() => new CapabilityWorkspace({ directory: space.state, policy, audit: space.audit, references: () => new Set() }),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { chmodSync(parent, 0o700); rmSync(parent, { recursive: true, force: true }); space.close(); space.remove(); }
});

test('a refused create closes every descriptor it opened', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'x');
        space.write('.git/HEAD', 'ref');
        const count = () => readdirSync('/proc/self/fd').length;
        const before = count();
        for (let attempt = 0; attempt < 8; attempt++) {
            await assert.rejects(space.workspace.create(request(space, ['../outside'])));
            await assert.rejects(space.workspace.create(request(space, ['.git/HEAD'])));
        }
        assert.ok(count() <= before + 1, `descriptors grew from ${before} to ${count()}`);
    } finally { space.close(); space.remove(); }
});

test('a marker that cannot be created is reported as a copy failure and leaves nothing behind', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'x');
        // The copy root becomes unwritable, so the marker (the first thing created) fails.
        chmodSync(space.copies, 0o500);
        await assert.rejects(space.workspace.create(request(space, ['a.txt'])),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
        chmodSync(space.copies, 0o700);
        assert.deepEqual((await space.workspace.collectGarbage()).skipped, []);
        // Nothing was left behind: no tree, no marker and no manifest (the instance directory itself is empty).
        for (const instance of readdirSync(space.copies)) assert.deepEqual(readdirSync(join(space.copies, instance)), []);
        assert.deepEqual(readdirSync(space.state).filter(name => name.includes('manifest')), []);
    } finally { space.close(); space.remove(); }
});

test('garbage collection holds an unreadable manifest instead of deleting its copy', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'x');
        const manifest = await space.workspace.create(request(space, ['a.txt'], { ttlSeconds: 1 }));
        space.advance(5_000);
        // The metadata is corrupt: the tree may still be the only copy of an approved write-back, so it is kept.
        writeFileSync(join(space.state, `${manifest.copyId}.manifest.json`), '{ not json');
        const result = await space.workspace.collectGarbage();
        assert.ok(result.skipped.includes(manifest.copyId));
        assert.equal(existsSync(manifest.copyRoot), true);
        assert.equal(readFileSync(join(space.state, `${manifest.copyId}.manifest.json`), 'utf8'), '{ not json');
    } finally { space.close(); space.remove(); }
});

test('a copy whose audit line cannot be written reports audit-unavailable and leaves no tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-copy-audit-'));
    const work = join(root, 'work');
    const copies = join(root, 'copies');
    const state = join(root, 'state');
    for (const path of [work, copies, state]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(work, 'a.txt'), 'x');
    const audit = new CapabilityAudit(join(state, 'audit.jsonl'));
    (audit as unknown as { append: () => void }).append = () => { throw new Error('audit unavailable'); };
    const policy = normalizeCapabilityPolicy({ networkMode: 'off', readOnly: [work], readWrite: [work], denyRead: [], protectedPaths: [state], copyWriteRoot: copies });
    const workspace = new CapabilityWorkspace({ directory: state, policy, audit, references: () => new Set() });
    try {
        await assert.rejects(workspace.create({ sourceRoot: work, paths: ['a.txt'], ttlSeconds: 60, taskId: 'task-' + 'a'.repeat(16) }),
            (error: CapabilityDenied) => error.code === 'audit-unavailable');
        for (const instance of readdirSync(copies)) assert.deepEqual(readdirSync(join(copies, instance)), []);
        assert.deepEqual(readdirSync(state).filter(name => name.includes('manifest')), []);
    } finally { workspace.close(); audit.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a copy root replaced by a symlink after construction cannot redirect a copy', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        const elsewhere = join(space.root, 'elsewhere');
        mkdirSync(elsewhere);
        rmSync(space.copies, { recursive: true, force: true });
        symlinkSync(elsewhere, space.copies);
        await assert.rejects(space.workspace.create(request(space, ['a.txt'])),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
        assert.deepEqual(readdirSync(elsewhere), []);
    } finally { space.close(); space.remove(); }
});

test('a manifest whose path would be refused at copy time is refused when it is read', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        const manifest = await space.workspace.create(request(space, ['a.txt']));
        // A digest is only a checksum: a document that is internally consistent but names a .git path must still fail
        // the path rule, so validateManifest checks the paths rather than trusting the digest.
        const forged = JSON.parse(readFileSync(join(space.state, `${manifest.copyId}.manifest.json`), 'utf8'));
        forged.entries[0].path = '.git/config';
        forged.digest = copyDigest(forged);
        assert.throws(() => validateManifest(forged), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('unicode names stay literal while invisible format characters are refused', () => {
    assert.equal(validateSegment('[slug]', 'copy-unavailable', 'entry'), '[slug]');
    assert.throws(() => validateSegment('a\u200bb', 'copy-unavailable', 'entry'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    assert.throws(() => validateRelativePath('a/.git/hooks/pre-commit', 'copy-unavailable', 'entry'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
});

test('an approved root reached through a different path is patch-stale', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        const stats = statSync(space.work);
        const container = join(space.root, 'container');
        mkdirSync(container);
        renameSync(space.work, join(container, 'work'));
        // The final component is plain; only an ancestor is a symlink, so O_NOFOLLOW does not refuse the open. The path
        // the approval named is what shows that the descriptor is reached through a different name.
        const alias = join(space.root, 'alias');
        symlinkSync(container, alias);
        assert.throws(() => openVerifiedRoot(join(alias, 'work'), { dev: stats.dev, ino: stats.ino }),
            (error: CapabilityDenied) => error.code === 'patch-stale');
    } finally { space.close(); space.remove(); }
});

test('a fifo is refused without opening it', async () => {
    const space = setup();
    const { execFileSync } = await import('node:child_process');
    const { openDirectory } = await import('./capability-workspace.ts');
    const directory = openDirectory(space.work);
    try {
        execFileSync('/usr/bin/mkfifo', [join(space.work, 'pipe')]);
        assert.throws(() => openFileAt(directory, 'pipe', 'copy-unavailable', 'entry'),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { closeSync(directory); space.close(); space.remove(); }
});

test('setuid bits and a total over the limit are refused', async () => {
    const space = setup();
    try {
        space.write('setuid', 'x', 0o4755);
        await assert.rejects(space.workspace.create(request(space, ['setuid'])), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        chmodSync(join(space.work, 'setuid'), 0o755);
        const limited = new CapabilityWorkspace({ directory: space.state, policy: space.policy, audit: space.audit, references: () => new Set(), limits: { maxFiles: 10, maxFileBytes: 1024, maxTotalBytes: 3 } });
        try {
            space.write('a.txt', 'abcd');
            await assert.rejects(limited.create(request(space, ['a.txt'])), (error: CapabilityDenied) => error.code === 'copy-limit');
        } finally { limited.close(); }
    } finally { space.close(); space.remove(); }
});

test('a refused configuration does not leak the state directory descriptor', () => {
    const space = setup();
    try {
        const count = () => readdirSync('/proc/self/fd').length;
        const before = count();
        for (let index = 0; index < 10; index++) {
            // The directory is opened first and the limits are judged after it, so the failure path is the one that has
            // to release it.
            assert.throws(() => new CapabilityWorkspace({ directory: space.state, policy: space.policy, audit: space.audit, references: () => new Set(), limits: { maxFiles: 0, maxFileBytes: 1, maxTotalBytes: 1 } }));
        }
        assert.equal(count(), before);
    } finally { space.close(); space.remove(); }
});

test('a collector keeps a live owner\'s copies and removes everything of a dead owner\'s', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        space.write('b.txt', 'beta');
        // One shared manifest root describes every instance's copies; the trees stay under <copyWriteRoot>/<instance>.
        const shared = join(space.root, 'manifests');
        mkdirSync(shared, { mode: 0o700 });
        const own = ownIdentity();
        const liveId = (suffix: string) => `${identityName(own)}-${suffix}`;
        const deadId = (suffix: string) => `${identityName({ ...own, startTicks: own.startTicks! + 1 })}-${suffix}`;
        const elsewhereId = (suffix: string) => `${identityName({ pid: 999_999, startTicks: 1, scope: '0'.repeat(16) })}-${suffix}`;
        let now = 1_000_000;
        const clock = () => now;
        const workspaceOf = (instance: string) => new CapabilityWorkspace({
            directory: join(shared, instance), manifestsRoot: shared, instance,
            policy: space.policy, audit: space.audit, clock, references: () => new Set(),
        });
        const live = workspaceOf(liveId('aaaaaaaa'));
        const dead = workspaceOf(deadId('deadbeef'));
        const elsewhere = workspaceOf(elsewhereId('0e0e0e0e'));
        try {
            const liveCopy = await live.create({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 1, taskId: 'task-' + 'a'.repeat(16) });
            const deadCopy = await dead.create({ sourceRoot: space.work, paths: ['b.txt'], ttlSeconds: 600, taskId: 'task-' + 'b'.repeat(16) });
            const foreignCopy = await elsewhere.create({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 1, taskId: 'task-' + 'c'.repeat(16) });
            // A tree the dead owner left without any manifest (it died before writing one) is still its own.
            const unnamed = join(space.copies, deadId('deadbeef'), 'copy-' + '9'.repeat(16));
            mkdirSync(unnamed);
            // An owner that left only a tree behind, and no manifest directory at all.
            const bare = join(space.copies, deadId('feedface'), 'copy-' + '8'.repeat(16));
            mkdirSync(bare, { recursive: true });
            now += 2_000;
            const report = await live.collectGarbage();
            // The dead owner's copy is removed even though its own window has not closed: its process cannot use it again.
            assert.equal(report.copies.includes(deadCopy.copyId), true);
            assert.equal(existsSync(deadCopy.copyRoot), false);
            assert.equal(existsSync(unnamed), false);
            assert.equal(existsSync(bare), false);
            // Nothing is left of the dead instances, not even their empty directories.
            for (const directory of [join(space.copies, deadId('deadbeef')), join(shared, deadId('deadbeef')), join(space.copies, deadId('feedface'))])
                assert.equal(existsSync(directory), false, directory);
            // The collector's own expired copy goes, and only its own.
            assert.equal(report.copies.includes(liveCopy.copyId), true);
            assert.equal(existsSync(liveCopy.copyRoot), false);
            // An owner from another PID namespace or host cannot be judged from here, so even its expired copy stays.
            assert.equal(existsSync(foreignCopy.copyRoot), true);
            assert.equal(existsSync(join(shared, elsewhereId('0e0e0e0e'), `${foreignCopy.copyId}.manifest.json`)), true);
        } finally { live.close(); dead.close(); elsewhere.close(); }
        // A live sibling's copy is never touched, even when its window has closed.
        const alive = workspaceOf(liveId('bbbbbbbb'));
        try {
            const copy = await alive.create({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 1, taskId: 'task-' + 'c'.repeat(16) });
            now += 2_000;
            const collector = workspaceOf(liveId('cccccccc'));
            try {
                const report = await collector.collectGarbage();
                assert.equal(existsSync(copy.copyRoot), true);
                assert.equal(report.copies.includes(copy.copyId), false);
                assert.equal(existsSync(join(shared, liveId('bbbbbbbb'), `${copy.copyId}.manifest.json`)), true);
                // A collector that has copied nothing leaves no directory of its own behind.
                assert.equal(existsSync(join(space.copies, liveId('cccccccc'))), false);
            } finally { collector.close(); }
        } finally { alive.close(); }
    } finally { space.close(); space.remove(); }
});

test('an unusable copy tree is reported as copy-unavailable, not as a raw filesystem error', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const manifest = await space.workspace.create(request(space, ['a.txt']));
        rmSync(manifest.copyRoot, { recursive: true, force: true });
        assert.throws(() => space.workspace.openCopyTree(manifest.copyId), (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('a .git component is refused in any spelling, on both the copy and the patch path', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'a');
        assert.throws(() => validateSegment('.GIT', 'copy-unavailable', 'Copy entry'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        assert.throws(() => validateRelativePath('src/.Git/config', 'copy-unavailable', 'Copy path'), (error: CapabilityDenied) => error.code === 'copy-unavailable');
        // The copy root itself is judged by the same write rule as a grant: a repository metadata directory is refused
        // when the copy is created, not only when a patch reaches it.
        mkdirSync(join(space.work, '.git', 'hooks'), { recursive: true });
        writeFileSync(join(space.work, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
        // The requested file exists, so the refusal can only come from the repository-metadata rule.
        writeFileSync(join(space.work, '.git', 'a.txt'), 'a');
        await assert.rejects(space.workspace.create(request(space, ['a.txt'], { sourceRoot: join(space.work, '.git') })),
            (error: CapabilityDenied) => error.code === 'copy-unavailable');
    } finally { space.close(); space.remove(); }
});

test('a workspace that leaves no copies behind leaves no directories behind', async () => {
    const space = setup();
    try {
        space.write('a.txt', 'alpha');
        const shared = join(space.root, 'manifests');
        mkdirSync(shared, { mode: 0o700 });
        const instance = `${identityName(ownIdentity())}-0c0c0c0c`;
        const workspace = new CapabilityWorkspace({
            directory: join(shared, instance), manifestsRoot: shared, instance,
            policy: space.policy, audit: space.audit, references: () => new Set(),
        });
        const copy = await workspace.create({ sourceRoot: space.work, paths: ['a.txt'], ttlSeconds: 60, taskId: 'task-' + 'a'.repeat(16) });
        await workspace.release(copy.copyId, 'done');
        workspace.close();
        assert.equal(existsSync(join(space.copies, instance)), false);
        assert.equal(existsSync(join(shared, instance)), false);
    } finally { space.close(); space.remove(); }
});
