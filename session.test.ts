import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { validateConfig } from './policy.ts';
import { routeRunnerMessage, SandboxSession, startFailure } from './session.ts';
import { attachRefusalNotes, createOperations } from './tools.ts';
import { createBashToolDefinition } from '@earendil-works/pi-coding-agent';
import type { DenialCount } from './protocol.ts';

const session = (config: ReturnType<typeof validateConfig>) => new SandboxSession('/tmp', '/tmp/hiraishi-ceiling-config', config, '/tmp');

test('the configured maximum, not the startup mode, bounds network changes', async () => {
  const config = validateConfig({ networkMode: 'off', maxNetworkMode: 'http-get' });
  const active = session(config);
  assert.equal(active.ceilingMode, 'http-get');
  assert.deepEqual(active.network, { mode: 'off', max: 'http-get' });
  await assert.rejects(active.changeMode('http-all'), /exceeds this session's ceiling/);
  await assert.rejects(active.changeMode('http-get'), /Sandbox is not started/);
});

test('defaults keep the human able to raise the network mode', async () => {
  const active = session(validateConfig({ networkMode: 'off' }));
  assert.equal(active.ceilingMode, 'http-all');
  await assert.rejects(active.changeMode('http-all'), /Sandbox is not started/);
});

test('a session refuses a cwd that does not resolve to itself', async () => {
  const root = mkdtempSync('/tmp/hiraishi-cwd-');
  try {
    mkdirSync(`${root}/project`);
    symlinkSync(`${root}/project`, `${root}/alias`);
    const linked = new SandboxSession(`${root}/alias`, `${root}/config`, validateConfig({ networkMode: 'off' }), '/tmp');
    await assert.rejects(linked.start(), /does not resolve to itself/);
    assert.equal(linked.status, 'failed');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a session does not start with a socat that an agent can replace, and names what a missing program was not looked up in', async () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-session-'));
  try {
    for (const dir of ['project', 'tools']) mkdirSync(`${root}/${dir}`);
    writeFileSync(`${root}/tools/socat`, '#!/bin/sh\n', { mode: 0o755 });
    const session = new SandboxSession(`${root}/project`, `${root}/config.json`, validateConfig({ maxReadWrite: [`${root}/tools`], socatPath: `${root}/tools/socat` }));
    await assert.rejects(session.start(), error => (error as Error).message.includes(`socatPath ${root}/tools/socat goes through ${root}/tools, which an agent can write`));
    await session.stop();
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.match(startFailure('ripgrep (rg) not found', ['/w/bin']), /^ripgrep \(rg\) not found\. PATH was used without "\/w\/bin".*installed outside/);
  assert.equal(startFailure('ripgrep (rg) not found', []), 'ripgrep (rg) not found');
  assert.equal(startFailure('Grant overlaps', ['/w/bin']), 'Grant overlaps');
});

test('the files a session keeps for itself are never opened, whatever holds them', () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-private-'));
  try {
    mkdirSync(`${root}/around/own/home`, { recursive: true });
    const active = session(validateConfig({}));
    (active as unknown as { directory: string }).directory = `${root}/around/own`;
    for (const path of ['around', 'around/own', 'around/own/home']) assert.deepEqual(active.readVerdict(`${root}/${path}`), { allow: false, code: 'read-protected' }, path);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a refusal carried by a result reaches that request only, whatever order the two requests finish in', () => {
  const pending = new Map<number, any>();
  const settled: string[] = [];
  const refusals: Record<number, string[]> = { 1: [], 2: [] };
  for (const id of [1, 2]) {
    pending.set(id, {
      resolve: (message: any) => { settled.push(`resolved ${id} ${message.error ?? 'ok'}`); },
      reject: (error: Error) => { settled.push(`rejected ${id} ${error.message}`); },
      onDenials: (denials: { target: string }[]) => { refusals[id]!.push(...denials.map(denial => denial.target)); },
      unattributed: [],
      cleanup: () => {},
    });
  }
  const state = { pending, processes: new Map<number, number>(), onDenial: () => { throw new Error('a request refusal must not arrive on its own'); } };
  // Request 2 finishes first, with its own refusal; request 1 finishes later, with a different one. Neither takes the
  // other's, and neither depends on when the refusal arrived.
  routeRunnerMessage({ type: 'result', id: 2, exitCode: 0, denials: [{ kind: 'network', target: 'two.example', count: 2, code: 'not-listed' }] }, state);
  routeRunnerMessage({ type: 'result', id: 1, error: 'Tool execution cancelled', denials: [{ kind: 'network', target: 'one.example', count: 1, code: 'deny-list' }] }, state);
  assert.deepEqual(refusals, { 1: ['one.example'], 2: ['two.example'] });
  assert.deepEqual(settled.slice(0, 1), ['resolved 2 ok']);
  assert.match(settled[1]!, /^rejected 1 Tool execution cancelled\n\[Hiraishi: network access was refused/);
  assert.match(settled[1]!, /one\.example: on network\.deny\./, 'a failed command still reports its refusals');
  assert.equal(pending.size, 0);
});

test('a refusal that belongs to no request is reported on its own and settles nothing', () => {
  const pending = new Map<number, any>();
  const settled: string[] = [];
  pending.set(7, { resolve: () => { settled.push('resolved'); }, reject: () => { settled.push('rejected'); }, unattributed: new Map(), cleanup: () => {} });
  const unbound: string[] = [];
  const state = { pending, processes: new Map<number, number>(), onDenial: (denial: { target: string }) => { unbound.push(denial.target); } };
  routeRunnerMessage({ type: 'denial', denial: { kind: 'network-host', target: 'example.com', code: 'not-listed' } }, state);
  assert.deepEqual(unbound, ['example.com']);
  assert.deepEqual(settled, [], 'no request was waiting for it');
  assert.equal(pending.size, 1);
});

test('a bash command hands the refusals of its request to the caller that records them', async () => {
  const seen: DenialCount[][] = [];
  // A session whose request reports what it was refused, the way the runner does when the command ends.
  const fake = {
    cwd: '/tmp', epoch: 1, assertEpoch() {}, activeReads: () => [], stopped: () => false, activeGrants: () => [],
    async request(_request: unknown, options: { onDenials?: (denials: DenialCount[]) => void }) {
      options.onDenials?.([{ kind: 'network', target: 'example.com', count: 2, code: 'not-listed' }]);
      return { exitCode: 0, networkDenied: true };
    },
  } as unknown as SandboxSession;
  const operations = createOperations(fake, undefined, () => {}, denials => { seen.push(denials); });
  const result = await operations.bash.exec('curl -sS https://example.com', '/tmp', { onData: () => {}, timeout: 5 });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(seen, [[{ kind: 'network', target: 'example.com', count: 2, code: 'not-listed' }]]);
});

test('a refusal that belonged to no command reaches every command running at the time, counted', () => {
  const pending = new Map<number, any>();
  const settled: number[] = [];
  const fresh = (id: number) => ({ resolve: () => { settled.push(id); }, reject: () => {}, unattributed: new Map(), cleanup: () => {} });
  for (const id of [1, 2]) pending.set(id, fresh(id));
  const recorded: string[] = [];
  const state = { pending, processes: new Map<number, number>(), onDenial: (denial: { target: string }) => { recorded.push(denial.target); } };
  const refusal = { kind: 'network' as const, target: 'shared.example', code: 'deny-list' as const };
  routeRunnerMessage({ type: 'denial', denial: refusal }, state);
  routeRunnerMessage({ type: 'denial', denial: refusal }, state);
  const counted = [{ ...refusal, count: 2 }];
  assert.deepEqual([...pending.get(1).unattributed.values()], counted);
  assert.deepEqual([...pending.get(2).unattributed.values()], counted, 'both commands were running, so both are told, counted');
  assert.deepEqual(recorded, ['shared.example', 'shared.example'], 'and each refusal is recorded');
  assert.deepEqual(settled, [], 'a refusal settles nothing');
  pending.set(3, fresh(3));
  routeRunnerMessage({ type: 'denial', denial: refusal }, state);
  assert.equal(pending.get(3).unattributed.size, 1, 'a command that started after the refusal is not told');
});

test('a bash result lists the destinations it was refused and the grant that ends soon', async () => {
  const output: string[] = [];
  const fake = {
    cwd: '/tmp', epoch: 1, delegated: false, assertEpoch() {},
    activeReads: () => [], stopped: () => false, activeGrants: () => [{ host: 'registry.example', expiresAt: Date.now() + 12 * 60_000, effect: 'get' }],
    async request() {
      return { exitCode: 0, networkDenied: true, denials: [{ kind: 'network', target: 'paste.example', count: 2, code: 'not-listed' }],
        unattributed: [{ kind: 'network', target: 'shared.example', code: 'user-denied' }] };
    },
  };
  const operations = createOperations(fake as unknown as SandboxSession);
  const result = await operations.bash.exec('curl -sS https://paste.example', '/tmp', { onData: data => { output.push(data.toString()); }, timeout: 5 });
  assert.equal(result.exitCode, 0);
  const text = output.join('');
  assert.match(text, /paste\.example: not in the allow list\. The host can be added to network\.allow in the configuration/);
  assert.match(text, /paste\.example.*\(2 refusals\)/);
  assert.match(text, /\[attribution unknown\] shared\.example: refused by the user in this session\./);
  assert.match(text, /Do not repeat the same request unchanged/);
  assert.match(text, /the grant for registry\.example \(get\) ends in 12 minutes/);
  assert.doesNotMatch(text, /When sandbox network access is denied/, 'the per-destination lines carry the routes, so the general guidance is not repeated');
});

test('a refusal with no classification falls back to the general guidance', async () => {
  const output: string[] = [];
  const fake = {
    cwd: '/tmp', epoch: 1, delegated: false, assertEpoch() {},
    activeReads: () => [], stopped: () => false, activeGrants: () => [],
    async request() { return { exitCode: 1, networkDenied: true }; },
  };
  await createOperations(fake as unknown as SandboxSession).bash.exec('curl -sS https://x.example', '/tmp', { onData: data => { output.push(data.toString()); }, timeout: 5 });
  assert.match(output.join(''), /When sandbox network access is denied/);
});

test('a bash call that fails still reports the grant that ends soon, and a delegated result says who decides', async () => {
  const output: string[] = [];
  const failing = {
    cwd: '/tmp', epoch: 1, delegated: true, assertEpoch() {},
    activeReads: () => [], stopped: () => false, activeGrants: () => [{ host: 'registry.example', expiresAt: Date.now() + 30_000, effect: 'get' }],
    async request() { throw new Error('Tool execution cancelled\n[Hiraishi: network access was refused while this tool was running.]'); },
  };
  // pi's shell tool discards the streamed output when the call fails, so the line has to be in the error message.
  await assert.rejects(createOperations(failing as unknown as SandboxSession).bash.exec('sleep 600', '/tmp', { onData: data => { output.push(data.toString()); }, timeout: 5 }),
    /Tool execution cancelled[\s\S]*the grant for registry\.example \(get\) ends in 1 minute\./, 'a timed-out command still warns before the next connection');
  assert.equal(output.join(''), '', 'nothing is streamed for the failed call');
  const delegated = {
    cwd: '/tmp', epoch: 1, delegated: true, assertEpoch() {}, activeReads: () => [], stopped: () => false, activeGrants: () => [],
    async request() { return { exitCode: 0, networkDenied: true, denials: [{ kind: 'network', target: 'x.example', code: 'not-listed' }] }; },
  };
  const shared: string[] = [];
  await createOperations(delegated as unknown as SandboxSession).bash.exec('curl https://x.example', '/tmp', { onData: data => { shared.push(data.toString()); }, timeout: 5 });
  assert.match(shared.join(''), /If this session has hiraishi_request, ask it for the destination there: the auditor decides a get, and a send is a user's decision \(a subagent returns it to the caller\); otherwise return the blocked operation and the permission it needs to the caller\./);
});

test('a bash result carries the refusals that belonged to no command even when the command was admitted', async () => {
  const output: string[] = [];
  const fake = {
    cwd: '/tmp', epoch: 1, delegated: false, assertEpoch() {}, activeReads: () => [], stopped: () => false, activeGrants: () => [],
    async request() { return { exitCode: 0, unattributed: [{ kind: 'network', target: 'shared.example', code: 'deny-list' }] }; },
  };
  const result = await createOperations(fake as unknown as SandboxSession).bash.exec('true', '/tmp', { onData: data => { output.push(data.toString()); }, timeout: 5 });
  assert.equal(result.exitCode, 0);
  assert.match(output.join(''), /\[attribution unknown\] shared\.example: on network\.deny\./);
});

test('the shell tool the model runs keeps the grant warning in the message it throws', async () => {
  const fake = {
    cwd: '/tmp', epoch: 1, delegated: false, assertEpoch() {},
    activeReads: () => [], stopped: () => false, activeGrants: () => [{ host: 'registry.example', expiresAt: Date.now() + 10 * 60_000, effect: 'get' }],
    async request() { throw new Error('Tool execution cancelled or timed out'); },
  };
  const shell = createBashToolDefinition('/tmp', { operations: createOperations(fake as unknown as SandboxSession).bash, exposeSessionEnvironment: false });
  await assert.rejects(shell.execute('call-1', { command: 'sleep 600' }, undefined, undefined, { cwd: '/tmp' } as any),
    /Tool execution cancelled[\s\S]*the grant for registry\.example \(get\) ends in 10 minutes\./);
});

test('an error result in a child session ends with the line that sends the work to the caller', () => {
  const pending = new Map<number, any>();
  let message = '';
  pending.set(1, { resolve: () => {}, reject: (error: Error) => { message = error.message; },
    unattributed: new Map([['k', { kind: 'network', target: 'x.example', code: 'not-listed', count: 1 }]]), cleanup: () => {} });
  routeRunnerMessage({ type: 'result', id: 1, error: 'Tool execution cancelled' }, { pending, processes: new Map<number, number>(), delegated: true });
  assert.match(message, /x\.example: not in the allow list/);
  assert.match(message, /If this session has hiraishi_request, ask it for the destination there: the auditor decides a get, and a send is a user's decision \(a subagent returns it to the caller\); otherwise return the blocked operation and the permission it needs to the caller\./);
});

test('a tool result takes the refusals that belonged to no command at the end of its content', () => {
  const result = { content: [{ type: 'text' as const, text: 'file body' }], details: { status: 'ok' } };
  const noted = attachRefusalNotes(result, '[Hiraishi: refused]');
  assert.deepEqual(noted.content, [{ type: 'text', text: 'file body' }, { type: 'text', text: '[Hiraishi: refused]' }]);
  assert.deepEqual(noted.details, result.details);
  assert.equal(attachRefusalNotes(result, ''), result);
});

test('a file tool keeps the refusals that belonged to no command for the wrapper to append', async () => {
  const fake = {
    cwd: '/tmp', epoch: 1, delegated: false, assertEpoch() {},
    async request() { return { data: Buffer.from('contents').toString('base64'), unattributed: [{ kind: 'network', target: 'shared.example', code: 'deny-list' }] }; },
  };
  const operations = createOperations(fake as unknown as SandboxSession);
  assert.equal((await operations.read.readFile('/tmp/a')).toString(), 'contents');
  assert.match(operations.refusalNotes(), /\[attribution unknown\] shared\.example: on network\.deny\./);
  assert.equal(createOperations(fake as unknown as SandboxSession).refusalNotes(), '', 'a call that saw no refusal adds nothing');
});

test('a grant joins the session list without replacing the runner', () => {
  const active = session(validateConfig({ networkMode: 'allowlist' }));
  const epoch = active.epoch, now = Date.now();
  active.grantNetwork('listed.invalid', now + 60_000, 'get', 'auditor');
  assert.equal(active.epoch, epoch);
  assert.deepEqual(active.activeGrants(now), [{ host: 'listed.invalid', expiresAt: now + 60_000, effect: 'get' }]);
  // The origin is the host's own: the row that travels to the runner does not carry it.
  assert.equal(active.grantFor('listed.invalid', 'get')!.by, 'auditor');
  // Reading is the only collection: an expired grant is dropped, and it admits nothing either way.
  assert.deepEqual(active.activeGrants(now + 60_000), []);
  const extended = now + 120_000;
  active.grantNetwork('listed.invalid', extended, 'get', 'auditor');
  // One row per destination and effect: a send grant must not shorten the get grant it shares the host with.
  active.grantNetwork('listed.invalid', now + 180_000, 'send', 'auditor');
  assert.deepEqual(active.activeGrants(now).map(entry => [entry.effect, entry.expiresAt]).sort(),
    [['get', extended], ['send', now + 180_000]]);
  active.grantNetwork('listed.invalid', extended, 'send', 'auditor');
  assert.deepEqual(active.activeGrants(now).map(entry => [entry.effect, entry.expiresAt]).sort(),
    [['get', extended], ['send', extended]], 'the same effect replaces only its own row');
  // A grant can only carry a destination the network rules would ever admit.
  assert.throws(() => active.grantNetwork('127.0.0.1', extended, 'get', 'auditor'));
  assert.throws(() => active.grantNetwork('LISTED.invalid', extended, 'get', 'auditor'));
  // The origin is part of the row: a row nobody decided cannot be stored.
  assert.throws(() => active.grantNetwork('listed.invalid', extended, 'get', 'nobody' as never));
  // The session only hands over grants that can still admit something; an expiry is decided by the runner's hooks.
  assert.throws(() => active.grantNetwork('expired.invalid', now - 1, 'get', 'auditor'));
});

test('a refusal to send and a refusal of the destination are kept apart', () => {
  const active = session(validateConfig({ networkMode: 'allowlist' }));
  active.denyNetworkSend('send.invalid');
  active.denyNetwork('all.invalid');
  assert.deepEqual(active.deniedHosts(), ['all.invalid']);
  assert.deepEqual(active.deniedSendHosts(), ['send.invalid']);
  active.denyNetworkSend('send.invalid');
  assert.deepEqual(active.deniedSendHosts(), ['send.invalid'], 'asking again changes nothing');
  assert.throws(() => active.denyNetworkSend('127.0.0.1'));
  // A destination refused whole is also closed for sending, whatever the send list says.
  active.denyNetwork('send.invalid');
  assert.deepEqual(active.deniedHosts().sort(), ['all.invalid', 'send.invalid']);
});

test('the grant warning names the effect, so two grants for one host are told apart', async () => {
  let stopped = false;
  const output: string[] = [];
  const fake = {
    cwd: '/tmp', epoch: 1, delegated: false, assertEpoch() {}, stopped: () => stopped,
    activeReads: () => [{ path: '/srv/docs', expiresAt: Date.now() + 2 * 60_000 }],
    activeGrants: () => [{ host: 'h.example', expiresAt: Date.now() + 9 * 60_000, effect: 'get' },
      { host: 'h.example', expiresAt: Date.now() + 3 * 60_000, effect: 'send' }],
    async request() { return { exitCode: 0 }; },
  };
  await createOperations(fake as unknown as SandboxSession).bash.exec('true', '/tmp', { onData: data => { output.push(data.toString()); }, timeout: 5 });
  assert.match(output.join(''), /grants end soon: h\.example \(get\) in 9 minutes, h\.example \(send\) in 3 minutes, "\/srv\/docs" \(read\) in 2 minutes\./);
  output.length = 0;
  stopped = true;
  await createOperations(fake as unknown as SandboxSession).bash.exec('true', '/tmp', { onData: data => { output.push(data.toString()); }, timeout: 5 });
  assert.doesNotMatch(output.join(''), /srv/, 'a read grant that a stop suspends is not offered');
});

test('a destination the user refused is remembered and handed to the live runner without a restart', () => {
  const active = session(validateConfig({ networkMode: 'http-all' }));
  const epoch = active.epoch;
  active.denyNetwork('refused.invalid');
  assert.equal(active.epoch, epoch);
  assert.deepEqual(active.deniedHosts(), ['refused.invalid']);
  // Asking again changes nothing; the runner refuses it in every mode, so there is no expiry to reset.
  active.denyNetwork('refused.invalid');
  assert.deepEqual(active.deniedHosts(), ['refused.invalid']);
  assert.throws(() => active.denyNetwork('127.0.0.1'));
  assert.throws(() => active.denyNetwork('Refused.invalid'));
});

test('a grant row that has run out is still there, so an extension can start from its own expiry', async () => {
  const active = session(validateConfig({ networkMode: 'allowlist' }));
  active.grantNetwork('row.invalid', Date.now() + 30, 'get', 'auditor');
  assert.deepEqual(active.activeGrants().map(grant => grant.host), ['row.invalid']);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(active.activeGrants(), []);
  assert.equal(active.grantFor('row.invalid', 'get')?.host, 'row.invalid');
  assert.equal(active.grantFor('row.invalid', 'send'), undefined);
});
