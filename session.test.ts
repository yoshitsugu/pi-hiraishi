import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { validateConfig } from './policy.ts';
import { routeRunnerMessage, SandboxSession } from './session.ts';
import { createOperations } from './tools.ts';

const session = (config: ReturnType<typeof validateConfig>) => new SandboxSession('/tmp', '/tmp/hiraishi-ceiling-config', config, '/tmp');

test('the configured maximum, not the startup mode, bounds network changes', async () => {
  const config = validateConfig({ networkMode: 'off', maxNetworkMode: 'http-get' });
  const active = session(config);
  assert.equal(active.ceilingMode, 'http-get');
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

test('a refusal carried by a result reaches that request only, whatever order the two requests finish in', () => {
  const pending = new Map<number, any>();
  const settled: string[] = [];
  const refusals: Record<number, string[]> = { 1: [], 2: [] };
  for (const id of [1, 2]) {
    pending.set(id, {
      resolve: (message: any) => { settled.push(`resolved ${id} ${message.error ?? 'ok'}`); },
      reject: (error: Error) => { settled.push(`rejected ${id} ${error.message}`); },
      onDenials: (denials: { target: string }[]) => { refusals[id]!.push(...denials.map(denial => denial.target)); },
      cleanup: () => {},
    });
  }
  const state = { pending, processes: new Map<number, number>(), onDenial: () => { throw new Error('a request refusal must not arrive on its own'); } };
  // Request 2 finishes first, with its own refusal; request 1 finishes later, with a different one. Neither takes the
  // other's, and neither depends on when the refusal arrived.
  routeRunnerMessage({ type: 'result', id: 2, exitCode: 0, denials: [{ kind: 'network', target: 'two.example', count: 2 }] }, state);
  routeRunnerMessage({ type: 'result', id: 1, error: 'Tool execution cancelled', denials: [{ kind: 'network', target: 'one.example', count: 1 }] }, state);
  assert.deepEqual(refusals, { 1: ['one.example'], 2: ['two.example'] });
  assert.deepEqual(settled, ['resolved 2 ok', 'rejected 1 Tool execution cancelled'], 'a failed command still reports its refusals');
  assert.equal(pending.size, 0);
});

test('a refusal that belongs to no request is reported on its own and settles nothing', () => {
  const pending = new Map<number, any>();
  const settled: string[] = [];
  pending.set(7, { resolve: () => { settled.push('resolved'); }, reject: () => { settled.push('rejected'); }, cleanup: () => {} });
  const unbound: string[] = [];
  const state = { pending, processes: new Map<number, number>(), onDenial: (denial: { target: string }) => { unbound.push(denial.target); } };
  routeRunnerMessage({ type: 'denial', denial: { kind: 'network-host', target: 'example.com' } }, state);
  assert.deepEqual(unbound, ['example.com']);
  assert.deepEqual(settled, [], 'no request was waiting for it');
  assert.equal(pending.size, 1);
});

test('a bash command hands the refusals of its request to the caller that records them', async () => {
  const seen: { kind: string; target: string; count: number }[][] = [];
  // A session whose request reports what it was refused, the way the runner does when the command ends.
  const fake = {
    cwd: '/tmp', epoch: 1, assertEpoch() {},
    async request(_request: unknown, options: { onDenials?: (denials: { kind: string; target: string; count: number }[]) => void }) {
      options.onDenials?.([{ kind: 'network', target: 'example.com', count: 2 }]);
      return { exitCode: 0, networkDenied: true };
    },
  } as unknown as SandboxSession;
  const operations = createOperations(fake, undefined, () => {}, denials => { seen.push(denials); });
  const result = await operations.bash.exec('curl -sS https://example.com', '/tmp', { onData: () => {}, timeout: 5 });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(seen, [[{ kind: 'network', target: 'example.com', count: 2 }]]);
});

test('a grant joins the session list without replacing the runner', () => {
  const active = session(validateConfig({ networkMode: 'allowlist' }));
  const epoch = active.epoch, now = Date.now();
  active.grantNetwork('listed.invalid', now + 60_000);
  assert.equal(active.epoch, epoch);
  assert.deepEqual(active.activeGrants(now), [{ host: 'listed.invalid', expiresAt: now + 60_000 }]);
  // Reading is the only collection: an expired grant is dropped, and it admits nothing either way.
  assert.deepEqual(active.activeGrants(now + 60_000), []);
  const extended = now + 120_000;
  active.grantNetwork('listed.invalid', extended);
  assert.deepEqual(active.activeGrants(now), [{ host: 'listed.invalid', expiresAt: extended }]);
  // A grant can only carry a destination the network rules would ever admit.
  assert.throws(() => active.grantNetwork('127.0.0.1', extended));
  assert.throws(() => active.grantNetwork('LISTED.invalid', extended));
  // The session only hands over grants that can still admit something; an expiry is decided by the runner's hooks.
  assert.throws(() => active.grantNetwork('expired.invalid', now - 1));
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
