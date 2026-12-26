import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { HELD_LIMIT, heldCode, HeldRequests, parseHeldDecision, parseHeldRequest, type HeldDecision, type HeldPeer, type HeldRequest } from './held.ts';
import { Records } from './records.ts';
import { connectRoute, ROUTE_VERSION, RouteServer, type RouteConnection } from './route.ts';
import { connect as connectSocket } from 'node:net';

const asked = (host = 'upload.invalid', effect: 'get' | 'send' = 'send', reason = 'post it') => ({ effect, host, minutes: 60, reason }) satisfies HeldRequest;
const hostOf = (request: HeldRequest) => request.effect === 'read' ? undefined : request.host;
const waitFor = async (predicate: () => boolean, message: string) => {
  for (let attempt = 0; attempt < 300 && !predicate(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert(predicate(), message);
};

/** One session's held requests. `outcome` is what running the rules says; `decided` lists what was run. */
function held(options: { worker?: boolean; toParent?: () => RouteConnection | undefined; server?: () => RouteServer; newCode?: () => string } = {}) {
  const entries: any[] = [];
  const records = new Records();
  records.attach((_type, data) => entries.push(data));
  let made = 0;
  const state = { outcome: { outcome: 'granted' } as HeldDecision, stopped: false, onDecide: () => {}, decided: [] as [HeldRequest, boolean][], notices: [] as string[], entries, changes: 0 };
  const requests: HeldRequests = new HeldRequests({
    records, worker: () => options.worker ?? false, newCode: options.newCode ?? (() => `k${++made}`), toParent: options.toParent ?? (() => undefined),
    toWorker: (peer, id, allow) => options.server?.().decide(peer, id, allow),
    stopped: () => state.stopped,
    decide: (request, allow) => { state.decided.push([request, allow]); state.onDecide(); return allow ? state.outcome : { outcome: 'denied' }; },
    redact: text => options.server?.().redact(text) ?? text,
    notify: text => { state.notices.push(text); }, changed: () => { state.changes++; },
  });
  return Object.assign(state, { requests });
}
const outcomes = (entries: any[]) => entries.filter(entry => entry.kind === 'held').map(entry => entry.outcome);

test('a held request is announced, listed with its code, and leaves the list when it is decided', () => {
  const h = held();
  assert.deepEqual(h.requests.lines(), []);
  assert.equal(h.requests.hold(asked('upload.invalid', 'send', 'line one\nline two\u202e')), true);
  assert.equal(h.requests.count, 1);
  assert.deepEqual(h.notices, ['Hiraishi: 時間切れの要求を保留にしました。k1: send https://upload.invalid/(60分、すべてのメソッド。リモートを変えうる)。許可: /hiraishi allow k1、拒否: /hiraishi deny k1']);
  assert.deepEqual(h.requests.lines(Date.now() + 5 * 60_000 + 1000), ['保留: 1 件(許可: /hiraishi allow <符号>、拒否: /hiraishi deny <符号>)',
    '- k1: send https://upload.invalid/(60分、すべてのメソッド。リモートを変えうる)、5分前、理由: line one line two']);
  assert.equal(h.requests.answer('k1', true), undefined);
  assert.deepEqual(h.decided, [[asked('upload.invalid', 'send', 'line one line two'), true]]);
  assert.match(h.notices.at(-1)!, /保留 k1 を許可しました/);
  assert.equal(h.requests.count, 0);
  assert.deepEqual(outcomes(h.entries), ['held', 'granted']);
  assert.equal(new Set(h.entries.map(entry => entry.id)).size, 1);
  assert.match(h.requests.answer('k1', true)!, /今は保留がありません/, 'a decided code decides nothing again');
  assert.equal(h.decided.length, 1);
});

test('an answer that cannot take effect yet keeps the request, and the rules end it', () => {
  const h = held();
  h.requests.hold(asked());
  for (const outcome of ['stopped', 'not-ready'] as const) {
    h.outcome = { outcome };
    assert.equal(h.requests.answer('k1', true), undefined);
    assert.match(h.notices.at(-1)!, /保留 k1 は残っています/, outcome);
    assert.equal(h.requests.count, 1, outcome);
  }
  h.outcome = { outcome: 'open' };
  h.requests.answer('k1', true);
  assert.match(h.notices.at(-1)!, /保留 k1 の宛先は、.*すでに通ります。新しい付与は作っていません/);
  h.requests.hold(asked());
  h.outcome = { outcome: 'rules', code: 'deny-list' };
  h.requests.answer('k2', true);
  assert.match(h.notices.at(-1)!, /許可できません.*deny-list/);
  assert.equal(h.requests.count, 0);
  h.requests.hold(asked());
  h.requests.answer('k3', false);
  assert.match(h.notices.at(-1)!, /保留 k3 を拒否しました.*への送信/);
  assert.deepEqual(outcomes(h.entries), ['held', 'open', 'held', 'rules', 'held', 'denied']);
});

test('only a code of the list decides, and the message names the codes that are there', () => {
  const h = held();
  h.requests.hold(asked('a.invalid'));
  h.requests.hold(asked('b.invalid'));
  for (const argument of ['', 'k3', '1', 'k', 'k1 k2', 'K1', 'a.invalid', 'ｋ１']) assert.match(h.requests.answer(argument, true)!, /符号を指定してください: \/hiraishi allow <符号>\(今の保留: k1、k2\)/, argument);
  assert.equal(h.decided.length, 0);
});

test('a code is four characters that are not read as one another, and does not follow the one before it', () => {
  const codes = Array.from({ length: 2000 }, heldCode);
  for (const code of codes) assert.match(code, /^[2-9a-hjkmnp-z]{4}$/);
  // 2000 random codes of 923521 repeat about twice.
  assert(new Set(codes).size > 1900);
  // Every place takes every character. A counter, which starts over with pi, would leave the first places as they are.
  for (let place = 0; place < 4; place++) assert.equal(new Set(codes.map(code => code[place])).size, 31, `place ${place}`);
});

test('a code that a held request has is not given to another', () => {
  const codes = ['aaaa', 'aaaa', 'bbbb', 'bbbb', 'aaaa', 'cccc', 'cccc', 'dddd', 'dddd', 'eeee'];
  const h = held({ newCode: () => codes.shift()! });
  for (const host of ['a.invalid', 'b.invalid', 'c.invalid']) h.requests.hold(asked(host));
  // Nor to one of a worker, or the other way round.
  h.requests.receive({ name: 'fix', cwd: '/w' }, randomUUID(), asked('d.invalid'));
  h.requests.hold(asked('e.invalid'));
  h.requests.answer('bbbb', true);
  assert.deepEqual(h.decided.map(([request]) => hostOf(request)), ['b.invalid']);
  assert.match(h.requests.answer('bbbb', true)!, /今の保留: aaaa、cccc、dddd、eeee/);
});

test('asking for the same effect again replaces the request under a new code', () => {
  const h = held();
  h.requests.hold(asked('a.invalid'));
  h.requests.hold({ ...asked('a.invalid'), minutes: 5 });
  h.requests.hold(asked('a.invalid', 'get'));
  assert.match(h.requests.answer('k1', true)!, /今の保留: k2、k3/);
  assert.equal(h.decided.length, 0);
});

test('a send over the ceiling of its session says so, as its dialog did', () => {
  const h = held();
  h.requests.hold({ effect: 'send', host: 'upload.invalid', minutes: 60, reason: 'post it', ceiling: 'allowlist' });
  assert.match(h.notices[0]!, /すべてのメソッド。リモートを変えうる、このセッションの上限 allowlist を超える\)/);
  assert.match(h.requests.lines()[1]!, /リモートを変えうる、このセッションの上限 allowlist を超える\)/);
});

test('a read is announced with its whole path spelled out, and every outcome names the directory', () => {
  const h = held();
  const request: HeldRequest = { effect: 'read', path: '/srv/docs\u202e  x', minutes: 5, reason: 'the notes' };
  const shown = String.raw`read "/srv/docs\u{202e}\u{20} x"(5分、中のファイルとフォルダをすべて読める。書き込みはできない)`;
  h.requests.hold(request);
  assert(h.notices[0]!.includes(`k1: ${shown}`), h.notices[0]);
  h.requests.hold({ ...request, path: '/srv/other' });
  assert.equal(h.requests.count, 2, 'another directory is another request');
  h.requests.hold(request);
  assert.equal(h.requests.count, 2, 'the same directory asked again takes the place of the first');
  h.outcome = { outcome: 'open' };
  h.requests.answer('k2', true);
  assert.match(h.notices.at(-1)!, /保留 k2 のフォルダは、すでに読めます。新しい付与は作っていません/);
  h.requests.answer('k3', false);
  assert.match(h.notices.at(-1)!, /このあとも "\/srv\/docs.* の読み取り を拒否し続けます/);
  assert.deepEqual(h.entries.filter(entry => entry.outcome === 'denied').map(entry => [entry.effect, entry.target]), [['read', '/srv/docs x']]);
});

test('a decision that throws leaves the request where it was', () => {
  const h = held();
  h.requests.hold(asked());
  h.onDecide = () => { throw new Error('broken'); };
  assert.throws(() => h.requests.answer('k1', true), /broken/);
  assert.equal(h.requests.count, 1);
  h.onDecide = () => {};
  h.requests.answer('k1', true);
  assert.equal(h.requests.count, 0);
});

test('a request that settles others while it is decided is still the one reported', () => {
  const h = held();
  h.requests.hold(asked('a.invalid', 'get'));
  h.requests.hold(asked('a.invalid', 'send'));
  h.onDecide = () => h.requests.settle(request => hostOf(request) === 'a.invalid');
  h.requests.answer('k2', true);
  assert.equal(h.requests.count, 0);
  assert.deepEqual(outcomes(h.entries), ['held', 'held', 'dropped', 'granted']);
});

test('a session holds only so many requests, and the one after them ends as refused', () => {
  const h = held();
  for (let index = 0; index < HELD_LIMIT; index++) assert.equal(h.requests.hold(asked(`h${index}.invalid`)), true);
  assert.equal(h.requests.hold(asked('more.invalid')), false);
  assert.equal(h.requests.hold(asked('h0.invalid')), true, 'one of them asked again takes its own place');
  assert.equal(h.requests.count, HELD_LIMIT);
});

test('a line from the route is read only in the exact shape', () => {
  assert.deepEqual(parseHeldRequest(asked()), asked());
  assert.deepEqual(parseHeldRequest({ ...asked(), ceiling: 'allowlist' }), { ...asked(), ceiling: 'allowlist' });
  const read = { effect: 'read', path: '/srv/docs', minutes: 60, reason: 'read it' };
  assert.deepEqual(parseHeldRequest(read), read);
  for (const change of [{ path: 'srv' }, { path: 1 }, { path: undefined }, { path: `/${'x'.repeat(4096)}` }, { host: 'a.invalid' }, { ceiling: 'off' }, { minutes: 121 }, { effect: 'get' }])
    assert.equal(parseHeldRequest({ ...read, ...change }), undefined, JSON.stringify(change).slice(0, 80));
  for (const change of [{ effect: 'define' }, { host: 'UPLOAD.invalid' }, { host: '127.0.0.1' }, { host: 1 }, { minutes: 0 }, { minutes: 121 }, { minutes: Infinity }, { reason: 'x'.repeat(302) }, { reason: undefined }, { ceiling: 'all' }, { effect: 'get', ceiling: 'off' }, { path: '/srv' }, { extra: 1 }])
    assert.equal(parseHeldRequest({ ...asked(), ...change }), undefined, JSON.stringify(change));
  assert.deepEqual(parseHeldDecision({ outcome: 'rules', code: 'deny-list' }), { outcome: 'rules', code: 'deny-list' });
  assert.deepEqual(parseHeldDecision({ outcome: 'rules', code: 'read-changed' }), { outcome: 'rules', code: 'read-changed' });
  for (const value of [undefined, { outcome: 'rules' }, { outcome: 'rules', code: 'toString' }, { outcome: 'granted', code: 'deny-list' }, { outcome: 'allow' }, { outcome: 'granted', extra: 1 }])
    assert.equal(parseHeldDecision(value), undefined, JSON.stringify(value));
});

/** A parent and one worker on a real route. */
async function pair() {
  let connection: RouteConnection | undefined;
  let disconnected = false;
  const server: RouteServer = new RouteServer({
    onHold: (peer, id, request) => parent.requests.receive(peer, id, request),
    onRelease: (peer, id) => parent.requests.released(peer, id),
    onDecided: (peer, id, decision) => parent.requests.decided(peer, id, decision),
    onDisconnect: (_name, peer) => { if (peer) parent.requests.removePeer(peer); },
  });
  const parent = held({ server: () => server });
  const worker = held({ worker: true, toParent: () => connection });
  server.setState({ off: false, stops: 0, pending: false, instructions: { items: [], omitted: 0 }, hasUI: true });
  const address = (await server.issue('fix', '/work'))!;
  const opened = await connectRoute(address, {
    onState: () => {}, onDecide: (id, allow) => worker.requests.receiveAnswer(id, allow), onDisconnect: () => { disconnected = true; },
  });
  assert(opened);
  connection = opened.connection;
  return { parent, worker, server, token: address.token, connection, disconnected: () => disconnected, close: () => { connection!.close(); server.close(); } };
}

test('a worker request is listed and decided by the parent, while the worker runs the rules', async () => {
  const h = await pair();
  try {
    assert.equal(h.worker.requests.hold(asked('upload.invalid', 'send', `token ${h.token}`)), true);
    await waitFor(() => h.parent.requests.count === 1, 'the parent lists it');
    assert.deepEqual(h.worker.notices, [], 'the worker shows no notice of its own');
    assert.match(h.parent.notices[0]!, /k1: send https:\/\/upload\.invalid\/\(60分、すべてのメソッド。リモートを変えうる、作業者 fix\("\/work"\)\)/);
    assert(!h.parent.requests.lines().join('\n').includes(h.token), 'a token never reaches the screen');
    assert.match(h.worker.requests.lines()[0]!, /保留: 1 件\(親の画面で決める\)/);

    assert.match(h.worker.requests.answer('k1', true)!, /親の画面で決めてください/);
    assert.equal(h.worker.decided.length, 0, 'whatever types into the worker decides nothing');
    assert.equal(h.worker.entries.at(-1)!.kind, 'denial');

    h.worker.outcome = { outcome: 'stopped' };
    assert.equal(h.parent.requests.answer('k1', true), undefined);
    assert.match(h.parent.requests.answer('k1', true)!, /返事を待っています/);
    await waitFor(() => h.parent.notices.length === 2, 'the reply');
    assert.match(h.parent.notices[1]!, /残っています。親と作業者の両方で \/hiraishi on/);

    // The parent knows its own off, so an allow does not depend on whether the worker has heard of it.
    h.worker.outcome = { outcome: 'granted' };
    h.parent.stopped = true;
    h.parent.requests.answer('k1', true);
    assert.match(h.parent.notices[2]!, /残っています。親と作業者の両方で/);
    h.parent.stopped = false;
    h.parent.requests.answer('k1', true);
    await waitFor(() => h.parent.requests.count === 0, 'the row is gone');
    assert.equal(h.worker.requests.count, 0);
    assert.equal(h.parent.decided.length, 0, 'the parent runs no rule for a worker');
    assert.deepEqual(h.worker.decided.map(([, allow]) => allow), [true, true]);
    const ids = (entries: any[]) => [...new Set(entries.filter(entry => entry.kind === 'held').map(entry => entry.id))];
    assert.deepEqual(ids(h.parent.entries), ids(h.worker.entries));
    assert.deepEqual(outcomes(h.parent.entries), ['held', 'granted']);
    assert(h.parent.entries.filter(entry => entry.kind === 'held').every(entry => entry.worker === 'fix'));
    assert.equal(h.disconnected(), false);
  } finally { h.close(); }
});

test('a worker that takes its request back while the answer is on its way decides nothing', async () => {
  const h = await pair();
  try {
    h.worker.requests.hold(asked());
    await waitFor(() => h.parent.requests.count === 1, 'the parent lists it');
    // Both sides write before either reads: the answer and the withdrawal cross on the wire.
    h.parent.requests.answer('k1', true);
    h.worker.requests.settle(() => true);
    await waitFor(() => h.parent.requests.count === 0, 'the row is gone');
    assert.match(h.parent.notices.at(-1)!, /先に取り下げました/);
    h.worker.requests.hold(asked('next.invalid'));
    await waitFor(() => h.parent.requests.count === 1, 'the route still works');
    assert.equal(h.worker.decided.length, 0);
    assert.equal(h.disconnected(), false);
  } finally { h.close(); }
});

test('a worker may hold as many as the limit, and a line out of order changes nothing', async () => {
  const h = await pair();
  try {
    for (let index = 0; index < HELD_LIMIT; index++) assert.equal(h.worker.requests.hold(asked(`h${index}.invalid`)), true);
    h.worker.requests.hold(asked('h0.invalid'));
    await waitFor(() => h.parent.notices.length === HELD_LIMIT + 1, 'every request');
    assert.equal(h.parent.requests.count, HELD_LIMIT);
    // A release of something unknown, and a reply to an answer the user never gave.
    h.connection.release(randomUUID());
    const id = h.worker.entries.filter(entry => entry.outcome === 'held').at(-1)!.id;
    h.connection.decided(id, { outcome: 'stopped' });
    h.worker.requests.settle(request => hostOf(request) === 'h1.invalid');
    await waitFor(() => h.parent.requests.count === HELD_LIMIT - 1, 'the route still works');
    assert.equal(h.parent.notices.length, HELD_LIMIT + 1, 'no answer is reported that nobody gave');
    assert.equal(h.disconnected(), false);
  } finally { h.close(); }
});

test('a worker that sends more than the limit, or one id twice, loses its connection', async () => {
  for (const twice of [true, false]) {
    const h = await pair();
    try {
      const id = randomUUID();
      for (let index = 0; index <= HELD_LIMIT; index++) h.connection.hold(twice ? id : randomUUID(), asked(`h${index}.invalid`));
      await waitFor(() => h.disconnected(), 'the connection ended');
      await waitFor(() => h.parent.requests.count === 0, 'its rows went with it');
      assert.equal(h.parent.entries.filter(entry => entry.outcome === 'held').length, twice ? 1 : HELD_LIMIT);
    } finally { h.close(); }
  }
});

test("a token in a request's reason is hidden before the reason is cut, also in the session that asked", () => {
  const token = 'ab'.repeat(32);
  const h = held({ server: () => ({ redact: (text: string) => text.replaceAll(token, '[redacted]') }) as RouteServer });
  h.requests.hold(asked('a.invalid', 'send', `${'x'.repeat(280)}${token}`));
  assert.match(h.requests.lines()[1]!, /x\[redacted\]$/);
});

test('a worker directory that only looks like another is shown apart', () => {
  const h = held();
  h.requests.receive({ name: 'fix', cwd: '/work/app\u200b' }, randomUUID(), asked());
  assert(h.notices[0]!.includes('作業者 fix("/work/app\\\\u{200b}")'), h.notices[0]);
});

test('a failure while a held line is read ends that connection, not pi', async () => {
  const h = await pair();
  try {
    h.worker.requests.hold(asked());
    await waitFor(() => h.parent.requests.count === 1, 'the parent lists it');
    h.worker.onDecide = () => { throw new Error('broken'); };
    h.parent.requests.answer('k1', true);
    await waitFor(() => h.parent.requests.count === 0, 'the connection ended');
    assert(h.disconnected());
  } finally { h.close(); }
  const server = new RouteServer({ onHold: () => { throw new Error('broken'); } });
  try {
    const address = (await server.issue('fix', '/'))!;
    let gone = false;
    const opened = await connectRoute(address, { onState: () => {}, onDisconnect: () => { gone = true; } });
    opened!.connection.hold(randomUUID(), asked());
    await waitFor(() => gone, 'the connection ended');
  } finally { server.close(); }
});

test('the requests of a worker end with its connection', async () => {
  const h = await pair();
  try {
    h.parent.requests.hold(asked('own.invalid'));
    h.worker.requests.hold(asked());
    await waitFor(() => h.parent.requests.count === 2, 'the parent lists both');
    h.connection.close();
    await waitFor(() => h.parent.requests.count === 1, 'the worker row is gone');
    assert.match(h.parent.notices.at(-1)!, /作業者 fix との接続が切れたので、保留 k2 は消えました/);
    assert.match(h.parent.requests.lines()[1]!, /own\.invalid/, "the parent's own request stays");
    assert.equal(h.worker.requests.hold(asked('late.invalid')), false, 'a request that cannot be handed over is not held');
    assert.equal(h.worker.requests.count, 1);
  } finally { h.close(); }
});

test('a held line out of shape ends only that connection', async () => {
  const id = randomUUID();
  const hold = { type: 'hold', id, request: asked() };
  const decided = { type: 'decided', id, decision: { outcome: 'granted' } };
  const cases: Record<string, unknown[]> = {
    'a request with an unknown field': [{ ...hold, extra: 1 }],
    'an id that is not a UUID': [{ ...hold, id: '1' }],
    'an effect that is never held': [{ ...hold, request: { ...asked(), effect: 'run' } }],
    'a release without an id': [{ type: 'release' }],
    'a decision out of shape': [hold, { ...decided, decision: { outcome: 'allow' } }],
  };
  const server = new RouteServer({ onHold: () => true });
  try {
    for (const [name, lines] of Object.entries(cases)) {
      const address = (await server.issue(name, '/'))!;
      const socket = connectSocket(address.socket);
      socket.on('error', () => {});
      const closed = new Promise<boolean>(resolve => { socket.once('close', () => resolve(true)); setTimeout(() => resolve(false), 2000).unref(); });
      socket.write(`${[{ type: 'hello', v: ROUTE_VERSION, token: address.token }, ...lines].map(line => JSON.stringify(line)).join('\n')}\n`);
      socket.resume();
      assert.equal(await closed, true, `${name}: the connection stayed open`);
    }
  } finally { server.close(); }
});
