import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processGroupStartTimes, processStartTicks, processStat } from './capability-proc.ts';

// /proc/<pid>/stat puts the command name in parentheses, and the name itself may contain one. Only the last ')' ends
// it, so a parser that uses the first one reads every later field from the wrong offset.
test('reads the numeric fields after the last parenthesis of the command name', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hiraishi-proc-'));
    try {
        const executable = join(directory, 'x)y');
        symlinkSync('/bin/sleep', executable);
        const child = spawn(executable, ['30'], { stdio: 'ignore' });
        try {
            const pid = child.pid!;
            await new Promise(resolve => setTimeout(resolve, 150));
            const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
            const last = text.lastIndexOf(')');
            const first = text.indexOf(')');
            assert.notEqual(first, last);
            const fields = text.slice(last + 2).trim().split(/\s+/);
            assert.equal(processStartTicks(pid), Number(fields[19]));
            // Parsing from the first ')' would produce a different start time, which is what a pid-reuse check compares.
            const wrong = text.slice(first + 2).trim().split(/\s+/);
            assert.notEqual(Number(wrong[19]), Number(fields[19]));
            // Members are reported as start times: an entry whose start time is at or after the leader's identifies it.
            const group = processStat(process.pid).groupId;
            const members = processGroupStartTimes(group);
            assert.equal(members.includes(processStartTicks(process.pid)), true);
            assert.equal(members.includes(processStartTicks(pid)), true);
        } finally { child.kill('SIGKILL'); }
    } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('one liveness predicate: alive, dead, or unknown, and only dead is proof', async () => {
    const { identityName, instanceIdPattern, instanceOwner, liveness, newInstanceId, ownIdentity, parseIdentityName } = await import('./capability-proc.ts');
    const own = ownIdentity();
    const ticks = processStartTicks(process.pid);
    assert.equal(own.pid, process.pid);
    assert.equal(own.startTicks, ticks);
    assert.match(String(own.scope), /^[0-9a-f]{16}$/);
    assert.equal(liveness(own), 'alive');
    // A pid that exists with another start time belongs to a different process.
    assert.equal(liveness({ ...own, startTicks: ticks + 1 }), 'dead');
    // A live pid without a recorded start time cannot be tied to the process in the file: unknown, never dead.
    assert.equal(liveness({ pid: process.pid, scope: own.scope }), 'unknown');
    // A pid is only meaningful in the PID namespace, boot and host it came from: a record from another scope, or one
    // without a scope, proves nothing -- not even when no such pid runs here.
    assert.equal(liveness({ pid: 999_999, startTicks: 1, scope: '0'.repeat(16) }), 'unknown');
    assert.equal(liveness({ pid: 999_999, startTicks: 1 }), 'unknown');
    assert.equal(liveness({ ...own, scope: '0'.repeat(16) }), 'unknown');
    // An unusable record is unknown as well, so no caller may reclaim a directory because of it.
    assert.equal(liveness({ pid: process.pid, startTicks: -1, scope: own.scope }), 'unknown');
    assert.equal(liveness({ pid: 0 }), 'unknown');
    assert.equal(liveness(undefined), 'unknown');
    // An instance id names the process (pid, start time and scope) and adds a random suffix, so a reused pid cannot
    // name the same directory and the name alone says whose state it is.
    const first = newInstanceId();
    const second = newInstanceId();
    assert.match(first, instanceIdPattern);
    assert.equal(first.startsWith(`${identityName(own)}-`), true);
    assert.notEqual(first, second);
    assert.deepEqual(instanceOwner(first), own);
    assert.equal(instanceOwner('not-an-instance'), undefined);
    assert.deepEqual(parseIdentityName(`${process.pid}-x-x`), { pid: process.pid });
});

// A process in another time namespace reads every start time shifted by its boot-time offset, so its scope must differ:
// otherwise it would read a live process's start time as a different one and call it dead.
test('another time namespace is another scope', async () => {
    const { processScope } = await import('./capability-proc.ts');
    const { spawnSync } = await import('node:child_process');
    const script = `import { processScope } from ${JSON.stringify(new URL('./capability-proc.ts', import.meta.url).href)}; process.stdout.write(String(processScope()));`;
    const probe = spawnSync('/usr/bin/unshare', ['-rT', '--boottime', '100000', process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8' });
    if (probe.status !== 0) { assert.ok(true, `time namespaces are unavailable: ${probe.stderr}`); return; }
    assert.match(probe.stdout, /^[0-9a-f]{16}$/);
    assert.notEqual(probe.stdout, processScope());
    // The same process outside a new time namespace has the same scope.
    const same = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(same.stdout, processScope());
});
