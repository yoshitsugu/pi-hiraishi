import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Records, RECORD_TYPE, recordText, settingsDigest } from './records.ts';

const collector = () => {
  const entries: Record<string, unknown>[] = [];
  const records = new Records();
  records.attach((type, data) => {
    assert.equal(type, RECORD_TYPE);
    entries.push(data);
  });
  return { records, entries };
};

test('a refusal of a call that is not running is written at once, and a running call writes its own when it ends', () => {
  const { records, entries } = collector();
  // Nothing is running: a tool call that was stopped before it started has no later moment that belongs to it.
  records.denial('tool', 'grep', 'not adapted', { tool: 'grep', call: 'call-2' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.tool, 'grep');
  assert.equal(entries[0]!.call, 'call-2');
  assert.equal(entries[0]!.count, 1);
  // An attribution with no call at all is written at once too.
  records.denial('session', 'bash', 'not started');
  assert.equal(entries.length, 2);
  assert.equal(entries[1]!.tool, undefined);
  // A refusal of a call that is running is counted, and written once when the call ends.
  records.enter('call-1', 'bash', 'curl https://example.com');
  records.denial('network', 'https://example.com', 'network mode off');
  records.denial('network', 'https://example.com', 'network mode off');
  records.denial('network', 'https://other.example', 'network mode off');
  assert.equal(entries.length, 2, 'the call writes its refusals when it ends');
  records.leave('call-1');
  const call = entries[2]!;
  assert.equal(call.tool, 'bash');
  assert.equal(call.call, 'call-1');
  assert.equal(call.command, 'curl https://example.com');
  assert.equal(call.count, 3);
  assert.deepEqual(call.items, [
    { denied: 'network', target: 'https://example.com', reason: 'network mode off', count: 2 },
    { denied: 'network', target: 'https://other.example', reason: 'network mode off', count: 1 },
  ]);
});

test('the refusals a request reports are counted and attributed to the call that made it', () => {
  const { records, entries } = collector();
  records.enter('call-9/1', 'hiraishi_subagent');
  records.enter('call-9/1/1', 'bash', 'curl -sS https://example.com');
  // The request itself says what it was refused, so nothing depends on when it arrived.
  records.denials([
    { kind: 'network', target: 'example.com', count: 3, code: 'not-listed' },
    { kind: 'network', target: 'other.example', count: 1, code: 'deny-list' },
  ], { tool: 'bash', call: 'call-9/1/1', command: 'curl -sS https://example.com' });
  assert.equal(entries.length, 0, 'the call writes its refusals when it ends');
  records.leave('call-9/1/1');
  const denial = entries[0]!;
  assert.equal(denial.tool, 'bash');
  assert.equal(denial.call, 'call-9/1/1');
  assert.equal(denial.command, 'curl -sS https://example.com');
  assert.equal(denial.count, 4);
  assert.deepEqual(denial.items, [
    { denied: 'network', target: 'example.com', reason: 'not-listed', count: 3 },
    { denied: 'network', target: 'other.example', reason: 'deny-list', count: 1 },
  ], 'each refusal keeps its own classification: the mode is in the session records');
  records.leave('call-9/1');
});

test('two reasons for the same destination stay two counted items', () => {
  const { records, entries } = collector();
  records.enter('call-1', 'bash', 'curl http://a.example; curl https://a.example');
  records.denials([
    { kind: 'network', target: 'a.example', count: 1, code: 'port' },
    { kind: 'network', target: 'a.example', count: 2, code: 'not-listed' },
  ], { tool: 'bash', call: 'call-1' });
  records.leave('call-1');
  assert.deepEqual(entries[0]!.items, [
    { denied: 'network', target: 'a.example', reason: 'port', count: 1 },
    { denied: 'network', target: 'a.example', reason: 'not-listed', count: 2 },
  ]);
  assert.equal(entries[0]!.count, 3);
});

test('a call that is refused many times is one entry with a count, and the target list is capped', () => {
  const { records, entries } = collector();
  records.enter('call-1', 'bash', 'curl https://example.com');
  for (let index = 0; index < 250; index++) records.denial('network', `https://h${index}.example`, 'network mode off');
  records.leave('call-1');
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.count, 250);
  assert.equal(entries[0]!.targets, 250, 'the kinds of target are counted, not listed');
  assert.equal(entries[0]!.items, undefined);
});

test('two calls running at once leave the refusal unattributed, and a nested call is not a second candidate', () => {
  const { records, entries } = collector();
  records.enter('p', 'hiraishi_subagent');
  records.enter('p/1', 'bash', 'curl https://example.com');
  // The parent is the child's context, not another candidate: the refusal belongs to the running command.
  records.denial('network', 'https://example.com', 'network mode off');
  records.leave('p/1');
  assert.equal(entries[0]!.tool, 'bash');
  assert.equal(entries[0]!.call, 'p/1');
  assert.equal(entries[0]!.command, 'curl https://example.com');
  records.enter('a', 'bash', 'x');
  records.enter('b', 'bash', 'y');
  records.denial('network', 'https://example.com', 'network mode off');
  records.flush();
  assert.equal(entries[1]!.ambiguous, true, 'two unrelated calls running: no attribution');
  assert.equal(entries[1]!.tool, undefined);
});

test('a refusal three levels deep is attributed to the deepest running call, which is the one pi named last', () => {
  const { records, entries } = collector();
  // pi names a nested call `<caller>/<n>`: the subagent call under the root call is `call-9/1`, and the bash it runs
  // inside its own sandbox is `call-9/1/1`.
  records.enter('call-9/1', 'hiraishi_subagent');
  records.enter('call-9/1/1', 'bash', 'curl -sS https://example.com');
  records.denial('network', 'example.com', 'network mode off');
  records.leave('call-9/1/1');
  assert.equal(entries[0]!.tool, 'bash');
  assert.equal(entries[0]!.call, 'call-9/1/1');
  assert.equal(entries[0]!.command, 'curl -sS https://example.com');
  records.flush();
  assert.equal(entries.length, 1, 'the subagent call itself was not refused');
});

test('recorded text loses control characters and long commands are cut, but the command itself stays', () => {
  assert.equal(recordText('a\u001b[31mb\nc'), 'a [31mb c');
  const { records, entries } = collector();
  records.enter('call-1', 'bash', `echo ${'x'.repeat(1000)}`);
  records.denial('network-host', 'example.com', 'refused');
  records.leave('call-1');
  const command = String(entries[0]!.command);
  assert.equal(command.length, 401, 'a long command is kept up to the limit');
  assert.match(command, /…$/);
});

test('dialogs record their kind, the decision and the wait', () => {
  const { records, entries } = collector();
  records.dialog('host-child', '実行', 1234.4);
  records.dialog('subagent', 'none', -5);
  records.dialog('network-get', '拒否', 2, 'read');
  assert.equal(entries[0]!.kind, 'dialog');
  assert.equal(entries[0]!.dialog, 'host-child');
  assert.equal(entries[0]!.waitMs, 1234);
  assert.equal(entries[0]!.dialogKind, 'view', 'a dialog nobody marked is one the user reads a destination for');
  assert.equal(entries[1]!.waitMs, 0);
  assert.equal(entries[2]!.dialogKind, 'read');
});

test('the session start and end records carry the mode, so "ended while off" can be counted', () => {
  const { records, entries } = collector();
  records.session('start', 'http-get', 'http-all');
  records.session('end', 'off', 'http-all');
  assert.deepEqual(entries.map(entry => [entry.phase, entry.mode, entry.ceiling]), [['start', 'http-get', 'http-all'], ['end', 'off', 'http-all']]);
});

test('the settings record is a digest of the configuration file, so only an edit to the file changes it', () => {
  const { records, entries } = collector();
  records.settings('{"networkMode":"off"}\n');
  records.settings('{"networkMode":"off"}\n');
  records.settings('{"networkMode":"http-get"}\n');
  assert.equal(entries[0]!.kind, 'settings');
  assert.equal(entries[0]!.digest, entries[1]!.digest);
  assert.notEqual(entries[0]!.digest, entries[2]!.digest);
  assert.equal(String(entries[0]!.digest).length, 16);
  assert.equal(JSON.stringify(entries).includes('networkMode'), false, 'nothing of the file is stored but its digest');
  assert.equal(settingsDigest('a'), settingsDigest('a'));
});

test('a failing sink never breaks the operation it describes', () => {
  const records = new Records();
  records.attach(() => { throw new Error('disk full'); });
  assert.doesNotThrow(() => records.denial('tool', 'grep', 'not adapted'));
});

test('attribution from a caller is normalized like the rest: no control characters and a bounded command', () => {
  const { records, entries } = collector();
  records.enter('call-1', 'bash', `curl -H 'X: y' ${'z'.repeat(900)}`);
  records.denial('session', 'bash', 'not started', { tool: 'bash\u001b[31m', call: 'call\n9', command: `curl -H 'X: y' ${'z'.repeat(900)}` });
  records.flush();
  assert.equal(entries[0]!.tool, 'bash [31m');
  assert.equal(entries[0]!.call, 'call 9');
  assert.equal(String(entries[0]!.command).length, 401, 'the command is cut to the same limit as a tracked one');
});

test('attribution survives a call without an id or a command, because not every tool call has them', () => {
  const { records, entries } = collector();
  assert.doesNotThrow(() => records.enter(undefined, 'bash', 'curl https://example.com'));
  assert.doesNotThrow(() => records.leave(undefined));
  // A tool call with no id is not tracked, so a refusal that happens then is simply unattributed.
  records.denial('session', 'bash', 'not started');
  records.flush();
  assert.equal(entries[0]!.tool, undefined);
  records.denial('session', 'bash', 'not started', { tool: 'bash' });
  records.flush();
  assert.equal(entries[1]!.tool, 'bash');
  assert.equal(entries[1]!.call, undefined);
  assert.equal(entries[1]!.command, undefined);
  const stored = JSON.stringify(entries);
  assert.equal(stored.includes('undefined'), false);
  assert.equal(stored.includes('null'), false);
});

test('a refusal is read by what it says, whatever order the records were written in', () => {
  const { records, entries } = collector();
  // The child command is refused, and the subagent that ran it stops because of the refusal: two records, and the one
  // about the subagent is written after the one about the command.
  records.enter('call-9/1', 'hiraishi_subagent');
  records.enter('call-9/1/1', 'bash', 'curl -sS https://example.com');
  records.denials([{ kind: 'network', target: 'example.com', count: 1, code: 'not-listed' }], { tool: 'bash', call: 'call-9/1/1', command: 'curl -sS https://example.com' });
  records.leave('call-9/1/1');
  records.denial('subagent', 'bash', 'blocked');
  records.leave('call-9/1');
  const denials = entries.filter(entry => entry.kind === 'denial');
  const of = (tool: string) => denials.filter(entry => entry.tool === tool);
  assert.equal(of('bash').length, 1);
  assert.equal(of('bash')[0]!.command, 'curl -sS https://example.com');
  assert.equal((of('bash')[0]!.items as { target: string }[])[0]!.target, 'example.com');
  assert.equal(of('hiraishi_subagent').length, 1, 'the subagent that stopped is its own record');
  // The last record is the subagent's, which is exactly why a refusal is never read by position.
  assert.equal(denials.at(-1)!.tool, 'hiraishi_subagent');
});

test('an extension and a quota add are their own records, carrying the decision and the numbers', () => {
  const { records, entries } = collector();
  records.extend('pkg.invalid', { stage: 'auditor', decider: 'auditor', result: 'allow', reason: 'auditor', minutes: 30, expiresAt: Date.UTC(2026, 10, 30, 12), extensions: 2 });
  records.quota('project', { stage: 'user', decider: 'user', result: 'deny', reason: 'quota-denied', requested: 3, added: 0, limit: 20 });
  assert.equal(entries.length, 2);
  const extend = entries[0]!;
  assert.deepEqual(Object.fromEntries(Object.entries(extend).filter(([key]) => key !== 'at')), {
    kind: 'extend', target: 'pkg.invalid', stage: 'auditor', decider: 'auditor', result: 'allow', reason: 'auditor',
    minutes: 30, expiresAt: '2026-11-30T12:00:00.000Z', extensions: 2,
  });
  assert.equal(typeof extend.at, 'string');
  const quota = entries[1]!;
  assert.deepEqual(Object.fromEntries(Object.entries(quota).filter(([key]) => key !== 'at')), {
    kind: 'quota', target: 'project', stage: 'user', decider: 'user', result: 'deny', reason: 'quota-denied',
    requested: 3, added: 0, limit: 20,
  });
});
