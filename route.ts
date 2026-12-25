import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectSocket, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseInstructionSet, type InstructionSet } from './instructions.ts';
import { validRouteSocket } from './policy.ts';

/** One line is at most 256 KiB on both sides; a line that grows past it ends the connection. */
export const ROUTE_LINE_BYTES = 256 * 1024;
/** The server drops a connection that does not say hello within this long. */
export const HELLO_TIMEOUT_MS = 5_000;
/** The client treats a route whose first state does not arrive within this long as absent. */
export const FIRST_STATE_TIMEOUT_MS = 3_000;
const ROUTE_RETRY_DELAY_MS = 100;
const ROUTE_RETRY_LIMIT = 3;

/** The state the parent holds and sends whole on every change: its off count, pending input flag and instructions. */
export interface RouteState { off: boolean; stops: number; pending: boolean; instructions: InstructionSet }

/** The route a child receives in `{grants}`: where to connect, and the token that names it. */
export interface RouteAddress { socket: string; token: string }

export interface RouteWorker { name: string; status: 'unconnected' | 'connected' | 'disconnected' }

interface ServerConnection { name: string; offStops: number; failed: boolean }

// Lines are split on the byte 0x0a, which never appears inside a multi-byte UTF-8 character, so buffering bytes and
// decoding one whole line at a time keeps a character that arrives split across receives intact.
class LineBuffer {
  private pending: Buffer = Buffer.alloc(0);
  /** Feed received bytes and take the complete lines; undefined when a line grew past the limit. */
  feed(chunk: Buffer): Buffer[] | undefined {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const lines: Buffer[] = [];
    for (;;) {
      const end = this.pending.indexOf(0x0a);
      if (end < 0) break;
      const line = this.pending.subarray(0, end);
      if (line.length > ROUTE_LINE_BYTES) return undefined;
      lines.push(line);
      this.pending = this.pending.subarray(end + 1);
    }
    if (this.pending.length > ROUTE_LINE_BYTES) return undefined;
    return lines;
  }
}

const stateLine = (state: RouteState) => `${JSON.stringify({ type: 'state', off: state.off, stops: state.stops, pending: state.pending, instructions: state.instructions })}\n`;

function parseState(value: unknown): RouteState {
  const fail = (): never => { throw new Error('Invalid route state'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['type', 'off', 'stops', 'pending', 'instructions'].includes(key)) || record.type !== 'state' || typeof record.off !== 'boolean' ||
      typeof record.stops !== 'number' || !Number.isInteger(record.stops) || record.stops < 0 || typeof record.pending !== 'boolean') fail();
  return { off: record.off as boolean, stops: record.stops as number, pending: record.pending as boolean, instructions: parseInstructionSet(record.instructions) };
}

export interface RouteServerEvents {
  onConnect?: (name: string) => void;
  onDisconnect?: (name: string) => void;
  /** A state with off: true and a new off count finished writing on this connection; the child need not have read it. */
  onOffSent?: (name: string) => void;
  /** A send failed; the connection was destroyed and this is the only notification for it. */
  onSendFailed?: (name: string) => void;
}

/**
 * The parent side of the route: one Unix socket in a 0700 directory under the temporary directory, one token per
 * child. Nothing here decides anything about permissions; it carries the parent's off and instructions to the children
 * this session started, and nothing else travels on it.
 */
export class RouteServer {
  private server: Server | undefined;
  private directory: string | undefined;
  private listening: Promise<string | undefined> | undefined;
  private ended = false;
  private tokens = new Map<string, { name: string; socket: Socket | undefined; everConnected: boolean; launchFailed: boolean; onConnected?: () => void }>();
  private connections = new Map<Socket, ServerConnection>();
  private held: RouteState = { off: false, stops: 0, pending: false, instructions: { items: [], omitted: 0 } };
  private line = stateLine(this.held);
  private readonly events: RouteServerEvents;

  constructor(events: RouteServerEvents = {}) { this.events = events; }

  /** Whether close() has run: an issue that resolves undefined because of it means the session ended, not that no
   * route could be created. */
  get closed(): boolean { return this.ended; }

  /**
   * Issue a token bound to a child's name, once the socket is listening. Resolves undefined when no route can be
   * created: a route that fails is not an error the child pays for — the child starts without one.
   */
  async issue(name: string, onConnected?: () => void): Promise<RouteAddress | undefined> {
    if (this.ended) return undefined;
    const socket = await this.listen();
    if (socket === undefined || this.ended) return undefined;
    const token = randomBytes(32).toString('hex');
    this.tokens.set(token, { name, socket: undefined, everConnected: false, launchFailed: false, ...(onConnected ? { onConnected } : {}) });
    return { socket, token };
  }

  /** The listening socket path, once it exists; a failed attempt stays failed for this server. */
  private listen(): Promise<string | undefined> {
    return this.listening ??= this.startListening();
  }

  // The path must satisfy what the child's parseParent accepts — validRouteSocket is the one judgment both sides
  // share — or the child would refuse its own grants and could not start at all.
  private async startListening(): Promise<string | undefined> {
    let directory: string;
    try {
      directory = mkdtempSync(join(tmpdir(), 'hiraishi-route-'));
    } catch {
      return undefined;
    }
    // Held from the moment it exists, so a close() while the listen is still in flight — a process exit among them —
    // still removes the directory.
    this.directory = directory;
    const socketPath = join(directory, 'route.sock');
    if (!validRouteSocket(socketPath)) {
      rmSync(directory, { recursive: true, force: true });
      this.directory = undefined;
      return undefined;
    }
    const server = createServer(socket => this.accept(socket));
    // Nothing here may keep the pi process alive: a --print child must be able to exit with the route open.
    server.unref();
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once('error', onError);
        server.listen(socketPath, () => { server.removeListener('error', onError); resolve(); });
      });
    } catch {
      // A listen failure must not take the pi process down with it: the route is simply absent.
      server.close();
      rmSync(directory, { recursive: true, force: true });
      this.directory = undefined;
      return undefined;
    }
    // A later accept failure drops that connection; it must not crash the process either.
    server.on('error', () => {});
    if (this.ended) {
      server.close();
      rmSync(directory, { recursive: true, force: true });
      this.directory = undefined;
      return undefined;
    }
    this.server = server;
    return socketPath;
  }

  /** Invalidate a token whose program did not start. A running child keeps its route for the parent's off. */
  revoke(token: string): void {
    const row = this.tokens.get(token);
    if (!row || row.everConnected) return;
    this.tokens.delete(token);
  }

  /** Keep a started program's token after failure or cancellation, hiding its row until a late child connects. */
  retain(token: string): void {
    const row = this.tokens.get(token);
    if (row) row.launchFailed = true;
  }

  /** Hold a new state and send it whole to every connected child. A failed connection is dropped and is not retried. */
  setState(state: RouteState): void {
    const line = stateLine(state);
    if (line === this.line) return;
    this.held = state;
    this.line = line;
    for (const [socket, connection] of this.connections) this.deliver(socket, connection);
  }

  /** The children that hold a token, excluding a failed start that has not connected yet. */
  children(): RouteWorker[] {
    return [...this.tokens.values()].filter(row => !row.launchFailed || row.everConnected).map(row => ({
      name: row.name,
      status: row.socket ? 'connected' : row.everConnected ? 'disconnected' : 'unconnected',
    }));
  }

  /** End the route: close every connection, discard every token and remove the directory. */
  close(): void {
    this.ended = true;
    for (const socket of this.connections.keys()) socket.destroy();
    this.connections.clear();
    this.tokens.clear();
    this.server?.close();
    this.server = undefined;
    if (this.directory) {
      try { rmSync(this.directory, { recursive: true, force: true }); this.directory = undefined; } catch { /* the rest of the session stop must still run */ }
    }
    this.listening = undefined;
    this.held = { off: false, stops: 0, pending: false, instructions: { items: [], omitted: 0 } };
    this.line = stateLine(this.held);
  }

  private fail(socket: Socket, connection: ServerConnection): void {
    if (this.ended || connection.failed) return;
    connection.failed = true;
    socket.destroy();
    try { this.events.onSendFailed?.(connection.name); } catch {}
  }

  private deliver(socket: Socket, connection: ServerConnection): void {
    if (this.ended || connection.failed) return;
    if (socket.destroyed || !socket.writable) { this.fail(socket, connection); return; }
    const line = this.line;
    const held = this.held;
    try {
      socket.write(line, error => {
        if (this.ended || connection.failed) return;
        if (error) { this.fail(socket, connection); return; }
        if (held.off && held.stops !== connection.offStops) {
          connection.offStops = held.stops;
          this.events.onOffSent?.(connection.name);
        }
      });
    } catch { this.fail(socket, connection); }
  }

  private accept(socket: Socket): void {
    socket.unref();
    const lines = new LineBuffer();
    // A connection that does not say hello in time is dropped without an answer, like one that says the wrong thing.
    const timer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
    timer.unref();
    let token: string | undefined;
    socket.on('data', chunk => {
      const received = lines.feed(chunk);
      if (!received) { socket.destroy(); return; }
      for (const line of received) {
        // After hello, any line from the child is a protocol violation: this unit has nothing to receive.
        if (token !== undefined) { socket.destroy(); return; }
        let message: unknown;
        try { message = JSON.parse(line.toString('utf8')); } catch { socket.destroy(); return; }
        const hello = message as Record<string, unknown> | null;
        if (!hello || typeof hello !== 'object' || Array.isArray(hello) || hello.type !== 'hello' || typeof hello.token !== 'string' ||
            Object.keys(hello).some(key => key !== 'type' && key !== 'token')) { socket.destroy(); return; }
        const row = this.tokens.get(hello.token);
        // An unknown token, and a token whose previous connection is still up, are refused without an answer. A token
        // whose connection closed may connect again: the child's /reload and /new reconnect with the same token.
        if (!row || row.socket) { socket.destroy(); return; }
        token = hello.token;
        row.everConnected = true;
        row.socket = socket;
        clearTimeout(timer);
        const connection = { name: row.name, offStops: -1, failed: false };
        this.connections.set(socket, connection);
        row.onConnected?.();
        this.events.onConnect?.(row.name);
        this.deliver(socket, connection);
      }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (token === undefined) return;
      const row = this.tokens.get(token);
      if (row?.socket !== socket) return;
      row.socket = undefined;
      this.connections.delete(socket);
      this.events.onDisconnect?.(row.name);
    });
    socket.on('error', () => { /* the close that follows does the work */ });
  }
}

export interface RouteClientEvents {
  onState: (state: RouteState) => void;
  onDisconnect: () => void;
}

export interface RouteConnection { close(): void }

/**
 * Connect to a parent, say hello and wait for the first state. Resolves undefined when the route is absent: the
 * connection fails, the first state does not arrive in time, or a line is broken. States after the first go to
 * `onState`; none is delivered before the caller had the chance to read the first one (a remainder of the same chunk
 * waits one microtask, and later chunks are later turns of the event loop). The socket and the timer stay ref'd until
 * the wait settles, so a process with nothing else to do waits out the timeout instead of exiting mid-wait.
 */
export function connectRoute(address: RouteAddress, events: RouteClientEvents): Promise<{ connection: RouteConnection; first: RouteState } | undefined> {
  return new Promise(resolve => {
    const started = Date.now();
    let socket: Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let settled = false;
    const finish = (value: { connection: RouteConnection; first: RouteState } | undefined) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (retry) clearTimeout(retry);
      if (value === undefined) socket?.destroy();
      socket?.unref();
      resolve(value);
    };
    const deliver = (line: Buffer): boolean => {
      let state: RouteState;
      try { state = parseState(JSON.parse(line.toString('utf8'))); } catch { return false; }
      events.onState(state);
      return true;
    };
    const connect = () => {
      if (settled) return;
      attempt++;
      const next = connectSocket(address.socket);
      socket = next;
      const lines = new LineBuffer();
      let connected = false;
      let opened = false;
      let broken = false;
      next.on('connect', () => {
        if (settled) return;
        connected = true;
        next.write(`${JSON.stringify({ type: 'hello', token: address.token })}\n`);
      });
      next.on('data', chunk => {
        const received = lines.feed(chunk);
        if (!received) { if (!opened) broken = true; next.destroy(); return; }
        if (opened) {
          for (const line of received) if (!deliver(line)) { next.destroy(); return; }
          return;
        }
        if (!received.length) return;
        const [first, ...rest] = received;
        let state: RouteState;
        try { state = parseState(JSON.parse(first.toString('utf8'))); } catch { broken = true; next.destroy(); return; }
        opened = true;
        finish({ connection: { close: () => next.destroy() }, first: state });
        // The caller reads the first state in the continuation of this promise; the rest of this chunk follows it.
        if (rest.length) queueMicrotask(() => {
          for (const line of rest) if (!deliver(line)) { next.destroy(); return; }
        });
      });
      next.on('close', () => {
        socket = undefined;
        if (opened) { events.onDisconnect(); return; }
        if (settled) return;
        // Only a connection that opened and was then closed before its first state can be the old-connection race.
        // A missing socket and a broken state keep their immediate refusal; the deadline is the one from the first try.
        if (!connected || broken || attempt > ROUTE_RETRY_LIMIT || Date.now() - started >= FIRST_STATE_TIMEOUT_MS) {
          finish(undefined);
          return;
        }
        retry = setTimeout(() => { retry = undefined; connect(); }, ROUTE_RETRY_DELAY_MS);
      });
      next.on('error', () => { /* the close that follows settles or retries the wait */ });
    };
    // Ref until the route settles: a --print child with nothing else to wait on must stay alive for the first state.
    // finish unrefs the socket, so a settled connection cannot keep the process alive either.
    timer = setTimeout(() => { socket?.destroy(); finish(undefined); }, FIRST_STATE_TIMEOUT_MS);
    connect();
  });
}
