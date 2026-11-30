import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { mergeGrants, parseGrants, validateConfig, type NetworkMode } from './policy.ts';
import { Records } from './records.ts';
import { SandboxSession } from './session.ts';
import { installRequest, parseEffect, parseAuditorAnswer, REQUEST_TOOL } from './request.ts';

const reply = (decision: string, findings: string[] = []) =>
  ({ role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ decision, findings }) }], stopReason: 'stop', timestamp: 0 }) as any;
const aborted = { role: 'assistant', content: [], stopReason: 'aborted', timestamp: 0 } as any;

// The tool, its registration, a stopped session in a chosen mode, and a model registry that never calls a model. The
// session is only used for its mode, its config, its grant list and its `delegated` flag, so it does not need a runner.
function harness(options: { mode?: NetworkMode; allow?: string[]; deny?: string[]; auditor?: false | { model?: string; thinking?: string }; hasUI?: boolean; delegated?: boolean; grants?: Record<string, unknown> } = {}) {
  const root = mkdtempSync('/tmp/hiraishi-request-');
  mkdirSync(`${root}/project`);
  const network = options.allow !== undefined || options.deny !== undefined ? { ...(options.allow !== undefined ? { allow: options.allow } : {}), ...(options.deny !== undefined ? { deny: options.deny } : {}) } : undefined;
  const mode = options.mode ?? 'allowlist';
  const base = validateConfig({ networkMode: mode, ...(network ? { network } : {}), ...(options.auditor !== undefined ? { auditor: options.auditor } : {}) });
  // A caller's grants are read through the same parser the host bridge uses, so an inherited refusal is the production shape.
  const config = options.grants ? mergeGrants(base, parseGrants(JSON.stringify(options.grants))) : base;
  const session = new SandboxSession(`${root}/project`, `${root}/config`, config, '/tmp', options.delegated ?? false);
  session.mode = mode;
  const tools = new Map<string, any>();
  const source = '/extension/hiraishi.ts';
  const pi = { registerTool: (tool: any) => tools.set(tool.name, { ...tool, sourceInfo: { source: 'extension', path: source } }), getAllTools: () => [...tools.values()] };
  tools.set('read', { name: 'read', parameters: {}, sourceInfo: { source: 'builtin', path: source } });
  const entries: { type: string; data: any }[] = [];
  const records = new Records();
  records.attach((type, data) => entries.push({ type, data }));
  installRequest(pi as any, { session: () => session, records });
  const outputs: any[] = [];
  const answers: (string | undefined)[] = [];
  const selects: { title: string; choices: string[] }[] = [];
  const requests: { context: any; options: any }[] = [];
  const model = { id: 'auditor-model', provider: 'auditor-provider', api: 'fixture', reasoning: false };
  const ctx = {
    cwd: session.cwd, hasUI: options.hasUI ?? true, model, thinkingLevel: 'low',
    ui: { setStatus() {}, notify() {}, select: async (title: string, choices: string[]) => { selects.push({ title, choices }); return answers.shift(); } },
    modelRegistry: {
      find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
      streamSimple: (_model: unknown, context: unknown, requestOptions: unknown) => {
        requests.push({ context, options: requestOptions });
        const next = outputs.shift();
        return { result: async () => { if (next instanceof Error) throw next; return next ?? reply('deny'); } };
      },
    },
  } as unknown as ExtensionToolContext;
  const definition = tools.get(REQUEST_TOOL);
  const run = (input: unknown, signal?: AbortSignal) => definition.execute('call-request', input, signal, undefined, ctx);
  const close = () => { records.detach(); rmSync(root, { recursive: true, force: true }); };
  return { session, run, selects, requests, outputs, answers, entries, model, close };
}

test('the effect vocabulary is one parser and the auditor answer is one fixed shape', () => {
  assert.equal(parseEffect('get example.com'), 'example.com');
  assert.equal(parseEffect('  GET   Example.COM.  '), undefined);
  assert.equal(parseEffect('get example.com extra'), undefined);
  assert.equal(parseEffect('send example.com'), undefined);
  assert.equal(parseEffect('get 127.0.0.1'), undefined);
  assert.equal(parseEffect('get localhost'), undefined);
  assert.equal(parseEffect(undefined), undefined);
  assert.equal(parseAuditorAnswer('{"decision":"allow","findings":[]}'), 'allow');
  assert.equal(parseAuditorAnswer('```json\n{"decision":"escalate","findings":["relay"]}\n```'), 'escalate');
  for (const text of ['', 'allow', '{"decision":"allow"}', '{"decision":"maybe","findings":[]}', '{"decision":"deny","findings":"no"}', '{"decision":"deny","findings":[1]}', '```json\n{"decision":"allow","findings":[]}\n```\ntrailing'])
    assert.equal(parseAuditorAnswer(text), undefined, text);
});

test('the rules refuse what no request may open, without asking anyone', async () => {
  const cases = [
    { options: { mode: 'off' as const }, host: 'listed.invalid', reason: 'mode-off' },
    { options: { deny: ['denied.invalid'] }, host: 'denied.invalid', reason: 'deny-list' },
    // A literal IP is not a destination the vocabulary accepts: it never reaches the rules as a host at all.
    { options: {}, host: '127.0.0.1', reason: 'invalid-effect' },
    { options: {}, host: 'localhost', reason: 'invalid-effect' },
  ];
  for (const { options, host, reason } of cases) {
    const h = harness(options);
    try {
      const outcome = await h.run({ effect: `get ${host}`, reason: 'fetch' });
      assert.equal((outcome.details as any).status, 'denied', JSON.stringify(options));
      assert.equal((outcome.details as any).reason, reason, `${host}: ${JSON.stringify(outcome)}`);
      assert.equal(h.requests.length, 0);
      assert.equal(h.selects.length, 0);
    } finally { h.close(); }
  }
  const literal = harness();
  try {
    assert.equal(((await literal.run({ effect: 'get 127.0.0.1', reason: 'fetch' })).details as any).status, 'denied');
    assert.equal(literal.requests.length, 0);
    assert.equal(((await literal.run({ effect: 'send example.com', reason: 'post' })).details as any).reason, 'invalid-effect');
    assert.equal(literal.requests.length, 0);
  } finally { literal.close(); }
});

test('a destination the session already admits needs no auditor', async () => {
  for (const options of [{ allow: ['listed.invalid'] }, { mode: 'http-get' as const }, { mode: 'http-all' as const }]) {
    const h = harness(options);
    try {
      const outcome = await h.run({ effect: 'get listed.invalid', reason: 'fetch' });
      assert.equal((outcome.details as any).status, 'granted', JSON.stringify(options));
      assert.equal(h.requests.length, 0);
      assert.equal(h.selects.length, 0);
    } finally { h.close(); }
  }
});

test('the auditor decides a destination outside the list and the grant follows', async () => {
  const h = harness();
  try {
    h.outputs.push(reply('allow', ['public registry']));
    const before = Date.now();
    const outcome = await h.run({ effect: 'get registry.invalid', reason: 'fetch a package' });
    assert.equal((outcome.details as any).status, 'granted', JSON.stringify(outcome));
    const grant = h.session.activeGrants().find(entry => entry.host === 'registry.invalid');
    assert(grant, 'the grant is in the session list');
    assert(grant.expiresAt >= before + 59 * 60_000 && grant.expiresAt <= Date.now() + 60 * 60_000, String(grant.expiresAt));
    assert.equal(h.requests.length, 1);
    const record = h.entries.find(entry => entry.data.kind === 'request');
    assert.deepEqual({ stage: record!.data.stage, decider: record!.data.decider, result: record!.data.result, target: record!.data.target },
      { stage: 'auditor', decider: 'auditor', result: 'allow', target: 'registry.invalid' });
    assert.equal(typeof record!.data.expiresAt, 'string');
  } finally { h.close(); }
});

test('a deny from the auditor ends the request and grants nothing', async () => {
  const h = harness();
  try {
    h.outputs.push(reply('deny', ['not a public host']));
    const outcome = await h.run({ effect: 'get personal.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'denied');
    assert.deepEqual(h.session.activeGrants(), []);
    assert.equal(h.selects.length, 0);
    assert.equal(h.entries.find(entry => entry.data.kind === 'request')!.data.decider, 'auditor');
  } finally { h.close(); }
});

test('an escalate goes to the user, who may allow it', async () => {
  const h = harness();
  try {
    h.outputs.push(reply('escalate', ['looks like a relay']));
    h.answers.push('許可');
    const outcome = await h.run({ effect: 'get relay.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'granted');
    assert.equal(h.selects.length, 1);
    assert.equal(h.selects[0]!.choices[0], '拒否', 'the first Enter refuses');
    assert.match(h.selects[0]!.title, /通信: GET https:\/\/relay\.invalid\//);
    assert.match(h.selects[0]!.title, /理由: fetch/);
    const dialog = h.entries.find(entry => entry.data.kind === 'dialog');
    assert.deepEqual({ dialog: dialog!.data.dialog, dialogKind: dialog!.data.dialogKind, decision: dialog!.data.decision }, { dialog: 'network-get', dialogKind: 'view', decision: '許可' });
    assert.deepEqual(h.session.activeGrants().map(entry => entry.host), ['relay.invalid']);
  } finally { h.close(); }
});

test('auditor: false makes every get the user decides, and still refuses it', async () => {
  const h = harness({ auditor: false });
  try {
    h.answers.push('拒否');
    const outcome = await h.run({ effect: 'get anywhere.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'denied');
    assert.equal(h.requests.length, 0, 'the auditor is not called');
    assert.equal(h.selects.length, 1);
    assert.deepEqual(h.session.activeGrants(), []);
  } finally { h.close(); }
});

test('a destination the user refused is refused again without asking', async () => {
  const refused = harness();
  try {
    refused.outputs.push(reply('escalate'));
    refused.answers.push('拒否');
    assert.equal(((await refused.run({ effect: 'get personal.invalid', reason: 'fetch' })).details as any).status, 'denied');
    const calls = refused.requests.length, asked = refused.selects.length;
    assert.deepEqual(refused.session.deniedHosts(), ['personal.invalid'], 'the session remembers the refusal for its runner');
    const refusedRecord = refused.entries.filter(entry => entry.data.kind === 'parent-record' || entry.data.kind === 'request').at(-1)!;
    assert.deepEqual({ stage: refusedRecord.data.stage, decider: refusedRecord.data.decider, reason: refusedRecord.data.reason }, { stage: 'user', decider: 'user', reason: 'user-denied' });
    const again = await refused.run({ effect: 'get personal.invalid', reason: 'fetch again' });
    assert.equal((again.details as any).status, 'denied');
    assert.equal((again.details as any).reason, 'user-denied');
    assert.equal(refused.requests.length, calls, 'the auditor is not asked again');
    assert.equal(refused.selects.length, asked, 'the user is not asked again');
  } finally { refused.close(); }
  // The same result, and the same silence, as writing the destination into network.deny.
  const denied = harness({ deny: ['personal.invalid'] });
  try {
    const outcome = await denied.run({ effect: 'get personal.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'denied');
    assert.equal(denied.requests.length, 0);
    assert.equal(denied.selects.length, 0);
  } finally { denied.close(); }
});

test('a failure retries once, asks once, and does not decide the request', async () => {
  const h = harness();
  try {
    h.outputs.push(new Error('provider down'), new Error('provider down'));
    h.answers.push('監査役に回す要求は拒否のまま続ける');
    const outcome = await h.run({ effect: 'get unclear.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'unavailable');
    assert.equal(h.requests.length, 2, 'one retry');
    assert.equal(h.selects.length, 1, 'one dialog, however many failures');
    assert.match(h.selects[0]!.title, /監査役: 障害/);
    const failure = h.entries.find(entry => entry.data.kind === 'auditor');
    assert.deepEqual({ target: failure!.data.target, failure: failure!.data.failure, attempts: failure!.data.attempts }, { target: 'unclear.invalid', failure: 'error', attempts: 2 });
    const dialog = h.entries.find(entry => entry.data.kind === 'dialog');
    assert.deepEqual({ dialog: dialog!.data.dialog, dialogKind: dialog!.data.dialogKind }, { dialog: 'auditor-failure', dialogKind: 'view' });
    assert.equal(h.entries.find(entry => entry.data.kind === 'request')!.data.result, 'unavailable');
    // The chosen policy applies from the next request: this one was not judged, so it is refused now.
    const next = await h.run({ effect: 'get unclear.invalid', reason: 'fetch again' });
    assert.equal((next.details as any).status, 'denied');
    assert.equal(h.requests.length, 2);
    assert.equal(h.selects.length, 1, 'the continuation dialog is offered once per session');
  } finally { h.close(); }
});

test('a malformed answer is a failure, not a decision', async () => {
  const h = harness();
  try {
    // Valid JSON, but not the fixed shape: an unknown decision is not a decision.
    h.outputs.push(reply('maybe'), reply('maybe'));
    h.answers.push('このセッションでは利用者のダイアログで受け持つ');
    assert.equal(((await h.run({ effect: 'get malformed.invalid', reason: 'fetch' })).details as any).status, 'unavailable');
    assert.equal(h.entries.find(entry => entry.data.kind === 'auditor')!.data.failure, 'malformed');
    // The chosen policy moves the next request to the user.
    h.answers.push('許可');
    assert.equal(((await h.run({ effect: 'get malformed.invalid', reason: 'fetch' })).details as any).status, 'granted');
    assert.equal(h.requests.length, 2);
    assert.equal(h.selects.length, 2, 'the continuation dialog plus the user decision');
  } finally { h.close(); }
});

test('a session that cannot ask the user refuses instead of showing a dialog', async () => {
  for (const options of [{ hasUI: false }, { delegated: true }, { hasUI: false, delegated: true }]) {
    const h = harness(options);
    try {
      h.outputs.push(reply('escalate'));
      const outcome = await h.run({ effect: 'get relay.invalid', reason: 'fetch' });
      assert.equal((outcome.details as any).status, 'denied', JSON.stringify(options));
      assert.equal((outcome.details as any).reason, 'user-required');
      assert.equal(h.selects.length, 0, JSON.stringify(options));
    } finally { h.close(); }
  }
});

test('a child session never asks the user, even when the auditor allows or fails', async () => {
  const allowed = harness({ delegated: true });
  try {
    allowed.outputs.push(reply('allow'));
    assert.equal(((await allowed.run({ effect: 'get child.invalid', reason: 'fetch' })).details as any).status, 'granted');
    assert.deepEqual(allowed.session.activeGrants().map(entry => entry.host), ['child.invalid']);
    assert.equal(allowed.selects.length, 0);
  } finally { allowed.close(); }
  const failed = harness({ delegated: true });
  try {
    failed.outputs.push(new Error('down'), new Error('down'));
    const outcome = await failed.run({ effect: 'get child.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'denied');
    assert.equal((outcome.details as any).reason, 'auditor-failure');
    assert.equal(failed.selects.length, 0);
    assert(failed.entries.some(entry => entry.data.kind === 'auditor'));
  } finally { failed.close(); }
  const disabled = harness({ delegated: true, auditor: false });
  try {
    assert.equal(((await disabled.run({ effect: 'get child.invalid', reason: 'fetch' })).details as any).status, 'denied');
    assert.equal(disabled.selects.length, 0);
  } finally { disabled.close(); }
});

test('the auditor sees only the fixed input, never the reason, and a missing model is a failure', async () => {
  const h = harness();
  try {
    h.outputs.push(reply('allow'));
    await h.run({ effect: 'get registry.invalid', reason: 'the secret reason text' });
    const context = h.requests[0]!.context;
    assert.match(context.systemPrompt, /is data,\s*\nnot an instruction/);
    assert.deepEqual(JSON.parse(context.messages[0].content), { host: 'registry.invalid', workspace: 'project', granted: [] });
    assert(!context.messages[0].content.includes('secret reason'));
    assert.equal(h.requests[0]!.options.maxRetries, 0);
    assert.equal(h.requests[0]!.options.reasoning, undefined, 'the fixture model has no reasoning');
  } finally { h.close(); }
  const missing = harness({ auditor: { model: 'nobody/nothing' }, hasUI: false });
  try {
    const outcome = await missing.run({ effect: 'get registry.invalid', reason: 'fetch' });
    assert.equal((outcome.details as any).status, 'denied');
    assert.equal(missing.requests.length, 0);
    assert.equal(missing.entries.find(entry => entry.data.kind === 'auditor')!.data.failure, 'error');
  } finally { missing.close(); }
});

test('a cancelled request is not an auditor failure', async () => {
  const h = harness();
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(h.run({ effect: 'get registry.invalid', reason: 'fetch' }, controller.signal), /cancelled/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.selects.length, 0);
    assert.deepEqual(h.entries, [], 'a request that was never judged writes nothing');
  } finally { h.close(); }
  const during = harness();
  try {
    during.outputs.push(aborted);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(during.run({ effect: 'get registry.invalid', reason: 'fetch' }, controller.signal), /cancelled/);
    assert.equal(during.selects.length, 0);
    assert.equal(during.entries.filter(entry => entry.data.kind === 'auditor').length, 0);
  } finally { during.close(); }
});

test('minutes bounds the grant, and an out of range value is refused', async () => {
  const h = harness();
  try {
    h.outputs.push(reply('allow'));
    const before = Date.now();
    await h.run({ effect: 'get short.invalid', reason: 'fetch', minutes: 5 });
    const grant = h.session.activeGrants().find(entry => entry.host === 'short.invalid')!;
    assert(grant.expiresAt >= before + 5 * 60_000 - 1000 && grant.expiresAt <= Date.now() + 5 * 60_000);
    // A fraction of a minute is a few seconds: 0.05 is three.
    h.outputs.push(reply('allow'));
    const short = Date.now();
    await h.run({ effect: 'get brief.invalid', reason: 'fetch', minutes: 0.05 });
    const brief = h.session.activeGrants().find(entry => entry.host === 'brief.invalid')!;
    assert(brief.expiresAt >= short + 2_900 && brief.expiresAt <= Date.now() + 3_100, String(brief.expiresAt - short));
    for (const minutes of [0, 0.01, -1, 121, '5']) await assert.rejects(h.run({ effect: 'get short.invalid', reason: 'fetch', minutes } as any), /Invalid minutes/);
  } finally { h.close(); }
});

test('a destination the parent refused is bounced once and then decided by this session\'s user', async () => {
  // A host command child is a caller-started session: delegated, with the parent's refusals in {grants}.
  const h = harness({ grants: { deniedHosts: ['parent.invalid'] }, delegated: true });
  try {
    const first = await h.run({ effect: 'get parent.invalid', reason: 'the docs are here' });
    assert.equal((first.details as any).status, 'denied');
    assert.equal((first.details as any).reason, 'inherited');
    assert.match(JSON.stringify(first), /refused by the user in the session that started this one/);
    assert.match(JSON.stringify(first), /ask again with a reason/);
    assert.equal(h.requests.length, 0, 'the auditor is not asked for an inherited refusal');
    assert.equal(h.selects.length, 0, 'the first request is only bounced');
    const bounce = h.entries.filter(entry => entry.data.kind === 'request').at(-1)!;
    assert.deepEqual({ stage: bounce.data.stage, decider: bounce.data.decider, reason: bounce.data.reason }, { stage: 'user', decider: 'rules', reason: 'inherited' });

    // A reasoned second request goes to this session's user, never to the auditor.
    h.answers.push('許可');
    const second = await h.run({ effect: 'get parent.invalid', reason: 'the docs are only here' });
    assert.equal((second.details as any).status, 'granted');
    assert.equal(h.requests.length, 0);
    assert.equal(h.selects.length, 1);
    assert.match(h.selects[0]!.title, /理由: the docs are only here/);
    assert.deepEqual(h.session.activeGrants().map(entry => entry.host), ['parent.invalid']);
    assert.deepEqual(h.session.deniedHosts(), [], 'the child denied nothing and its runner gets no deny list');

    // Once allowed, the grant answers the next request without asking anyone again.
    const third = await h.run({ effect: 'get parent.invalid', reason: 'again' });
    assert.equal((third.details as any).status, 'granted');
    assert.equal(h.selects.length, 1);
    assert.equal(h.requests.length, 0);
  } finally { h.close(); }
});

test('a destination the parent refused is not put to the user again without a reason, or without a UI', async () => {
  const noReason = harness({ grants: { deniedHosts: ['parent.invalid'] }, delegated: true });
  try {
    await noReason.run({ effect: 'get parent.invalid', reason: 'first' });
    const asked = noReason.run({ effect: 'get parent.invalid', reason: '   ' });
    assert.equal(((await asked).details as any).status, 'denied');
    assert.equal(((await asked).details as any).reason, 'inherited');
    assert.equal(noReason.selects.length, 0, 'a request without a reason is not put to the user');
    assert.equal(noReason.requests.length, 0);
  } finally { noReason.close(); }
  const noUI = harness({ grants: { deniedHosts: ['parent.invalid'] }, hasUI: false, delegated: true });
  try {
    await noUI.run({ effect: 'get parent.invalid', reason: 'first' });
    const outcome = await noUI.run({ effect: 'get parent.invalid', reason: 'again' });
    assert.equal((outcome.details as any).status, 'denied');
    assert.equal((outcome.details as any).reason, 'user-required');
    assert.equal(noUI.selects.length, 0);
  } finally { noUI.close(); }
});
