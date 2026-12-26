import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { connect as connectSocket, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { connectRoute, ROUTE_VERSION, RouteServer, FIRST_STATE_TIMEOUT_MS, HELLO_TIMEOUT_MS, ROUTE_LINE_BYTES, type RouteState } from './route.ts';
import { DIALOG_CHOICE_CHARACTERS, DIALOG_CHOICE_LIMIT, DIALOG_PENDING_LIMIT, DIALOG_TITLE_BYTES, type RemoteDialog } from './dialogs.ts';
import { SCRIPT_BYTES } from './operations.ts';

const empty = { items: [], omitted: 0 };
const state = (off: boolean, text = '', stops = off ? 1 : 0, pending = false): RouteState => ({ off, hasUI: true, stops, pending, instructions: text ? { items: [{ text, at: new Date(0).toISOString() }], omitted: 0 } : empty });

const here = fileURLToPath(new URL('./route.ts', import.meta.url));
// Run a script in a fresh process and report its exit code and stdout, whatever the code.
const run = (source: string) => new Promise<{ code: number | null; stdout: string }>((resolve) => {
  execFile(process.execPath, ['--input-type=module', '-e', source], { timeout: 20000 }, (error, stdout) => {
    const code = error ? (typeof (error as unknown as { code: unknown }).code === 'number' ? (error as unknown as { code: number }).code : null) : 0;
    resolve({ code, stdout: String(stdout) });
  });
});

// Issue a token, asserting the route was created (these tests use a tmpdir that accepts one).
const issue = async (server: RouteServer, name = 'fix', connected?: () => void) => {
  const address = await server.issue(name, '/', connected);
  assert(address, 'the route was created');
  return address;
};

// A raw client for the server tests: it collects what arrives and tells when the connection closed.
const raw = (path: string) => {
  const socket = connectSocket(path);
  const chunks: Buffer[] = [];
  socket.on('data', chunk => chunks.push(chunk));
  socket.on('error', () => {});
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  return { socket, text: () => Buffer.concat(chunks).toString('utf8'), closed };
}

const jsonLines = (text: string) => {
  const end = text.lastIndexOf('\n');
  return end < 0 ? [] : text.slice(0, end).split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
};

const waitFor = async (predicate: () => boolean, message: string) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert(predicate(), message);
};

const connectedRaw = async (address: { socket: string; token: string }) => {
  const client = raw(address.socket);
  client.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
  await once(client.socket, 'data');
  return client;
};
const settlesWithin = async <T>(promise: Promise<T>, ms = 2000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out waiting for a result')), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
};
const askLine = (id: string, question: Record<string, unknown> = {}) => JSON.stringify({
  type: 'ask', id, dialog: 'network-get', title: 'question', choices: ['拒否', '許可'], ...question,
});

// Wait for a socket to close, bounded: a connection that stays open fails the assertion instead of hanging the test.
const closesWithin = (socket: Socket, ms = 2000): Promise<boolean> => new Promise(resolve => {
  const onClose = () => { clearTimeout(timer); resolve(true); };
  const timer = setTimeout(() => { socket.off('close', onClose); resolve(false); }, ms);
  socket.once('close', onClose);
});

test('the server refuses bad connections and revoking a start preserves a child that already connected', async () => {
  const server = new RouteServer();
  const address = await issue(server);
  const revokedAddress = await issue(server, 'revoked');
  try {
    // An unknown token: the connection is dropped with nothing sent back.
    const stranger = raw(address.socket);
    stranger.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: '0'.repeat(64) })}\n`);
    await stranger.closed;
    assert.equal(stranger.text(), '');
    // A first line that is not a hello, and a hello with an extra key, are dropped the same way.
    for (const line of [JSON.stringify({ type: 'state', v: ROUTE_VERSION, off: false, hasUI: true, stops: 0 }), JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token, extra: 1 }), 'not json']) {
      const wrong = raw(address.socket);
      wrong.socket.write(`${line}\n`);
      await wrong.closed;
      assert.equal(wrong.text(), '', line);
    }
    // A known token connects and receives the state; a second connection with the same token is refused while the
    // first is still up.
    const first = raw(address.socket);
    first.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await once(first.socket, 'data');
    assert.match(first.text(), /^\{"type":"state","v":2,"off":false,/);
    const second = raw(address.socket);
    second.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await second.closed;
    assert.equal(second.text(), '');
    // A connection that never says hello is dropped after the hello timeout.
    const silent = raw(address.socket);
    const started = Date.now();
    await silent.closed;
    assert.equal(silent.text(), '');
    assert(Date.now() - started >= HELLO_TIMEOUT_MS - 500, 'the silent connection was dropped at the hello timeout');
    // A failed start command must not cut a child that already connected and may still need the parent's off.
    server.revoke(address.token);
    // The row and the state received below prove the connection stayed open; destroyed is not synchronous evidence.
    assert.equal(server.children().find(child => child.name === 'fix')?.status, 'connected');
    const received = jsonLines(first.text()).length;
    server.setState(state(false, 'still connected', 0));
    for (let attempt = 0; attempt < 200 && jsonLines(first.text()).length === received; attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(jsonLines(first.text()).at(-1).instructions.items[0].text, 'still connected');
    first.socket.destroy();
    await first.closed;
    // A token that never connected is still revoked when its start fails.
    server.revoke(revokedAddress.token);
    const revoked = raw(address.socket);
    revoked.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: revokedAddress.token })}\n`);
    await revoked.closed;
    assert.equal(revoked.text(), '');
  } finally { server.close(); }
});

test('every new off count is recorded as sent on a connection', async () => {
  const sent: string[] = [];
  const server = new RouteServer({ onOffSent: name => sent.push(name) });
  const address = await issue(server);
  try {
    const client = raw(address.socket);
    client.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await once(client.socket, 'data');
    server.setState(state(true, '', 1));
    await waitFor(() => sent.length === 1, 'the first off write completed');
    server.setState(state(true, '', 2));
    await waitFor(() => sent.length === 2, 'the second off write completed');
    assert.deepEqual(sent, ['fix', 'fix'], 'a repeated off with a new count is recorded again');
    server.setState(state(true, 'instructions only', 2));
    await waitFor(() => jsonLines(client.text()).some(line => line.instructions.items[0]?.text === 'instructions only'), 'the instructions-only write arrived');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, ['fix', 'fix'], 'the same off count is not recorded again');
    server.setState(state(false, '', 2));
    server.setState(state(true, '', 3));
    await waitFor(() => sent.length === 3, 'the third off write completed');
    assert.deepEqual(sent, ['fix', 'fix', 'fix']);
    client.socket.destroy();
    await client.closed;
  } finally { server.close(); }
});

test('a line after the hello and a line over 256 KiB end the connection, on both sides', async () => {
  const server = new RouteServer();
  const address = await issue(server);
  const chattyAddress = await issue(server, 'chatty');
  const otherAddress = await issue(server, 'other');
  try {
    // A second hello in the same chunk as the first: after hello, any line from the child is a protocol violation,
    // even one that a fresh connection would be accepted for. The second hello names a different, unconnected token,
    // so without the after-hello check it would be accepted and answered.
    const same = raw(chattyAddress.socket);
    same.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: chattyAddress.token })}\n${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: otherAddress.token })}\n`);
    assert.equal(await closesWithin(same.socket), true, 'a line in the same chunk as the hello ends the connection');
    const sameResponses = jsonLines(same.text());
    assert.equal(sameResponses.length, 1, 'only the first state was sent');
    assert.equal(sameResponses[0].type, 'state');
    // A line sent after the state was received ends the connection too. The token reconnects once the server has seen
    // the previous close.
    for (let attempt = 0; attempt < 200 && server.children().find(child => child.name === 'chatty')?.status === 'connected'; attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
    const later = raw(chattyAddress.socket);
    later.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: chattyAddress.token })}\n`);
    await once(later.socket, 'data');
    later.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: otherAddress.token })}\n`);
    assert.equal(await closesWithin(later.socket), true, 'a line after the state ends the connection');
    const laterResponses = jsonLines(later.text());
    assert.equal(laterResponses.length, 1, 'no second state was sent');
    assert.equal(laterResponses[0].type, 'state');
    // A hello padded with spaces inside the JSON — which JSON allows — over the line limit is dropped unread; the
    // same hello under the limit is accepted, so the limit is what decides, not the padding.
    const pad = (token: string, extra: number) => {
      const hello = JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token });
      return `${hello.slice(0, -1)}${' '.repeat(extra)}}\n`;
    };
    const over = raw(address.socket);
    over.socket.write(pad(address.token, ROUTE_LINE_BYTES));
    assert.equal(await closesWithin(over.socket), true, 'an over-limit hello ends the connection');
    assert.equal(over.text(), '', 'nothing was answered');
    const under = raw(address.socket);
    under.socket.write(pad(address.token, 16));
    await once(under.socket, 'data');
    assert.match(under.text(), /^\{"type":"state"/, 'an under-limit padded hello is accepted');
    under.socket.destroy();
  } finally { server.close(); }
  // The client side: a state padded over the line limit is broken, and the route is absent.
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'fat.sock');
  const fat = createServer(socket => {
    socket.once('data', () => {
      const line = JSON.stringify({ type: 'state', v: ROUTE_VERSION, off: false, hasUI: true, stops: 0, pending: false, instructions: { items: [], omitted: 0 } });
      socket.write(`${line.slice(0, -1)}${' '.repeat(ROUTE_LINE_BYTES)}}\n`);
    });
  });
  fat.unref();
  fat.listen(path);
  await once(fat, 'listening');
  try {
    const opened = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => {} });
    assert.equal(opened, undefined, 'an over-limit state means no route');
  } finally { fat.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('a token connects again after its previous connection closed, and a closed server takes no one', async () => {
  const server = new RouteServer();
  const address = await issue(server);
  try {
    const first = raw(address.socket);
    first.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await once(first.socket, 'data');
    first.socket.destroy();
    await once(first.socket, 'close');
    // The same token is accepted again: the child's /reload and /new reconnect with it.
    const again = raw(address.socket);
    again.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await once(again.socket, 'data');
    assert.match(again.text(), /^\{"type":"state"/);
    again.socket.destroy();
    await once(again.socket, 'close');
    // The children the server knows are listed with their connection state; the server sees the close after the client.
    for (let attempt = 0; attempt < 200 && server.children()[0]!.status === 'connected'; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(server.children(), [{ name: 'fix', status: 'disconnected' }]);
  } finally { server.close(); }
  // A closed server leaves no socket to connect to, and its tokens go with it.
  assert.equal(existsSync(address.socket), false);
  const gone = await connectRoute(address, { onState: () => {}, onDisconnect: () => {} });
  assert.equal(gone, undefined);
});

test('lines may arrive split across receives, several to one receive, and split inside a UTF-8 character', async () => {
  const server = new RouteServer();
  const address = await issue(server);
  try {
    // The hello arrives in pieces, one byte at a time at the start.
    const client = raw(address.socket);
    const hello = `${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`;
    for (const byte of Buffer.from(hello, 'utf8')) client.socket.write(Buffer.from([byte]));
    await once(client.socket, 'data');
    assert.match(client.text(), /^\{"type":"state"/);
    // A state change reaches the connected client whole, and an unchanged state is not sent again. Wait for the
    // second line to arrive rather than a fixed delay, then a short wait to see that no third comes.
    server.setState(state(true, '日本語の指示'));
    server.setState(state(true, '日本語の指示'));
    for (let attempt = 0; attempt < 200 && jsonLines(client.text()).length < 2; attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 100));
    const lines = jsonLines(client.text());
    assert.equal(lines.length, 2, client.text());
    assert.deepEqual(lines[1], { type: 'state', v: ROUTE_VERSION, off: true, hasUI: true, stops: 1, pending: false, instructions: { items: [{ text: '日本語の指示', at: new Date(0).toISOString() }], omitted: 0 } });
    client.socket.destroy();
  } finally { server.close(); }

  // The client side, against a raw server that splits the state line inside a multi-byte character and sends two
  // states in one write.
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'fake.sock');
  const fake = createServer(socket => {
    socket.once('data', () => {
      const line = Buffer.from(`${JSON.stringify({ type: 'state', v: ROUTE_VERSION, off: false, hasUI: true, stops: 0, pending: false, instructions: { items: [{ text: '日本語の指示', at: '2026-01-01T00:00:00.000Z' }], omitted: 0 } })}\n`, 'utf8');
      // Split inside the first character of 日本語: the client must reassemble the bytes before decoding.
      const cut = line.indexOf(Buffer.from('日', 'utf8')) + 1;
      socket.write(line.subarray(0, cut));
      setTimeout(() => {
        socket.write(Buffer.concat([line.subarray(cut), Buffer.from(`${JSON.stringify({ type: 'state', v: ROUTE_VERSION, off: true, hasUI: true, stops: 1, pending: false, instructions: { items: [], omitted: 0 } })}\n`, 'utf8')]));
      }, 20);
    });
  });
  fake.unref();
  fake.listen(path);
  await once(fake, 'listening');
  try {
    const states: RouteState[] = [];
    let disconnected = false;
    const opened = await connectRoute({ socket: path, token: 't' }, { onState: s => states.push(s), onDisconnect: () => { disconnected = true; } });
    assert(opened, 'the route connected');
    assert.equal(opened.first.off, false);
    assert.equal(opened.first.instructions.items[0]!.text, '日本語の指示');
    for (let attempt = 0; attempt < 200 && states.length < 1; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(states.length, 1, 'the second state, sent in the same write as the rest of the first, arrived after the first was read');
    assert.equal(states[0]!.off, true);
    opened.connection.close();
    for (let attempt = 0; attempt < 200 && !disconnected; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(disconnected, true);
  } finally { fake.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the client treats a broken state line as a disconnect, and a silent server as no route', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'fake.sock');
  // A server that answers the hello with a broken line: the client disconnects.
  const broken = createServer(socket => {
    socket.once('data', () => { socket.write('{"type":"state","v":2,"off":"yes"}\n'); });
  });
  broken.unref();
  broken.listen(path);
  await once(broken, 'listening');
  try {
    let disconnected = false;
    const opened = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => { disconnected = true; } });
    assert.equal(opened, undefined, 'a broken first state means no route');
    // A server that never answers: the client gives up after the first-state timeout and continues without a route.
    const silentPath = join(directory, 'silent.sock');
    const silent = createServer(() => {});
    silent.unref();
    silent.listen(silentPath);
    await once(silent, 'listening');
    const started = Date.now();
    const none = await connectRoute({ socket: silentPath, token: 't' }, { onState: () => {}, onDisconnect: () => { disconnected = true; } });
    assert.equal(none, undefined);
    assert(Date.now() - started >= FIRST_STATE_TIMEOUT_MS - 500, 'the client waited the first-state timeout');
    assert.equal(disconnected, false, 'a route that never opened is not a disconnect');
    silent.close();
    // A state whose instructions do not parse is broken too.
    const badInstructions = createServer(socket => {
      socket.once('data', () => { socket.write('{"type":"state","v":2,"off":false,"hasUI":true,"stops":0,"pending":false,"instructions":{"items":"no"}}\n'); });
    });
    badInstructions.unref();
    const badPath = join(directory, 'bad.sock');
    badInstructions.listen(badPath);
    await once(badInstructions, 'listening');
    const bad = await connectRoute({ socket: badPath, token: 't' }, { onState: () => {}, onDisconnect: () => {} });
    assert.equal(bad, undefined);
    badInstructions.close();
    // A broken state after a good first one disconnects an open route, and is not delivered.
    const secondPath = join(directory, 'second.sock');
    const secondBroken = createServer(socket => {
      socket.once('data', () => {
        socket.write('{"type":"state","v":2,"off":false,"hasUI":true,"stops":0,"pending":false,"instructions":{"items":[],"omitted":0}}\n');
        setTimeout(() => socket.write('{"type":"state","v":2,"off":"yes"}\n'), 20);
      });
    });
    secondBroken.unref();
    secondBroken.listen(secondPath);
    await once(secondBroken, 'listening');
    const states: RouteState[] = [];
    let laterDisconnected = false;
    const openedLater = await connectRoute({ socket: secondPath, token: 't' }, { onState: s => states.push(s), onDisconnect: () => { laterDisconnected = true; } });
    assert(openedLater, 'the first state was good');
    for (let attempt = 0; attempt < 200 && !laterDisconnected; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(laterDisconnected, true, 'a broken later state disconnects');
    assert.equal(states.length, 0, 'the broken state was not delivered');
    secondBroken.close();
  } finally { broken.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the route directory is 0700 and is gone after the server closes', async () => {
  const server = new RouteServer();
  const address = await issue(server);
  const directory = dirname(address.socket);
  try {
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    assert.equal(existsSync(address.socket), true);
  } finally { server.close(); }
  assert.equal(existsSync(directory), false, 'the directory is removed with the server');
});

test('the server, its connections and its timers do not keep a process alive', async () => {
  // A process that opens a route server and issues a token exits instead of waiting on the socket. The issue is not
  // awaited: everything it holds is unref'd, so the process may leave before the listen settles — that is the point.
  // The exit handler closes the server so the run leaves no route directory behind.
  const serverSide = await run(`import { RouteServer } from ${JSON.stringify(here)};
    const s = new RouteServer();
    process.on('exit', () => s.close());
    void s.issue('fix', '/');
    console.log('issued');`);
  assert.equal(serverSide.code, 0, serverSide.stdout);
  assert.match(serverSide.stdout, /issued/);
  // A process whose client stays connected exits once its work is done, with the socket still open. The timer keeps
  // the loop alive only until the first state arrives; after that the unref'd connection must not hold the process.
  const server = new RouteServer();
  const address = await issue(server);
  try {
    const clientSide = await run(`import { connectRoute } from ${JSON.stringify(here)};
      const timer = setTimeout(() => { console.log('timeout'); process.exit(2); }, 8000);
      const opened = await connectRoute(${JSON.stringify(address)}, { onState: () => {}, onDisconnect: () => {} });
      clearTimeout(timer);
      console.log(opened ? 'connected' : 'none');`);
    assert.equal(clientSide.code, 0, clientSide.stdout);
    assert.match(clientSide.stdout, /connected/);
  } finally { server.close(); }
});

test('a route that cannot be created resolves undefined instead of throwing or crashing the process', async () => {
  const previous = process.env.TMPDIR;
  // The long and control-character tmpdirs live under a mkdtemp directory of their own: fixed paths would collide
  // between the test files, which node --test runs in parallel processes.
  const base = mkdtempSync(join(tmpdir(), 'hr-'));
  const longTmp = join(base, 'x'.repeat(200));
  const controlTmp = join(base, 'hiraishi-\n-route');
  try {
    // A tmpdir so long that the socket path would exceed what the child's parseParent accepts.
    mkdirSync(longTmp);
    process.env.TMPDIR = longTmp;
    const long = new RouteServer();
    assert.equal(await long.issue('fix', '/'), undefined);
    assert.equal(await long.issue('fix', '/'), undefined, 'a failed listen stays failed for this server');
    long.close();
    // A tmpdir that does not exist: mkdtemp itself fails.
    process.env.TMPDIR = join(base, 'no-such-tmpdir');
    const missing = new RouteServer();
    assert.equal(await missing.issue('fix', '/'), undefined);
    missing.close();
    // A tmpdir with a control character: the child's parseParent would reject that path too.
    mkdirSync(controlTmp);
    process.env.TMPDIR = controlTmp;
    const control = new RouteServer();
    assert.equal(await control.issue('fix', '/'), undefined);
    control.close();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
    rmSync(base, { recursive: true, force: true });
  }
  // The process does not crash: a spawned process that issues under a long tmpdir exits cleanly with no route.
  const base2 = mkdtempSync(join(tmpdir(), 'hr-'));
  const longTmp2 = join(base2, 'x'.repeat(200));
  mkdirSync(longTmp2);
  try {
    const spawned = await run(`process.env.TMPDIR = ${JSON.stringify(longTmp2)};
      const { RouteServer } = await import(${JSON.stringify(here)});
      const s = new RouteServer();
      const a = await s.issue('fix', '/');
      console.log(a === undefined ? 'none' : 'route');`);
    assert.equal(spawned.code, 0, spawned.stdout);
    assert.match(spawned.stdout, /none/);
  } finally { rmSync(base2, { recursive: true, force: true }); }
});

test('a client with nothing else to wait on stays alive until the first-state timeout and then exits', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'silent.sock');
  // A server that accepts the connection and never answers.
  const silent = createServer(() => {});
  silent.unref();
  silent.listen(path);
  await once(silent, 'listening');
  try {
    const started = Date.now();
    // No other handle exists in this process: with the socket and timer unref'd while waiting, it would exit before settling.
    const spawned = await run(`import { connectRoute } from ${JSON.stringify(here)};
      const opened = await connectRoute(${JSON.stringify({ socket: path, token: 't' })}, { onState: () => {}, onDisconnect: () => {} });
      console.log(opened ? 'connected' : 'none');`);
    assert.equal(spawned.code, 0, spawned.stdout);
    assert.match(spawned.stdout, /none/);
    assert(Date.now() - started >= FIRST_STATE_TIMEOUT_MS - 500, 'the process waited out the first-state timeout');
  } finally { silent.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the state parser accepts an off count and a pending boolean and refuses every other shape', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'state.sock');
  let stops: unknown = 0;
  let pending: unknown = false;
  const fake = createServer(socket => {
    socket.once('data', () => {
      socket.write(`${JSON.stringify({ type: 'state', v: ROUTE_VERSION, off: false, hasUI: true, stops, pending, instructions: { items: [], omitted: 0 } })}\n`);
    });
  });
  fake.unref();
  fake.listen(path);
  await once(fake, 'listening');
  try {
    const valid = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => {} });
    assert(valid, 'zero is a valid initial count');
    assert.equal(valid.first.stops, 0);
    assert.equal(valid.first.pending, false);
    valid.connection.close();
    for (const invalid of [-1, 1.5, '1', null, undefined]) {
      stops = invalid;
      const opened = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => {} });
      assert.equal(opened, undefined, `stops=${String(invalid)} is refused`);
    }
    stops = 0;
    for (const invalid of [0, 1, 'false', null, undefined]) {
      pending = invalid;
      const opened = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => {} });
      assert.equal(opened, undefined, `pending=${String(invalid)} is refused`);
    }
  } finally { fake.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('a client retries a hello that raced the parent close of the previous connection', async () => {
  const server = new RouteServer();
  const address = await issue(server);
  let parentSocket: Socket | undefined;
  let connections = 0;
  let markRefused: () => void = () => {};
  const refused = new Promise<void>(resolve => { markRefused = resolve; });
  (server as any).server.on('connection', (socket: Socket) => {
    connections++;
    if (connections === 1) parentSocket = socket;
    if (connections === 2) socket.once('close', () => markRefused());
  });
  const old = raw(address.socket);
  let releaseClose: () => void = () => {};
  try {
    old.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await once(old.socket, 'data');
    assert(parentSocket, 'the parent accepted the old connection');
    const closeListeners = parentSocket.listeners('close');
    parentSocket.removeAllListeners('close');
    let markParentClose: () => void = () => {};
    const parentCloseSeen = new Promise<void>(resolve => { markParentClose = resolve; });
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    parentSocket.on('close', (...args) => {
      markParentClose();
      void closeGate.then(() => { for (const listener of closeListeners) listener.apply(parentSocket, args); });
    });
    // The new hello is refused while the old token is still connected. The parent's close handler for the old socket
    // is held until after that refusal, which is the /new and /reload race.
    const opening = connectRoute(address, { onState: () => {}, onDisconnect: () => {} });
    await refused;
    old.socket.destroy();
    await parentCloseSeen;
    releaseClose();
    const opened = await opening;
    assert(opened, 'the client retried after the delayed parent close and connected');
    opened.connection.close();
  } finally { releaseClose(); old.socket.destroy(); server.close(); }
});

test('a failed start is hidden until its child connects late, then listed and announced', async () => {
  const server = new RouteServer();
  let connected = 0;
  const address = await issue(server, 'fix', () => { connected++; });
  try {
    assert.deepEqual(server.children(), [{ name: 'fix', status: 'unconnected' }]);
    server.retain(address.token);
    assert.deepEqual(server.children(), [], 'the failed start row is hidden while the child is not connected');
    const opened = await connectRoute(address, { onState: () => {}, onDisconnect: () => {} });
    assert(opened, 'the retained token still accepts the late child');
    assert.equal(connected, 1, 'the start owner hears about the late connection');
    assert.deepEqual(server.children(), [{ name: 'fix', status: 'connected' }]);
    opened.connection.close();
    for (let attempt = 0; attempt < 200 && server.children()[0]?.status === 'connected'; attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(server.children(), [{ name: 'fix', status: 'disconnected' }], 'the row remains after the late child disconnects');
  } finally { server.close(); }
});

test('a non-reading peer that closes reports one failure for two later states in the same tick', async () => {
  const failed: string[] = [];
  const server = new RouteServer({
    onSendFailed: name => failed.push(name),
  });
  const address = await issue(server);
  const client = connectSocket(address.socket);
  client.pause();
  client.on('error', () => {});
  try {
    client.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    // A paused socket does not keep the event loop alive and the parent side is unref'd; the polling timer does.
    await waitFor(() => server.children()[0]?.status === 'connected', 'the child to connect');
    const parent = [...(server as any).connections.keys()][0] as Socket | undefined;
    assert(parent, 'the parent side of the connection exists');
    for (let index = 0; index < 256 && !(parent.writableNeedDrain && parent.writableLength >= 1024 * 1024); index++) {
      server.setState(state(false, `${index}:${'x'.repeat(ROUTE_LINE_BYTES - 1024)}`, 0));
    }
    assert(parent.writableNeedDrain && parent.writableLength > 0, 'the non-reading peer applies real backpressure');
    const closed = closesWithin(parent);
    client.destroy();
    server.setState(state(false, 'after close one', 0));
    server.setState(state(false, 'after close two', 0));
    assert.equal(await closed, true, 'the failed connection is destroyed');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(failed, ['fix'], 'all pending writes and both later states report one failure for the connection');
  } finally {
    client.destroy();
    server.close();
  }
});

test('an initial write failure is reported after onConnect', async () => {
  const events: string[] = [];
  const server = new RouteServer({
    onConnect: name => events.push(`connect:${name}`),
    onSendFailed: name => events.push(`failed:${name}`),
  });
  const address = await issue(server, 'fix', () => events.push('assigned'));
  (server as any).server.on('connection', (socket: Socket) => {
    (socket as any).write = () => { throw new Error('synthetic initial write failure'); };
  });
  const client = raw(address.socket);
  try {
    client.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    await waitFor(() => events.includes('failed:fix'), 'the initial write failure');
    assert.deepEqual(events, ['assigned', 'connect:fix', 'failed:fix']);
  } finally {
    client.socket.destroy();
    server.close();
  }
});

test('closing a route silences write callbacks that finish afterwards', async () => {
  const sent: string[] = [];
  const failed: string[] = [];
  const server = new RouteServer({
    onOffSent: name => sent.push(name),
    onSendFailed: name => failed.push(name),
  });
  const address = await issue(server);
  const client = connectSocket(address.socket);
  client.pause();
  client.on('error', () => {});
  try {
    client.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
    // A paused socket does not keep the event loop alive and the parent side is unref'd; the polling timer does.
    await waitFor(() => server.children()[0]?.status === 'connected', 'the child to connect');
    const parent = [...(server as any).connections.keys()][0] as Socket | undefined;
    assert(parent, 'the parent side of the connection exists');
    for (let index = 0; index < 256 && !(parent.writableNeedDrain && parent.writableLength >= 1024 * 1024); index++) {
      server.setState(state(false, `${index}:${'x'.repeat(ROUTE_LINE_BYTES - 1024)}`, 0));
    }
    assert(parent.writableNeedDrain && parent.writableLength > 0, 'the non-reading peer applies real backpressure');
    server.setState(state(true, `close:${'x'.repeat(ROUTE_LINE_BYTES - 1024)}`, 1));
    const parentClosed = closesWithin(parent);
    server.close();
    assert.equal(await parentClosed, true, 'the parent side closes with the route');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(failed, [], 'a write that fails after close is not reported');
    assert.deepEqual(sent, [], 'a write that finishes after close is not recorded as sent');
  } finally {
    client.destroy();
    server.close();
  }
});

test('setState drops a failed connection, reports it once, and keeps sending to the other worker', async () => {
  const failed: string[] = [];
  const server = new RouteServer({ onSendFailed: name => failed.push(name) });
  const firstAddress = await issue(server, 'first');
  const secondAddress = await issue(server, 'second');
  const parents: Socket[] = [];
  (server as any).server.on('connection', (socket: Socket) => parents.push(socket));
  const first = raw(firstAddress.socket);
  const second = raw(secondAddress.socket);
  let parent: any;
  let originalWrite: any;
  try {
    first.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: firstAddress.token })}\n`);
    await once(first.socket, 'data');
    second.socket.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: secondAddress.token })}\n`);
    await once(second.socket, 'data');
    assert.equal(parents.length, 2);
    parent = parents[0];
    originalWrite = parent.write;
    parent.write = () => { throw new Error('synthetic write failure'); };
    const firstClosed = closesWithin(parent);
    server.setState(state(false, 'after failure', 0));
    assert.deepEqual(failed, ['first'], 'the synchronous exception is reported once');
    assert.equal(await firstClosed, true, 'the failed connection is destroyed');
    await waitFor(() => second.text().includes('after failure'), 'the other child still receives the state');
    server.setState(state(false, 'next state', 0));
    await waitFor(() => second.text().includes('next state'), 'the healthy child receives later states too');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(failed, ['first'], 'later states do not report the destroyed connection again');
    assert.equal(first.text().includes('after failure'), false, 'the failed connection receives no resend');
    assert.equal(first.text().includes('next state'), false, 'the failed connection receives no later state');
    assert.equal(jsonLines(second.text()).at(-1).instructions.items[0].text, 'next state');
  } finally {
    if (originalWrite) parent.write = originalWrite;
    first.socket.destroy();
    second.socket.destroy();
    server.close();
  }
});

test('closing a route does not throw when removing its directory fails', async () => {
  const server = new RouteServer();
  // This path cannot exist and fails with ENAMETOOLONG even for root, without touching a real directory.
  (server as any).directory = `/tmp/${'x'.repeat(5000)}`;
  assert.doesNotThrow(() => server.close());
  assert.equal(server.closed, true, 'the rest of the close still ran');
});

test('broken and over-limit dialog asks disconnect only that worker', async () => {
  const asked: string[] = [];
  const server = new RouteServer({ onAsk: dialog => { asked.push(dialog.id); dialog.answer({ kind: 'unavailable', reason: 'route' }); } });
  const scriptQuestion = (script: string) => ({
    dialog: 'operation-run', choices: ['拒否', 'スクリプトを読む'],
    continuation: { trigger: 'スクリプトを読む', dialog: 'operation-script', title: 'script', choices: ['戻る'], back: '戻る', script },
  });
  const lines = [
    JSON.stringify({ type: 'ask', id: randomUUID(), dialog: 'network-get', title: 'missing choices' }),
    askLine('not-a-uuid'),
    askLine(randomUUID(), { extra: 1 }),
    askLine(randomUUID(), { title: 'x'.repeat(DIALOG_TITLE_BYTES + 1) }),
    askLine(randomUUID(), { title: '\u0001'.repeat(60 * 1024) }),
    askLine(randomUUID(), { choices: Array.from({ length: DIALOG_CHOICE_LIMIT + 1 }, (_, index) => `choice ${index}`) }),
    askLine(randomUUID(), { choices: ['😀'.repeat(DIALOG_CHOICE_CHARACTERS + 1)] }),
    askLine(randomUUID(), { choices: ['拒否\n要求元: このセッション'] }),
    askLine(randomUUID(), scriptQuestion('echo one\u0001')),
    askLine(randomUUID(), scriptQuestion('x'.repeat(SCRIPT_BYTES + 1))),
    JSON.stringify({ type: 'cancel', id: randomUUID(), reason: 'cancelled' }),
  ];
  try {
    for (const [index, line] of lines.entries()) {
      const address = await issue(server, `bad-${index}`);
      const client = await connectedRaw(address);
      client.socket.write(`${line}\n`);
      assert.equal(await closesWithin(client.socket), true, `case ${index} disconnected`);
    }
    const address = await issue(server, 'valid');
    const client = await connectedRaw(address);
    const id = randomUUID();
    const received = once(client.socket, 'data');
    client.socket.write(`${askLine(id)}\n`);
    await received;
    assert.deepEqual(jsonLines(client.text()).at(-1), { type: 'answer', id, result: 'unavailable' });
    assert.deepEqual(asked, [id], 'the parent accepted valid work after every refusal');
    client.socket.destroy();
  } finally { server.close(); }
});

test('a fifth simultaneous dialog question disconnects and the parent accepts later work', async () => {
  const asked: { id: string }[] = [];
  const server = new RouteServer({ onAsk: dialog => asked.push(dialog) });
  try {
    const address = await issue(server, 'five');
    const client = await connectedRaw(address);
    for (let index = 0; index < DIALOG_PENDING_LIMIT; index++) {
      client.socket.write(`${askLine(randomUUID())}\n`);
      await waitFor(() => asked.length === index + 1, `question ${index + 1}`);
    }
    client.socket.write(`${askLine(randomUUID())}\n`);
    assert.equal(await closesWithin(client.socket), true, 'the fifth pending question disconnected');
    const validAddress = await issue(server, 'valid');
    const valid = await connectedRaw(validAddress);
    const id = randomUUID();
    valid.socket.write(`${askLine(id)}\n`);
    await waitFor(() => asked.length === DIALOG_PENDING_LIMIT + 1, 'valid work after the refusal');
    assert.equal(asked.at(-1)!.id, id);
    valid.socket.destroy();
  } finally { server.close(); }
});

test('a duplicate active dialog id disconnects on one connection and across two', async () => {
  const asked: { id: string }[] = [];
  const server = new RouteServer({ onAsk: dialog => asked.push(dialog) });
  try {
    const sameAddress = await issue(server, 'same');
    const same = await connectedRaw(sameAddress);
    const sameId = randomUUID();
    same.socket.write(`${askLine(sameId)}\n`);
    await waitFor(() => asked.length === 1, 'the first question');
    same.socket.write(`${askLine(sameId)}\n`);
    assert.equal(await closesWithin(same.socket), true, 'a duplicate on one connection disconnected');

    asked.length = 0;
    const firstAddress = await issue(server, 'first');
    const secondAddress = await issue(server, 'second');
    const first = await connectedRaw(firstAddress);
    const second = await connectedRaw(secondAddress);
    const id = randomUUID();
    first.socket.write(`${askLine(id)}\n`);
    await waitFor(() => asked.length === 1, 'the first connection question');
    second.socket.write(`${askLine(id)}\n`);
    assert.equal(await closesWithin(second.socket), true, 'a duplicate on another connection disconnected');
    assert.equal(first.socket.destroyed, false, 'the connection that owns the id stays up');
    const nextId = randomUUID();
    first.socket.write(`${JSON.stringify({ type: 'cancel', id, reason: 'cancelled' })}\n${askLine(nextId)}\n`);
    await waitFor(() => asked.length === 2, 'new work after cancelling the id');
    assert.deepEqual(asked.map(dialog => dialog.id), [id, nextId]);
    first.socket.destroy();
  } finally { server.close(); }
});

test('the worker disconnects when a parent answer is outside the sent choices', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'answer.sock');
  const fake = createServer(socket => {
    let buffered = '';
    socket.on('data', chunk => {
      buffered += chunk.toString('utf8');
      for (;;) {
        const end = buffered.indexOf('\n');
        if (end < 0) return;
        const message = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        if (message.type === 'hello') {
          socket.write(`${JSON.stringify({ type: 'state', v: ROUTE_VERSION, pending: false, off: false, hasUI: true, stops: 0, instructions: empty })}\n`);
        } else if (message.type === 'ask') {
          socket.write(`${JSON.stringify({ type: 'shown', id: message.id, view: 0, dialog: 'network-get', dialogKind: 'view', queuedMs: 0, shownBeforeMs: 0 })}\n`);
          socket.write(`${JSON.stringify({ type: 'answer', id: message.id, result: 'chosen', choice: '拒否' })}\n`);
        }
      }
    });
  });
  fake.unref();
  fake.listen(path);
  await once(fake, 'listening');
  let connection: { close(): void } | undefined;
  let disconnected = false;
  try {
    const opened = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => { disconnected = true; } });
    assert(opened);
    connection = opened.connection;
    const pending = opened.connection.ask({ dialog: 'network-get', title: 'question', choices: ['許可'] }, {});
    assert.deepEqual(await settlesWithin(pending.result), { kind: 'unavailable', reason: 'route' });
    await waitFor(() => disconnected, 'the disconnect after the invalid answer');
  } finally { connection?.close(); fake.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the parent returns unavailable for an answer outside the shown choices and keeps working', async () => {
  let calls = 0;
  const server = new RouteServer({
    onAsk: dialog => {
      dialog.shown({ view: 0, dialog: 'network-get', dialogKind: 'view', queuedMs: 0, shownBeforeMs: 0 });
      calls++;
      dialog.answer({ kind: 'chosen', choice: calls === 1 ? '拒否' : '許可' });
    },
  });
  const address = await issue(server);
  let connection: { close(): void } | undefined;
  try {
    const opened = await connectRoute(address, { onState: () => {}, onDisconnect: () => {} });
    assert(opened);
    connection = opened.connection;
    const ask = () => opened.connection.ask({ dialog: 'network-get', title: 'question', choices: ['許可'] }, {});
    assert.deepEqual(await settlesWithin(ask().result), { kind: 'unavailable', reason: 'ui' });
    assert.deepEqual(await settlesWithin(ask().result), { kind: 'chosen', choice: '許可' });
    assert.equal(calls, 2);
  } finally { connection?.close(); server.close(); }
});

test('a cancel crossing an answer leaves the route open', async () => {
  const asked: string[] = [];
  const server = new RouteServer({ onAsk: dialog => {
    asked.push(dialog.id);
    dialog.answer({ kind: 'unavailable', reason: 'ui' });
  } });
  try {
    const client = await connectedRaw(await issue(server));
    const id = randomUUID();
    const next = randomUUID();
    client.socket.write(`${askLine(id)}\n${JSON.stringify({ type: 'cancel', id, reason: 'deadline' })}\n${askLine(next)}\n`);
    await waitFor(() => asked.length === 2, 'the next question');
    assert.deepEqual(asked, [id, next]);
    client.socket.destroy();
  } finally { server.close(); }
});

test('a late answer cannot settle a replacement after cancellation', async () => {
  const asked: RemoteDialog[] = [];
  const server = new RouteServer({ onAsk: dialog => asked.push(dialog) });
  try {
    const client = await connectedRaw(await issue(server));
    const id = randomUUID();
    client.socket.write(`${askLine(id)}\n${JSON.stringify({ type: 'cancel', id, reason: 'cancelled' })}\n${askLine(id)}\n`);
    await waitFor(() => asked.length === 2, 'the replacement');
    asked[0]!.answer({ kind: 'closed' });
    asked[1]!.answer({ kind: 'unavailable' });
    await waitFor(() => jsonLines(client.text()).length > 1, 'the replacement answer');
    assert.equal(jsonLines(client.text())[1].result, 'unavailable');
    client.socket.destroy();
  } finally { server.close(); }
});

test('a new parent route still redacts tokens issued before a tree switch', async () => {
  const tokens = new Set<string>();
  const first = new RouteServer({}, undefined, tokens);
  const next = new RouteServer({}, undefined, tokens);
  try {
    const { token } = await issue(first);
    first.close();
    assert.equal(next.redact(token), '[redacted]');
  } finally { first.close(); next.close(); }
});

test('a shown, record and answer that cross a cancel leave the worker connected and its next question unaffected', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'late.sock');
  const line = (message: unknown) => `${JSON.stringify(message)}\n`;
  const shown = (id: string) => line({ type: 'shown', id, view: 0, dialog: 'network-get', dialogKind: 'view', queuedMs: 0, shownBeforeMs: 0 });
  const fake = createServer(socket => {
    let buffered = '';
    let asked = 0;
    socket.on('data', chunk => {
      buffered += chunk.toString('utf8');
      for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
        const message = JSON.parse(buffered.slice(0, end));
        buffered = buffered.slice(end + 1);
        if (message.type === 'hello') socket.write(line({ type: 'state', v: ROUTE_VERSION, ...state(false) }));
        else if (message.type === 'ask' && ++asked === 2) socket.write(shown(message.id) + line({ type: 'answer', id: message.id, result: 'chosen', choice: '許可' }));
        else if (message.type === 'cancel') socket.write(shown(message.id) +
          line({ type: 'record', id: message.id, view: 0, dialog: 'network-get', dialogKind: 'view', decision: '許可', waitMs: 1, queuedMs: 0, shownMs: 1, final: true }) +
          line({ type: 'answer', id: message.id, result: 'chosen', choice: '許可' }));
      }
    });
  });
  fake.unref();
  fake.listen(path);
  await once(fake, 'listening');
  let connection: { close(): void } | undefined;
  let disconnected = false;
  const events: string[] = [];
  try {
    const opened = await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => { disconnected = true; } });
    assert(opened);
    connection = opened.connection;
    const ask = () => opened.connection.ask({ dialog: 'network-get', title: 'question', choices: ['許可'] }, { onShown: () => events.push('shown'), onRecord: () => events.push('record') });
    const first = ask();
    first.cancel('deadline');
    assert.deepEqual(await settlesWithin(first.result), { kind: 'deadline' });
    assert.deepEqual(await settlesWithin(ask().result), { kind: 'chosen', choice: '許可' });
    assert.deepEqual(events, ['shown'], 'only the second question reports its view');
    assert.equal(disconnected, false);
  } finally { connection?.close(); fake.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('a parent and a worker of different versions refuse each other at the first line', async () => {
  const server = new RouteServer();
  const directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-test-'));
  const path = join(directory, 'other.sock');
  const other = createServer(socket => { socket.once('data', () => socket.write(`${JSON.stringify({ type: 'state', ...state(false), v: ROUTE_VERSION + 1 })}\n`)); });
  other.unref();
  other.listen(path);
  await once(other, 'listening');
  try {
    const address = await issue(server);
    for (const version of [{}, { v: ROUTE_VERSION + 1 }]) {
      const client = raw(address.socket);
      client.socket.write(`${JSON.stringify({ type: 'hello', ...version, token: address.token })}\n`);
      assert.equal(await closesWithin(client.socket), true);
      assert.equal(client.text(), '');
    }
    assert.equal(server.children()[0]!.status, 'unconnected', 'the token is still unused');
    assert.equal(await connectRoute({ socket: path, token: 't' }, { onState: () => {}, onDisconnect: () => {} }), undefined);
  } finally { server.close(); other.close(); rmSync(directory, { recursive: true, force: true }); }
});
