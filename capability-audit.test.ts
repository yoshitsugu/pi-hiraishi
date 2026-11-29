import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { CapabilityDenied } from './capability.ts';
import { CapabilityAudit } from './capability-audit.ts';

function directory() {
    const root = mkdtempSync(join(tmpdir(), 'hiraishi-audit-'));
    return { root, remove: () => rmSync(root, { recursive: true, force: true }) };
}

test('appends one JSON line per record with only allow-listed fields', () => {
    const space = directory();
    const path = join(space.root, 'state', 'audit.jsonl');
    const audit = new CapabilityAudit(path, { clock: () => 1234 });
    try {
        audit.append({ type: 'reserve', taskId: 'task-a', executionId: 'exec-b', digest: 'sha256:x', policyVersion: 2, pid: 42, exitCode: null });
        audit.append({ type: 'deny', reason: 'secret-looking', paths: ['/tmp/a'] });
        audit.close();
        const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
        assert.equal(lines.length, 2);
        const first = JSON.parse(lines[0]!);
        assert.equal(Object.keys(first)[0], 'type');
        assert.deepEqual(first, { type: 'reserve', at: 1234, taskId: 'task-a', executionId: 'exec-b', digest: 'sha256:x', policyVersion: 2, pid: 42, exitCode: null });
        assert.deepEqual(JSON.parse(lines[1]!), { type: 'deny', at: 1234, reason: 'secret-looking', paths: ['/tmp/a'] });
        assert.equal(statSync(path).mode & 0o777, 0o600);
        assert.equal(statSync(join(space.root, 'state')).mode & 0o777, 0o700);
    } finally { space.remove(); }
});

test('sanitizes values and drops unknown properties', () => {
    const space = directory();
    const path = join(space.root, 'audit.jsonl');
    const audit = new CapabilityAudit(path, { clock: () => 1 });
    try {
        const long = 'x'.repeat(600);
        audit.append({ type: 'deny', reason: 'a\x1b[31mb\x00c\nd', taskId: long, paths: Array.from({ length: 20 }, (_, index) => `/p/${index}`) } as never);
        audit.append({ type: 'deny', reason: 'ok', input: 'do not log', secret: 'do not log' } as never);
        audit.append({ type: 'deny', reason: 'ok', paths: ['a', 1, 'b'] } as never);
        audit.close();
        const [first, second, third] = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
        assert.equal(first.reason, 'ab c d; paths:20');
        assert.equal(first.taskId.length, 515);
        assert.ok(first.taskId.endsWith('...'));
        assert.equal(first.paths.length, 16);
        assert.ok(!JSON.stringify(second).includes('do not log'));
        assert.equal(second.input, undefined);
        assert.deepEqual(third.paths, ['a', 'b']);
    } finally { space.remove(); }
});

test('refuses unsafe paths and invalid records', () => {
    const space = directory();
    try {
        assert.throws(() => new CapabilityAudit(relative(process.cwd(), join(space.root, 'audit.jsonl'))), /absolute path/);
        assert.throws(() => new CapabilityAudit('/'), /absolute path|symbolic link|EISDIR|directory/i);
        const target = join(space.root, 'target');
        writeFileSync(target, '');
        const link = join(space.root, 'link');
        symlinkSync(target, link);
        assert.throws(() => new CapabilityAudit(link), /symbolic link|ELOOP/i);
        const parent = join(space.root, 'file');
        writeFileSync(parent, '');
        assert.throws(() => new CapabilityAudit(join(parent, 'audit.jsonl')));
        const audit = new CapabilityAudit(join(space.root, 'audit.jsonl'));
        assert.throws(() => audit.append({ type: 'nope' } as never), /Invalid capability audit record/);
        audit.close();
        assert.throws(() => audit.append({ type: 'deny', reason: 'late' }), /unavailable/);
    } finally { space.remove(); }
});

test('keeps concurrent appends as whole lines', () => {
    const space = directory();
    const path = join(space.root, 'audit.jsonl');
    const audit = new CapabilityAudit(path, { clock: () => 1 });
    try {
        for (let index = 0; index < 50; index++) audit.append({ type: 'recover', executionId: `exec-${String(index).padStart(16, '0')}` });
        audit.close();
        const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
        assert.equal(lines.length, 50);
        assert.deepEqual(lines.map(line => JSON.parse(line).executionId), Array.from({ length: 50 }, (_, index) => `exec-${String(index).padStart(16, '0')}`));
    } finally { space.remove(); }
});

test('creates missing parent directories', () => {
    const space = directory();
    try {
        const path = join(space.root, 'deep', 'nested', 'audit.jsonl');
        const audit = new CapabilityAudit(path);
        audit.append({ type: 'deny', reason: 'ok' });
        audit.close();
        assert.ok(statSync(path).isFile());
    } finally { space.remove(); }
});

test('enforces private directory ownership and mode and tightens the file', () => {
    const space = directory();
    try {
        const legacy = join(space.root, 'legacy');
        mkdirSync(legacy, { mode: 0o755 });
        chmodSync(legacy, 0o755);
        assert.throws(() => new CapabilityAudit(join(legacy, 'audit.jsonl')), /mode 0700/);
        const path = join(space.root, 'audit.jsonl');
        writeFileSync(path, '', { mode: 0o644 });
        chmodSync(path, 0o644);
        const audit = new CapabilityAudit(path);
        audit.close();
        assert.equal(statSync(path).mode & 0o777, 0o600);
    } finally { space.remove(); }
});

test('a world-writable parent is refused as an unavailable audit, with its reason', () => {
    const space = directory();
    try {
        const open = join(space.root, 'open');
        mkdirSync(open, { mode: 0o777 });
        chmodSync(open, 0o777);
        // The mode is checked before anything is created: the caller is told where and why, so it can fail closed instead
        // of assuming a log it never got.
        assert.throws(() => new CapabilityAudit(join(open, 'audit.jsonl')),
            (error: CapabilityDenied) => error.code === 'audit-unavailable' && error.message.includes(open) && /mode 0700/.test(error.message));
        assert.equal(existsSync(join(open, 'audit.jsonl')), false);
    } finally { space.remove(); }
});

test('concurrent append from two processes leaves only complete JSON lines', async () => {
    const { spawn } = await import('node:child_process');
    const space = directory();
    const directoryPath = join(space.root, 'state');
    const path = join(directoryPath, 'audit.jsonl');
    const audit = new CapabilityAudit(path, { clock: () => 1 });
    try {
        const script = `
            import { CapabilityAudit } from ${JSON.stringify(new URL('./capability-audit.ts', import.meta.url).href)};
            const audit = new CapabilityAudit(${JSON.stringify(path)}, { clock: () => 1 });
            for (let index = 0; index < 40; index++) audit.append({ type: 'deny', reason: 'child-' + index + '-' + 'x'.repeat(200) });
            audit.close();
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
        const exited = new Promise<number | null>(resolve => child.on('close', resolve));
        for (let index = 0; index < 40; index++) audit.append({ type: 'deny', reason: 'parent-' + index + '-' + 'x'.repeat(200) });
        assert.equal(await exited, 0);
        audit.close();
        const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
        assert.equal(lines.length, 80);
        for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
    } finally { space.remove(); }
});

test('a failed write refuses later appends until its marker lands, and keeps its descriptor until close()', () => {
    const space = directory();
    try {
        const path = join(space.root, 'audit.jsonl');
        const audit = new CapabilityAudit(path, { clock: () => 1 });
        audit.append({ type: 'deny', reason: 'before' });
        const handle = audit as unknown as { fd: number };
        // Replace the write descriptor with a read-only one so the next append fails for real, and its marker cannot be
        // written either. The handle must not close the number, because the number may already belong to somebody else.
        closeSync(handle.fd);
        handle.fd = openSync(path, 'r');
        assert.throws(() => audit.append({ type: 'deny', reason: 'after-failure' }), /unavailable/);
        assert.doesNotThrow(() => fstatSync(handle.fd));
        // Nothing else is appended while the marker is pending: the log may end in half a line. The refused record is not
        // lost either: the marker will carry it.
        assert.throws(() => audit.append({ type: 'deny', reason: 'again' }), /marker cannot be written yet/);
        assert.throws(() => audit.available(), /marker cannot be written yet/);
        // Once the log can be written again the marker lands first, naming the record that was lost, and the handle is
        // usable again: a passing failure does not refuse the rest of the session.
        closeSync(handle.fd);
        handle.fd = openSync(path, 'a');
        assert.doesNotThrow(() => audit.available());
        audit.append({ type: 'deny', reason: 'recovered' });
        audit.close();
        // close() is the only place the descriptor is released, and it is released exactly once.
        assert.throws(() => fstatSync(handle.fd), (error: NodeJS.ErrnoException) => error.code === 'EBADF');
        const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
        assert.deepEqual(lines.map(line => line.reason), ['before', 'audit-write-incomplete', 'recovered']);
        assert.equal(lines[1].dropped.reason, 'after-failure');
        assert.equal(lines[1].refusedCount, 1);
        assert.deepEqual(lines[1].refused.map((record: { reason: string }) => record.reason), ['again']);
    } finally { space.remove(); }
});

