import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { SubagentSandboxes } from './subagent-sandbox.ts';
import { validateConfig } from './policy.ts';
import type { SandboxSession } from './session.ts';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';

const defaults = { networkMode: 'off' as const, readOnly: [], readWrite: [] };
function harness() {
  const parent = { cwd: '/project', configPath: '/config.json', agentDir: '/agent', deniedHosts: () => [], deniedSendHosts: () => [], activeGrants: () => [],
    config: validateConfig({
    networkMode: 'http-all', readOnly: ['/reference'], readWrite: ['/cache'], denyRead: ['/project/.env'], socatPath: '/custom/socat',
  }) } as unknown as SandboxSession;
  const created: SandboxSession[] = [];
  const sandboxes = new SubagentSandboxes((source, config) => {
    const fixture = { cwd: source.cwd, config, status: 'stopped', granted: [] as unknown[],
      grantNetwork(host: string, expiresAt: number, effect: string, by: string) { this.granted.push({ host, expiresAt, effect, by }); },
      async start() { this.status = 'ready'; }, async stop() { this.status = 'stopped'; },
    };
    const child = fixture as unknown as SandboxSession;
    created.push(child);
    return child;
  });
  const observed: SandboxSession[] = [];
  const ctx = { executeTool: async () => {
    observed.push(sandboxes.current(parent));
    await Promise.resolve();
    observed.push(sandboxes.current(parent));
    return { isError: false, result: { content: [], details: {} } };
  } } as unknown as ExtensionToolContext;
  return { parent, sandboxes, created, observed, ctx };
}

test('a child that starts in allowlist mode uses the session destination lists', async () => {
  const h = harness();
  h.parent.config.networkAllow = ['registry.example'];
  h.parent.config.networkDeny = ['tracker.example'];
  await h.sandboxes.open(h.parent, h.ctx, { networkMode: 'allowlist', readOnly: [], readWrite: [] }, new AbortController().signal);
  assert.deepEqual(h.created[0]!.config.networkAllow, ['registry.example']);
  assert.deepEqual(h.created[0]!.config.networkDeny, ['tracker.example']);
});

test('a refusal made while children run reaches each of them, and none that has ended', async () => {
  const h = harness();
  const refused: string[] = [];
  const opened = [];
  for (let index = 0; index < 2; index++) {
    opened.push(await h.sandboxes.open(h.parent, h.ctx, defaults, new AbortController().signal));
    Object.assign(h.created[index]!, { denyNetwork: (host: string) => refused.push(`${index} ${host}`), denyNetworkSend: (host: string) => refused.push(`${index} send ${host}`) });
  }
  h.sandboxes.refuse('host', 'a.example');
  await opened[0]!.close();
  h.sandboxes.refuse('send', 'b.example');
  assert.deepEqual(refused, ['0 a.example', '1 a.example', '1 send b.example']);
});

test('a review child is opened with its workspace read-only; any other child is not', async () => {
  const h = harness();
  await h.sandboxes.open(h.parent, h.ctx, { networkMode: 'off', readOnly: [], readWrite: [], readOnlyWorkspace: true }, new AbortController().signal);
  await h.sandboxes.open(h.parent, h.ctx, { networkMode: 'off', readOnly: [], readWrite: [] }, new AbortController().signal);
  assert.equal(h.created[0]!.config.readOnlyWorkspace, true);
  assert.equal('readOnlyWorkspace' in h.created[1]!.config, false);
});

test('a child inherits the parent destinations and the destinations the parent refused', async () => {
  const h = harness();
  const inherited = Array.from({ length: 40 }, (_, index) => `inherited-${index}.example`);
  const refused = Array.from({ length: 30 }, (_, index) => `refused-${index}.example`);
  h.parent.config.deniedHosts = inherited;
  h.parent.deniedHosts = () => [...refused, 'refused-0.example'];
  h.parent.deniedSendHosts = () => ['send.example'];
  await h.sandboxes.open(h.parent, h.ctx, defaults, new AbortController().signal);
  assert.deepEqual(h.created[0]!.config.deniedHosts, [...inherited, ...refused]);
  assert.deepEqual(h.created[0]!.config.deniedSendHosts, ['send.example']);
});

test('separate children retain denies and know what the parent can write, but do not inherit its grants or leak scope', async () => {
  const h = harness();
  const first = await h.sandboxes.open(h.parent, h.ctx, defaults, new AbortController().signal);
  const grants = { networkMode: 'http-get' as const, readOnly: ['/other'], readWrite: [] };
  const second = await h.sandboxes.open(h.parent, h.ctx, grants, new AbortController().signal);
  assert.deepEqual(h.created[0]!.config, { ...defaults, networkMode: defaults.networkMode, maxNetworkMode: defaults.networkMode, networkAllow: [], networkDeny: [], deniedHosts: [], deniedSendHosts: [], maxReadOnly: [], maxReadWrite: [], parentWriteRoots: ['/cache', '/project'], denyRead: ['/project/.env'], protectedNames: ['.git', '.pi'], socatPath: '/custom/socat' });
  assert.deepEqual(h.created[1]!.config, { ...grants, maxNetworkMode: grants.networkMode, networkAllow: [], networkDeny: [], deniedHosts: [], deniedSendHosts: [], maxReadOnly: [], maxReadWrite: [], parentWriteRoots: ['/cache', '/project'], denyRead: ['/project/.env'], protectedNames: ['.git', '.pi'], socatPath: '/custom/socat' });
  await Promise.all([first.executeTool('read', {}), second.executeTool('read', {})]);
  assert.deepEqual(h.observed, [h.created[0], h.created[1], h.created[0], h.created[1]]);
  assert.equal(h.sandboxes.current(h.parent), h.parent);
  await first.close();
  await assert.rejects(first.executeTool('read', {}), /unavailable/);
  assert.equal(h.created[1]!.status, 'ready');
  await h.sandboxes.stop();
  assert.equal(h.created[1]!.status, 'stopped');
  await second.close();
});

test('child denyRead is unioned and workspace is canonicalized or refused', async () => {
  const root = mkdtempSync('/tmp/hiraishi-child-workspace-');
  const created: { cwd: string; config: any; status: string }[] = [];
  const children = new SubagentSandboxes((source, config, cwd) => {
    const child = { cwd, config, status: 'stopped', async start() { this.status = 'ready'; }, async stop() { this.status = 'stopped'; } };
    created.push(child);
    return child as unknown as SandboxSession;
  });
  try {
    for (const dir of ['project', 'project/sub', 'project/other', 'outside']) mkdirSync(`${root}/${dir}`);
    symlinkSync(`${root}/outside`, `${root}/project/escape`);
    symlinkSync(`${root}/project/sub`, `${root}/project/alias`);
    const parent = { cwd: `${root}/project`, configPath: `${root}/config.json`, agentDir: '/agent', deniedHosts: () => [], deniedSendHosts: () => [], activeGrants: () => [],
      config: validateConfig({ networkMode: 'off', denyRead: [`${root}/project/.env`] }) } as unknown as SandboxSession;
    const ctx = { executeTool: async () => ({ isError: false, result: { content: [], details: {} } }) } as unknown as ExtensionToolContext;
    const child = await children.open(parent, ctx, {
      networkMode: 'off', readOnly: [], readWrite: [],
      denyRead: [`${root}/project/.hidden`], workspace: `${root}/project/alias`,
    }, new AbortController().signal);
    assert.equal(created[0]!.cwd, `${root}/project/sub`);
    assert.deepEqual(new Set(created[0]!.config.denyRead), new Set([`${root}/project/.env`, `${root}/project/.hidden`]));
    assert.equal(created[0]!.config.maxNetworkMode, 'off');
    await child.close();
    for (const workspace of [`${root}/outside`, `${root}/project/escape`, `${root}/project/missing`])
      await assert.rejects(children.open(parent, ctx, { networkMode: 'off', readOnly: [], readWrite: [], workspace }, new AbortController().signal), /Invalid workspace/);
    await assert.rejects(children.open(parent, ctx, { networkMode: 'off', readOnly: [], readWrite: [], denyRead: 'not-an-array' as any }, new AbortController().signal), /expected an array/);
    assert.equal(created.length, 1);
  } finally {
    await children.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('aborted runs stop their sandbox and never restore parent permissions', async () => {
  const h = harness();
  const controller = new AbortController();
  const child = await h.sandboxes.open(h.parent, h.ctx, defaults, controller.signal);
  controller.abort();
  assert.equal(h.created[0]!.status, 'stopped');
  await assert.rejects(child.executeTool('read', {}), /unavailable/);
  await child.close();
  await assert.rejects(h.sandboxes.open(h.parent, h.ctx, defaults, controller.signal), /cancelled/);
  assert.equal(h.created[1]!.status, 'stopped');
});

test('failed startup is cleaned up and failed teardown remains observable', async () => {
  const h = harness();
  const child = { async start() { throw new Error('startup refused'); }, async stop() {} } as unknown as SandboxSession;
  let stopped = 0;
  child.stop = async () => { stopped++; };
  const sandboxes = new SubagentSandboxes(() => child);
  await assert.rejects(sandboxes.open(h.parent, h.ctx, defaults, new AbortController().signal), /startup refused/);
  assert.equal(stopped, 1);
  child.start = async () => {};
  const runtime = await sandboxes.open(h.parent, h.ctx, defaults, new AbortController().signal);
  child.stop = async () => { throw new Error('cleanup failed'); };
  await assert.rejects(runtime.close(), /cleanup failed/);
  // A failed close is reported, not thrown: the caller decides whether it may block what it does next, and the count of
  // the sandboxes that did stop is still what it was.
  const failed = await sandboxes.stop();
  assert.equal(failed.stopped, 0);
  assert.match(String(failed.failure?.message), /cleanup failed/);
  child.stop = async () => {};
  assert.deepEqual(await sandboxes.stop(), { stopped: 1 });
});

test('a subagent child keeps the session protected names and adds only its own network mode', async () => {
  const h = harness();
  const parent = { ...h.parent, config: validateConfig({ protectedNames: ['.git', '.pi', '.hg'] }) } as SandboxSession;
  const child = await h.sandboxes.open(parent, h.ctx, defaults, new AbortController().signal);
  assert.deepEqual(h.created[0]!.config.protectedNames, ['.git', '.pi', '.hg']);
  assert.equal(h.created[0]!.config.networkMode, 'off');
  await child.close();
});

test('a child starts with the caller reads in force, and its caller is known', async () => {
  const h = harness();
  const now = Date.now();
  h.parent.activeGrants = ((at: number) => [
    { host: 'docs.example', expiresAt: now + 600_000, effect: 'get' },
    { host: 'api.example', expiresAt: now + 600_000, effect: 'send' },
    { host: 'soon.example', expiresAt: now + 500, effect: 'get' },
    { host: 'refused.example', expiresAt: now + 600_000, effect: 'get' },
  ].filter(grant => grant.expiresAt > at)) as SandboxSession['activeGrants'];
  // A row for a destination the caller's user refused afterwards outlives the refusal; it must not reopen it in the child.
  h.parent.deniedHosts = () => ['refused.example'];
  await h.sandboxes.open(h.parent, h.ctx, defaults, new AbortController().signal);
  const child = h.created[0]! as unknown as { granted: unknown[] };
  // The send stays the caller's, and a row about to run out is not carried. Extending stays the caller's too.
  assert.deepEqual(child.granted, [{ host: 'docs.example', expiresAt: now + 600_000, effect: 'get', by: 'user' }]);
  assert.equal(h.sandboxes.callerOf(h.created[0]!), h.parent);
  assert.equal(h.sandboxes.callerOf(h.parent), undefined);
});

test('a caller that is off carries no grant to a child, even one approved to use the network', async () => {
  const h = harness();
  (h.parent as { mode: string }).mode = 'off';
  h.parent.activeGrants = (() => [{ host: 'docs.example', expiresAt: Date.now() + 600_000, effect: 'get' }]) as SandboxSession['activeGrants'];
  await h.sandboxes.open(h.parent, h.ctx, { ...defaults, networkMode: 'allowlist' }, new AbortController().signal);
  assert.deepEqual((h.created[0]! as unknown as { granted: unknown[] }).granted, []);
});
