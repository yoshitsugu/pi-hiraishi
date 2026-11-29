import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capabilityDigest, capabilityUseKey, normalizeCapability, validateNormalizedCapability, CapabilityDenied, CAPABILITY_POLICY_VERSION } from './capability.ts';
import { assertCapabilityWithinPolicy, buildExecutionProfile, normalizeCapabilityPolicy, toSandboxConfig, verifyCapabilityPaths } from './capability-profile.ts';

function workspace() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hiraishi-capability-')));
    const make = (path: string) => { mkdirSync(path); return path; };
    const work = make(join(root, 'work'));
    const read = make(join(work, 'read'));
    const write = make(join(work, 'write'));
    const state = make(join(root, 'state'));
    writeFileSync(join(read, 'file.txt'), 'x');
    return { root, work, read, write, state, file: join(read, 'file.txt'), remove: () => rmSync(root, { recursive: true, force: true }) };
}

const taskId = 'task-' + 'a'.repeat(16);
const executionId = 'exec-' + 'b'.repeat(16);

function request(space: ReturnType<typeof workspace>, overrides: Record<string, unknown> = {}) {
    return {
        fs: { read: [space.read], write: [space.write] },
        net: 'none',
        secret: [],
        runtime: { cwd: space.read, ttlSeconds: 60, uses: 2, maxRuntimeSeconds: 30 },
        ...overrides,
    };
}

function profile(space: ReturnType<typeof workspace>, overrides: Partial<Parameters<typeof buildExecutionProfile>[0]> = {}) {
    return buildExecutionProfile({
        capability: normalizeCapability(request(space)),
        taskId,
        executionId,
        expiresAt: Date.now() + 60_000,
        systemReads: [process.execPath],
        protectedPaths: [space.state],
        ...overrides,
    });
}

test('normalizes paths deterministically and keeps the policy version', () => {
    const space = workspace();
    try {
        const first = normalizeCapability({
            runtime: { cwd: space.read, ttlSeconds: 60, uses: 2, maxRuntimeSeconds: 30 },
            fs: { write: [space.write, space.write], read: [join(space.read, '..', 'read'), space.file] },
            net: 'none',
        });
        const second = normalizeCapability({
            net: 'none',
            fs: { read: [space.file, space.read], write: [space.write] },
            runtime: { cwd: space.read, ttlSeconds: 60, uses: 2, maxRuntimeSeconds: 30 },
            secret: [],
        });
        assert.equal(first.policyVersion, CAPABILITY_POLICY_VERSION);
        assert.deepEqual(first.fs.read, [space.read, space.file].sort());
        assert.deepEqual(first.fs.write, [space.write]);
        assert.deepEqual(first.secret, []);
        assert.equal(first.net, 'none');
        assert.equal(first.digest, second.digest);
        assert.equal(first.digest, capabilityDigest(first));
        assert.equal(validateNormalizedCapability(first).digest, first.digest);
    } finally { space.remove(); }
});

test('resolves symbolic links without widening the grant', () => {
    const space = workspace();
    try {
        const link = join(space.root, 'link');
        symlinkSync(space.read, link);
        const capability = normalizeCapability(request(space, { fs: { read: [link], write: [] } }));
        assert.deepEqual(capability.fs.read, [space.read]);
    } finally { space.remove(); }
});

test('refuses unknown fields, unsupported axes and invalid bounds', () => {
    const space = workspace();
    const base = request(space);
    try {
        const cases: [string, unknown][] = [
            ['top-level unknown', { ...base, extra: true }],
            ['fs unknown', { ...base, fs: { read: [], write: [], execute: [] } }],
            ['runtime unknown', { ...base, runtime: { ...(base.runtime as object), extra: 1 } }],
            ['not an object', []],
            ['net http-get', { ...base, net: 'http-get' }],
            ['secret grant', { ...base, secret: ['TOKEN'] }],
            ['relative read', { ...base, fs: { read: ['relative'], write: [] } }],
            ['glob read', { ...base, fs: { read: [join(space.read, '*')], write: [] } }],
            ['root read', { ...base, fs: { read: ['/'], write: [] } }],
            ['missing read', { ...base, fs: { read: [join(space.root, 'missing')], write: [] } }],
            ['file write', { ...base, fs: { read: [], write: [space.file] } }],
            ['cwd file', { ...base, runtime: { ...(base.runtime as object), cwd: space.file } }],
            ['cwd missing', { ...base, runtime: { ...(base.runtime as object), cwd: join(space.root, 'missing') } }],
            ['zero ttl', { ...base, runtime: { ...(base.runtime as object), ttlSeconds: 0 } }],
            ['fractional uses', { ...base, runtime: { ...(base.runtime as object), uses: 1.5 } }],
            ['runtime above ttl', { ...base, runtime: { ...(base.runtime as object), ttlSeconds: 10, maxRuntimeSeconds: 11 } }],
            ['too many reads', { ...base, fs: { read: Array.from({ length: 65 }, () => space.read), write: [] } }],
        ];
        for (const [name, value] of cases) {
            assert.throws(() => normalizeCapability(value), CapabilityDenied, name);
        }
        assert.throws(() => normalizeCapability({ net: 'none' }), /runtime is required/);
    } finally { space.remove(); }
});

test('the digest covers every capability axis', () => {
    const space = workspace();
    try {
        const base = normalizeCapability(request(space));
        const variants = [
            normalizeCapability(request(space, { fs: { read: [space.read, space.file], write: [space.write] } })),
            normalizeCapability(request(space, { fs: { read: [space.read], write: [] } })),
            normalizeCapability(request(space, { runtime: { cwd: space.read, ttlSeconds: 61, uses: 2, maxRuntimeSeconds: 30 } })),
            normalizeCapability(request(space, { runtime: { cwd: space.read, ttlSeconds: 60, uses: 3, maxRuntimeSeconds: 30 } })),
            normalizeCapability(request(space, { runtime: { cwd: space.read, ttlSeconds: 60, uses: 2, maxRuntimeSeconds: 29 } })),
            normalizeCapability(request(space, { runtime: { cwd: space.write, ttlSeconds: 60, uses: 2, maxRuntimeSeconds: 30 } })),
        ];
        for (const variant of variants) assert.notEqual(variant.digest, base.digest);
    } finally { space.remove(); }
});

test('builds a profile whose writes come only from the capability', () => {
    const space = workspace();
    try {
        const value = profile(space);
        assert.ok(Object.isFrozen(value));
        assert.ok(Object.isFrozen(value.filesystem));
        assert.deepEqual(value.filesystem.allowWrite.map(entry => entry.path), [space.write]);
        assert.ok(!value.filesystem.allowWrite.some(entry => entry.path === space.read));
        assert.deepEqual(value.filesystem.allowRead.map(entry => entry.path), [realpathSync(process.execPath), space.read].sort());
        assert.ok(value.filesystem.denyRead.some(entry => entry.path === '/'));
        assert.ok(value.filesystem.denyRead.some(entry => entry.path === space.state));
        assert.ok(value.filesystem.denyWrite.some(entry => entry.path === space.state));
        assert.ok(value.filesystem.denyWrite.some(entry => entry.path === '/tmp/claude'));
        assert.ok(value.credentials.files.some(file => file.path === space.state && file.mode === 'deny'));
        assert.equal(value.network.mode, 'none');
        assert.deepEqual(toSandboxConfig(value).network, { allowedDomains: [], deniedDomains: [] });
        assert.ok(toSandboxConfig(value).filesystem.allowRead.every(entry => entry.literal === true));
        assert.throws(() => { (value as { cwd: string }).cwd = '/'; });
    } finally { space.remove(); }
});

test('keeps a read grant that overlaps a writable root from denying the write', () => {
    const space = workspace();
    try {
        const parent = space.work;
        const capability = normalizeCapability({ ...request(space), fs: { read: [parent], write: [space.write] } });
        const value = buildExecutionProfile({ capability, taskId, executionId, expiresAt: Date.now() + 60_000, systemReads: [process.execPath], protectedPaths: [space.state] });
        assert.ok(!value.filesystem.denyWrite.some(entry => entry.path === space.work));

        const nested = normalizeCapability({ ...request(space), fs: { read: [space.write], write: [space.write] } });
        const nestedProfile = buildExecutionProfile({ capability: nested, taskId, executionId, expiresAt: Date.now() + 60_000, systemReads: [process.execPath], protectedPaths: [space.state] });
        assert.ok(!nestedProfile.filesystem.denyWrite.some(entry => entry.path === space.write));
    } finally { space.remove(); }
});

test('rejects profiles that expose or modify host state', () => {
    const space = workspace();
    try {
        const writesState = normalizeCapability({ ...request(space), fs: { read: [space.read], write: [space.state] } });
        assert.throws(() => buildExecutionProfile({ capability: writesState, taskId, executionId, expiresAt: Date.now() + 60_000, systemReads: [process.execPath], protectedPaths: [space.state] }), CapabilityDenied);
        const readsParent = normalizeCapability({ ...request(space), fs: { read: [space.root], write: [space.write] } });
        assert.throws(() => buildExecutionProfile({ capability: readsParent, taskId, executionId, expiresAt: Date.now() + 60_000, systemReads: [process.execPath], protectedPaths: [space.state] }), CapabilityDenied);
        const tampered = { ...normalizeCapability(request(space)), digest: 'sha256:' + '0'.repeat(64) };
        assert.throws(() => buildExecutionProfile({ capability: tampered, taskId, executionId, expiresAt: Date.now() + 60_000, systemReads: [process.execPath], protectedPaths: [space.state] }), /digest/);
        assert.throws(() => buildExecutionProfile({ capability: normalizeCapability(request(space)), taskId: 'task-x', executionId, expiresAt: Date.now() + 60_000, systemReads: [process.execPath], protectedPaths: [] }), /task id/);
        assert.throws(() => buildExecutionProfile({ capability: normalizeCapability(request(space)), taskId, executionId, expiresAt: 1.5, systemReads: [process.execPath], protectedPaths: [] }), /expiry/);
    } finally { space.remove(); }
});

test('detects a grant path that changed after validation', () => {
    const space = workspace();
    try {
        const capability = normalizeCapability(request(space));
        rmSync(space.read, { recursive: true, force: true });
        assert.throws(() => verifyCapabilityPaths(capability), (error: unknown) => error instanceof CapabilityDenied && error.code === 'path-changed');
    } finally { space.remove(); }
});

test('validates the complete normalized structure, not only the digest', () => {
    const space = workspace();
    try {
        const base = normalizeCapability(request(space));
        const forge = (change: (core: Record<string, unknown>) => void) => {
            const core: Record<string, unknown> = {
                policyVersion: base.policyVersion,
                fs: { read: [...base.fs.read], write: [...base.fs.write] },
                net: base.net,
                secret: [],
                runtime: { ...base.runtime },
            };
            change(core);
            return { ...core, digest: capabilityDigest(core as never) };
        };
        assert.ok(validateNormalizedCapability(base));
        assert.throws(() => validateNormalizedCapability(forge(core => { (core.fs as { write: string[] }).write = ['/']; })), (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.throws(() => validateNormalizedCapability(forge(core => { (core.runtime as { uses: number }).uses = 1_000_000; })), (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.throws(() => validateNormalizedCapability({ ...base, extra: true }), (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.throws(() => validateNormalizedCapability({ ...base, digest: 'sha256:' + '0'.repeat(64) }), (error: CapabilityDenied) => error.code === 'digest-mismatch');
    } finally { space.remove(); }
});

test('rejects inherited properties and accepts a null prototype', () => {
    const space = workspace();
    try {
        const inherited = Object.assign(Object.create({ extra: true }), request(space));
        assert.throws(() => normalizeCapability(inherited), CapabilityDenied);
        const nullPrototype = Object.assign(Object.create(null), request(space));
        assert.ok(normalizeCapability(nullPrototype));
    } finally { space.remove(); }
});

test('refuses a profile whose reads or system reads overlap protected or denied paths', () => {
    const space = workspace();
    try {
        writeFileSync(join(space.state, 'system'), '');
        const base = normalizeCapability(request(space));
        assert.throws(() => buildExecutionProfile({
            capability: base, taskId, executionId, expiresAt: Date.now() + 60_000,
            systemReads: [join(space.state, 'system')], protectedPaths: [space.state],
        }), (error: CapabilityDenied) => error.code === 'profile-rejected');
        const readsState = normalizeCapability({ ...request(space), fs: { read: [space.state], write: [space.write] } });
        assert.throws(() => buildExecutionProfile({
            capability: readsState, taskId, executionId, expiresAt: Date.now() + 60_000,
            systemReads: [process.execPath], protectedPaths: [space.state],
        }), (error: CapabilityDenied) => error.code === 'profile-rejected');
        assert.throws(() => buildExecutionProfile({
            capability: base, taskId, executionId, expiresAt: Date.now() + 60_000,
            systemReads: [process.execPath], protectedPaths: [space.state], denyRead: [join(space.read, 'file.txt')],
        }), (error: CapabilityDenied) => error.code === 'profile-rejected');
    } finally { space.remove(); }
});

test('a read grant must name a regular file or a directory', async () => {
    const { execFileSync } = await import('node:child_process');
    const space = workspace();
    const fifo = join(space.root, 'grant.fifo');
    let madeFifo = false;
    try { execFileSync('mkfifo', [fifo], { stdio: 'ignore' }); madeFifo = true; } catch { /* mkfifo may be unavailable */ }
    try {
        if (madeFifo) assert.throws(() => normalizeCapability({ ...request(space), fs: { read: [fifo], write: [] } }),
            (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.throws(() => normalizeCapability({ ...request(space), fs: { read: ['/dev/null'], write: [] } }),
            (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.doesNotThrow(() => normalizeCapability({ ...request(space), fs: { read: [space.file], write: [] } }));
    } finally { space.remove(); }
});

test('inherited properties are not read as if they were fields', () => {
    const space = workspace();
    const prototype = Object.prototype as unknown as Record<string, unknown>;
    try {
        const inherited = Object.create({ fs: { read: [space.read], write: [] }, net: 'none', secret: [], runtime: { cwd: space.read, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 } });
        assert.throws(() => normalizeCapability(inherited), (error: CapabilityDenied) => error.code === 'invalid-capability');
        // A polluted Object.prototype must not supply fs/runtime to an otherwise empty request: the entry point copies own
        // properties only, so the same object yields the same normalization before and after the pollution.
        const runtime = { cwd: space.work, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 };
        prototype['fs'] = { read: [space.read], write: [] };
        try {
            assert.deepEqual(normalizeCapability({ runtime }).fs, { read: [], write: [] });
        } finally { delete prototype['fs']; }
    } finally { space.remove(); }
});

test('copyWriteRoot must not be reached through a symlink', async () => {
    const { normalizeCapabilityPolicy } = await import('./capability-profile.ts');
    const space = workspace();
    try {
        const target = mkdtempSync(join(tmpdir(), 'hiraishi-copy-target-'));
        symlinkSync(target, join(space.root, 'copy-link'));
        const policy = { networkMode: 'off' as const, readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state] };
        assert.throws(() => normalizeCapabilityPolicy({ ...policy, copyWriteRoot: join(space.root, 'copy-link') }),
            (error: CapabilityDenied) => error.code === 'profile-rejected' || /symlink/.test((error as Error).message));
        rmSync(target, { recursive: true, force: true });
    } finally { space.remove(); }
});

test('a profile is refused when cwd overlaps host state', () => {
    const space = workspace();
    try {
        const capability = validateNormalizedCapability(normalizeCapability({
            ...request(space), runtime: { cwd: space.state, ttlSeconds: 60, uses: 2, maxRuntimeSeconds: 30 },
        }));
        assert.throws(() => buildExecutionProfile({
            capability, taskId, executionId, expiresAt: Date.now() + 60_000,
            systemReads: [process.execPath], protectedPaths: [space.state],
        }), (error: CapabilityDenied) => error.code === 'profile-rejected');
    } finally { space.remove(); }
});

test('a grant directory replaced by a symlink is detected before execution', async () => {
    const space = workspace();
    try {
        const capability = normalizeCapability(request(space));
        buildExecutionProfile({
            capability, taskId, executionId, expiresAt: Date.now() + 60_000,
            systemReads: [process.execPath], protectedPaths: [space.state],
        });
        const moved = join(space.root, 'read-moved');
        const { renameSync } = await import('node:fs');
        renameSync(space.read, moved);
        symlinkSync(moved, space.read);
        assert.throws(() => verifyCapabilityPaths(capability), (error: CapabilityDenied) => error.code === 'path-changed');
    } finally { space.remove(); }
});

test('a ticket is identified by its access alone, never by its lifetime, its budget or the policy version', () => {
    const space = workspace();
    try {
        const capability = normalizeCapability(request(space));
        const key = capabilityUseKey(capability);
        for (const overrides of [{ ttlSeconds: 61 }, { uses: 1000 }, { maxRuntimeSeconds: 60, ttlSeconds: 61 }]) {
            const other = normalizeCapability(request(space, { runtime: { ...request(space).runtime, ...overrides } }));
            assert.notEqual(other.digest, capability.digest);
            assert.equal(capabilityUseKey(other), key);
        }
        // A different policy version is the same access: changing the policy does not reset the counter.
        assert.equal(capabilityUseKey(normalizeCapability(request(space), 2)), key);
        // A different access is a different ticket.
        assert.notEqual(capabilityUseKey(normalizeCapability(request(space, { fs: { read: [space.write], write: [] } }))), key);
    } finally { space.remove(); }
});

test('boundary objects are copied to own properties, so an inherited field is never read as supplied', () => {
    const space = workspace();
    try {
        const capability = normalizeCapability(request(space));
        // The copy drops inherited keys, so the document no longer has the shape a normalized capability must have.
        assert.throws(() => validateNormalizedCapability(Object.create(capability)), (error: CapabilityDenied) => error.code === 'invalid-capability');
        assert.throws(() => normalizeCapability(Object.create(request(space))),
            (error: CapabilityDenied) => error.code === 'invalid-capability' || error.code === 'policy-version');
        const polluted = Object.create({ runtime: request(space).runtime });
        assert.throws(() => normalizeCapability(polluted), (error: CapabilityDenied) => error.code === 'invalid-capability');
    } finally { space.remove(); }
});

test('building a profile re-checks every grant and the cwd, not only the write roots', async () => {
    const space = workspace();
    try {
        const capability = normalizeCapability(request(space));
        // Swapped between normalization and the build: the build is the first place that can still see it.
        rmSync(space.read, { recursive: true, force: true });
        symlinkSync(space.write, space.read);
        assert.throws(() => buildExecutionProfile({
            capability, taskId, executionId, expiresAt: Date.now() + 60_000,
            systemReads: [process.execPath], protectedPaths: [space.state],
        }), (error: CapabilityDenied) => error.code === 'path-changed');
        // The cwd is checked by the same function.
        rmSync(space.read, { force: true });
        mkdirSync(space.read);
        renameSync(space.read, join(space.root, 'read-moved'));
        symlinkSync(space.write, space.read);
        assert.throws(() => verifyCapabilityPaths(capability), (error: CapabilityDenied) => error.code === 'path-changed');
    } finally { space.remove(); }
});

test('a write grant inside repository metadata is refused, wherever the target sits', () => {
    const space = workspace();
    try {
        const policy = normalizeCapabilityPolicy({
            networkMode: 'off', readOnly: [space.work], readWrite: [space.work], denyRead: [], protectedPaths: [space.state],
        });
        const hooks = join(space.write, '.git', 'hooks');
        mkdirSync(hooks, { recursive: true });
        const capability = normalizeCapability({
            fs: { write: [hooks] },
            runtime: { cwd: space.write, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 },
        });
        assert.throws(() => assertCapabilityWithinPolicy(capability, policy), (error: CapabilityDenied) => error.code === 'policy-ceiling');
        // A grant beside it is unaffected: the rule is about the path, not about the repository.
        const sibling = normalizeCapability({
            fs: { write: [space.write] },
            runtime: { cwd: space.write, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 },
        });
        assert.doesNotThrow(() => assertCapabilityWithinPolicy(sibling, policy));
        // Reads of repository metadata are not writes: inspecting .git is still possible.
        const read = normalizeCapability({
            fs: { read: [hooks] },
            runtime: { cwd: space.read, ttlSeconds: 60, uses: 1, maxRuntimeSeconds: 30 },
        });
        assert.doesNotThrow(() => assertCapabilityWithinPolicy(read, policy));
    } finally { space.remove(); }
});

test('an execution re-check includes the system reads the run always receives', () => {
    const space = workspace();
    try {
        const capability = normalizeCapability(request(space));
        const extra = join(space.work, 'system-read');
        writeFileSync(extra, 'x');
        assert.doesNotThrow(() => verifyCapabilityPaths(capability, [extra]));
        renameSync(extra, `${extra}-moved`);
        // The path the run always receives is verified like any grant: a swapped one is refused at the spawn re-check.
        assert.throws(() => verifyCapabilityPaths(capability, [extra]), (error: CapabilityDenied) => error.code === 'path-changed');
    } finally { space.remove(); }
});

test('every writable root denies the git directories inside it, whole', () => {
    const space = workspace();
    try {
        // A repository directly below the writable root, a nested one with an upper-case spelling, a work tree whose
        // `.git` file points at a separate git directory inside the root, and a linked worktree whose git directory
        // shares another one through commondir.
        mkdirSync(join(space.write, '.git', 'objects'), { recursive: true });
        mkdirSync(join(space.read, '.git'));
        mkdirSync(join(space.write, 'nested', '.GIT'), { recursive: true });
        mkdirSync(join(space.write, 'separate', 'gitdir'), { recursive: true });
        mkdirSync(join(space.write, 'worktree'));
        writeFileSync(join(space.write, 'worktree', '.git'), 'gitdir: ../separate/gitdir\n');
        mkdirSync(join(space.write, 'shared'));
        writeFileSync(join(space.write, 'separate', 'gitdir', 'commondir'), '../../shared\n');

        const built = profile(space);
        const denied = built.filesystem.denyWrite.map(entry => entry.path);
        for (const path of [
            join(space.write, '.git'),
            join(space.write, 'nested', '.GIT'),
            join(space.write, 'worktree', '.git'),
            join(space.write, 'separate', 'gitdir'),
            join(space.write, 'shared'),
        ]) assert.equal(denied.includes(path), true, path);
        // Only writable roots contribute: the read-only grant adds no deny of its own.
        assert.equal(denied.includes(join(space.read, '.git')), false);
        // The write grant itself is still allowed; the denies are deliberately inside it.
        assert.equal(built.filesystem.allowWrite.some(entry => entry.path === space.write), true);
    } finally { space.remove(); }
});

test('a writable root holding a symlinked .git cannot be run at all', () => {
    const space = workspace();
    try {
        mkdirSync(join(space.write, 'linked'));
        mkdirSync(join(space.write, 'linked-gitdir'));
        symlinkSync(join(space.write, 'linked-gitdir'), join(space.write, 'linked', '.git'));
        // Denying where the link points would leave the link itself writable: the run could remove it and put a git
        // directory of its own in its place.
        assert.throws(() => profile(space), /symlinked \.git/);
    } finally { space.remove(); }
});

test('a capability run never leaves the git directory of its own working directory writable', () => {
    const space = workspace();
    try {
        mkdirSync(join(space.write, '.git'));
        const capability = normalizeCapability({ ...request(space), runtime: { ...request(space).runtime, cwd: space.write } });
        const built = profile(space, { capability });
        assert.equal(built.filesystem.denyWrite.some(entry => entry.path === join(space.write, '.git')), true);
    } finally { space.remove(); }
});
