import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect as connectSocket, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseInstructionSet, type InstructionSet } from './instructions.ts';
import { validRouteSocket } from './policy.ts';
import {
  DIALOG_LINE_BYTES, DIALOG_CHOICE_CHARACTERS, DIALOG_PENDING_LIMIT, dialogView, dialogQuestionError, keysOnly, object, type DialogEvents, type DialogQuestion, type DialogResult,
  type PendingDialog, type RemoteDialog,
} from './dialogs.ts';
import { HELD_LIMIT, parseHeldDecision, parseHeldRequest, settled, type HeldDecision, type HeldRequest } from './held.ts';

/** One line is at most 256 KiB on both sides; a line that grows past it ends the connection. */
export const ROUTE_LINE_BYTES = DIALOG_LINE_BYTES;
/** Both sides name the version in their first line, so sessions that would misread a later line never connect. */
export const ROUTE_VERSION = 2;
/** The server drops a connection that does not say hello within this long. */
export const HELLO_TIMEOUT_MS = 5_000;
/** The client treats a route whose first state does not arrive within this long as absent. */
export const FIRST_STATE_TIMEOUT_MS = 3_000;
const ROUTE_RETRY_DELAY_MS = 100;
const ROUTE_RETRY_LIMIT = 3;

/** The one replacement shared by tool results and relayed dialog text. */
export const redactRouteTokens = (text: string, tokens: Iterable<string>): string => {
  let out = text;
  for (const token of tokens) if (token) out = out.split(token).join('[redacted]');
  return out;
};

export interface RouteState { off: boolean; stops: number; pending: boolean; instructions: InstructionSet; hasUI: boolean }

/** The route a child receives in `{grants}`: where to connect, and the token that names it. */
export interface RouteAddress { socket: string; token: string }

export interface RouteWorker { name: string; status: 'unconnected' | 'connected' | 'disconnected' }
interface Connection { answered: Set<string>; failed: boolean; name: string; offStops: number; peer: RemoteDialog['peer']; pending: Set<string>;
  /** The requests this worker holds here, and whether the user's answer to one is on its way. */
  held: Map<string, { answered: boolean }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseAsk(value: unknown): { id: string; question: DialogQuestion } | undefined {
  if (!object(value) || !keysOnly(value, ['type', 'id', 'dialog', 'title', 'choices', 'continuation']) || value.type !== 'ask' ||
      typeof value.id !== 'string' || !UUID.test(value.id)) return undefined;
  const question = { dialog: value.dialog, title: value.title, choices: value.choices, ...(value.continuation !== undefined ? { continuation: value.continuation } : {}) };
  return dialogQuestionError(question) ? undefined : { id: value.id, question: question as DialogQuestion };
}
function parseCancel(value: unknown): { id: string; reason: 'deadline' | 'cancelled' } | undefined {
  if (!object(value) || !keysOnly(value, ['type', 'id', 'reason']) || value.type !== 'cancel' || typeof value.id !== 'string' || !UUID.test(value.id) ||
      value.reason !== 'deadline' && value.reason !== 'cancelled') return undefined;
  return { id: value.id, reason: value.reason };
}
const heldId = (value: Record<string, unknown>, keys: readonly string[]): string | undefined =>
  keysOnly(value, ['type', 'id', ...keys]) && typeof value.id === 'string' && UUID.test(value.id) ? value.id : undefined;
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

const stateLine = (state: RouteState) => `${JSON.stringify({ type: 'state', v: ROUTE_VERSION, off: state.off, stops: state.stops, pending: state.pending, instructions: state.instructions, hasUI: state.hasUI })}\n`;

function parseState(value: unknown): RouteState {
  const fail = (): never => { throw new Error('Invalid route state'); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['type', 'v', 'off', 'stops', 'pending', 'instructions', 'hasUI'].includes(key)) || record.type !== 'state' || record.v !== ROUTE_VERSION || typeof record.off !== 'boolean' ||
      typeof record.stops !== 'number' || !Number.isInteger(record.stops) || record.stops < 0 || typeof record.hasUI !== 'boolean' || typeof record.pending !== 'boolean') fail();
  return { off: record.off as boolean, stops: record.stops as number, pending: record.pending as boolean, instructions: parseInstructionSet(record.instructions), hasUI: record.hasUI as boolean };
}

export interface RouteServerEvents {
  onConnect?: (name: string) => void;
  onDisconnect?: (name: string, peer?: RemoteDialog['peer']) => void;
  /** A state with off: true and a new off count finished writing on this connection; the child need not have read it. */
  onOffSent?: (name: string) => void;
  /** A send failed; the connection was destroyed and this is the only notification for it. */
  onSendFailed?: (name: string) => void;
  onAsk?: (dialog: RemoteDialog) => void;
  onCancel?: (peer: RemoteDialog['peer'], id: string, reason: 'deadline' | 'cancelled' | 'unavailable') => void;
  onHold?: (peer: RemoteDialog['peer'], id: string, request: HeldRequest) => void;
  onRelease?: (peer: RemoteDialog['peer'], id: string) => void;
  onDecided?: (peer: RemoteDialog['peer'], id: string, decision: HeldDecision) => void;
}

/**
 * The parent side of the route: one Unix socket in a 0700 directory under the temporary directory, one token per
 * child. Nothing here decides anything about permissions; it carries the parent's off, instructions, dialog relay and
 * answers to held requests to the children this session started, and nothing else travels on it.
 */
export class RouteServer {
  private server: Server | undefined;
  private directory: string | undefined;
  private listening: Promise<string | undefined> | undefined;
  private ended = false;
  private tokens = new Map<string, { name: string; cwd: string; socket: Socket | undefined; everConnected: boolean; launchFailed: boolean; onConnected?: () => void }>();
  private readonly issuedTokens: Set<string>;
  private connections = new Map<Socket, Connection>();
  private pendingDialogs = new Map<string, RemoteDialog>();
  private held: RouteState = { pending: false, off: false, stops: 0, instructions: { items: [], omitted: 0 }, hasUI: false };
  private line = stateLine(this.held);
  private readonly events: RouteServerEvents;
  private readonly receivedToken: () => string | undefined;

  constructor(events: RouteServerEvents = {}, receivedToken: () => string | undefined = () => undefined, issuedTokens = new Set<string>()) {
    this.issuedTokens = issuedTokens;
    this.events = events;
    this.receivedToken = receivedToken;
  }

  redact(text: string): string { return redactRouteTokens(text, [...this.issuedTokens, this.receivedToken() ?? '']); }

  /** Whether close() has run: an issue that resolves undefined because of it means the session ended, not that no
   * route could be created. */
  get closed(): boolean { return this.ended; }

  /**
   * Issue a token bound to a child's name, once the socket is listening. Resolves undefined when no route can be
   * created: a route that fails is not an error the child pays for — the child starts without one.
   */
  async issue(name: string, cwd: string, onConnected?: () => void): Promise<RouteAddress | undefined> {
    if (this.ended) return undefined;
    const socket = await this.listen();
    if (socket === undefined || this.ended) return undefined;
    const token = randomBytes(32).toString('hex');
    this.issuedTokens.add(token);
    this.tokens.set(token, { name, cwd, socket: undefined, everConnected: false, launchFailed: false, ...(onConnected ? { onConnected } : {}) });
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
    for (const [socket, connection] of this.connections) {
      socket.destroy();
      for (const id of connection.pending) this.events.onCancel?.(connection.peer, id, 'unavailable');
    }
    this.connections.clear();
    this.pendingDialogs.clear();
    this.tokens.clear();
    this.server?.close();
    this.server = undefined;
    if (this.directory) {
      try { rmSync(this.directory, { recursive: true, force: true }); this.directory = undefined; } catch { /* the rest of the session stop must still run */ }
    }
    this.listening = undefined;
    this.held = { off: false, stops: 0, pending: false, instructions: { items: [], omitted: 0 }, hasUI: false };
    this.line = stateLine(this.held);
  }

  private fail(socket: Socket, connection: Connection): void {
    if (this.ended || connection.failed) return;
    connection.failed = true;
    socket.destroy();
    try { this.events.onSendFailed?.(connection.name); } catch {}
  }

  private deliver(socket: Socket, connection: Connection): void {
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

  // Choices stay identical on the wire, so a token in one is a shape violation, not text to replace.
  private choiceHasToken(question: DialogQuestion): boolean {
    const continuation = question.continuation;
    return [...question.choices, ...(continuation ? [continuation.trigger, continuation.back, ...continuation.choices] : [])]
      .some(choice => this.redact(choice) !== choice);
  }

  private dialogHandle(socket: Socket, connection: Connection, id: string, question: DialogQuestion): RemoteDialog {
    const active = () => this.pendingDialogs.get(id) === handle;
    let choices = question.choices;
    let shownView = -1;
    const send = (message: Record<string, unknown>) => {
      if (!active()) return;
      try { socket.write(`${JSON.stringify(message)}\n`); }
      catch { socket.destroy(); }
    };
    const handle: RemoteDialog = {
      peer: connection.peer, id, question,
      redact: text => this.redact(text),
      shown: shown => {
        choices = dialogView(question, shown.view)?.choices ?? [];
        shownView = shown.view;
        send({ type: 'shown', id, ...shown });
      },
      record: record => send({ type: 'record', id, ...record }),
      answer: result => {
        if (!active()) return;
        let answer = result;
        if (answer.kind === 'chosen' && (shownView < 0 || !choices.includes(answer.choice))) answer = { kind: 'unavailable', reason: 'ui' };
        send({
          type: 'answer', id, result: answer.kind,
          ...(answer.kind === 'chosen' ? { choice: answer.choice } : {}),
        });
        this.pendingDialogs.delete(id);
        connection.pending.delete(id);
        connection.answered.add(id);
        if (connection.answered.size > 64) connection.answered.delete(connection.answered.values().next().value!);
      },
    };
    return handle;
  }

  /** One line about a held request. False when it breaks the shape or the order, which ends the connection. */
  private receiveHeld(connection: Connection, message: Record<string, unknown>): boolean {
    const { held, peer } = connection;
    if (message.type === 'hold') {
      const id = heldId(message, ['request']);
      const request = parseHeldRequest(message.request);
      if (id === undefined || !request || held.has(id) || held.size >= HELD_LIMIT) return false;
      held.set(id, { answered: false });
      this.events.onHold?.(peer, id, request);
      return true;
    }
    if (message.type === 'release') {
      const id = heldId(message, []);
      if (id === undefined || !held.delete(id)) return false;
      this.events.onRelease?.(peer, id);
      return true;
    }
    if (message.type === 'decided') {
      const id = heldId(message, ['decision']);
      const row = id === undefined ? undefined : held.get(id);
      const decision = parseHeldDecision(message.decision);
      if (!row?.answered || !decision) return false;
      if (settled(decision)) held.delete(id!);
      else row.answered = false;
      this.events.onDecided?.(peer, id!, decision);
      return true;
    }
    return false;
  }

  /** Send the user's answer to the worker that holds the request; that worker runs the rules and replies. */
  decide(peer: object, id: string, allow: boolean): void {
    for (const [socket, connection] of this.connections) {
      const row = connection.peer === peer ? connection.held.get(id) : undefined;
      if (!row || row.answered) continue;
      row.answered = true;
      try { socket.write(`${JSON.stringify({ type: 'decide', id, allow })}\n`); } catch { socket.destroy(); }
    }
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
        let message: unknown;
        try { message = JSON.parse(line.toString('utf8')); } catch { socket.destroy(); return; }
        if (token !== undefined) {
          const connection = this.connections.get(socket);
          if (!connection) { socket.destroy(); return; }
          if (object(message) && message.type === 'ask') {
            const asked = parseAsk(message);
            if (!asked || this.choiceHasToken(asked.question) || connection.answered.has(asked.id) || this.pendingDialogs.has(asked.id) || connection.pending.size >= DIALOG_PENDING_LIMIT) { socket.destroy(); return; }
            const handle = this.dialogHandle(socket, connection, asked.id, asked.question);
            this.pendingDialogs.set(asked.id, handle);
            connection.pending.add(asked.id);
            if (this.events.onAsk) this.events.onAsk(handle);
            else handle.answer({ kind: 'unavailable', reason: 'route' });
            continue;
          }
          if (object(message) && message.type === 'cancel') {
            const cancelled = parseCancel(message);
            if (cancelled && connection.answered.delete(cancelled.id)) continue;
            if (!cancelled || !connection.pending.has(cancelled.id)) { socket.destroy(); return; }
            this.pendingDialogs.delete(cancelled.id);
            connection.pending.delete(cancelled.id);
            this.events.onCancel?.(connection.peer, cancelled.id, cancelled.reason);
            continue;
          }
          if (object(message) && this.receiveHeld(connection, message)) continue;
          socket.destroy();
          return;
        }
        const hello = message;
        if (!object(hello) || !keysOnly(hello, ['type', 'v', 'token']) || hello.type !== 'hello' || hello.v !== ROUTE_VERSION ||
            typeof hello.token !== 'string') { socket.destroy(); return; }
        const row = this.tokens.get(hello.token);
        // An unknown token, and a token whose previous connection is still up, are refused without an answer. A token
        // whose connection closed may connect again: the child's /reload and /new reconnect with the same token.
        if (!row || row.socket) { socket.destroy(); return; }
        token = hello.token;
        row.everConnected = true;
        row.socket = socket;
        clearTimeout(timer);
        const connection: Connection = {
          name: row.name, offStops: -1, peer: { name: row.name, cwd: row.cwd }, failed: false, answered: new Set(), pending: new Set(), held: new Map(),
        };
        this.connections.set(socket, connection);
        row.onConnected?.();
        this.events.onConnect?.(row.name);
        this.deliver(socket, connection);
      }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      const connection = this.connections.get(socket);
      if (connection) {
        for (const id of connection.pending) this.pendingDialogs.delete(id);
        connection.pending.clear();
      }
      if (token === undefined) return;
      const row = this.tokens.get(token);
      if (row?.socket !== socket) return;
      row.socket = undefined;
      this.connections.delete(socket);
      this.events.onDisconnect?.(row.name, connection?.peer);
    });
    socket.on('error', () => { /* the close that follows does the work */ });
  }
}

export interface RouteClientEvents {
  onState: (state: RouteState) => void;
  /** The user's answer to a request this session handed over with `hold`. */
  onDecide?: (id: string, allow: boolean) => void;
  onDisconnect: () => void;
}

export interface RouteConnection {
  close(): void;
  ask(question: DialogQuestion, events: DialogEvents): PendingDialog;
  /** Hand over a request for the user to decide later. False when the connection is gone. */
  hold(id: string, request: HeldRequest): boolean;
  release(id: string): void;
  decided(id: string, decision: HeldDecision): void;
}
interface PendingRouteDialog {
  question: DialogQuestion;
  events: DialogEvents;
  resolve(result: DialogResult): void;
  nextView: number;
}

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
    const connect = () => {
      if (settled) return;
      attempt++;
      const next = connectSocket(address.socket);
      socket = next;
      const lines = new LineBuffer();
      const pending = new Map<string, PendingRouteDialog>();
      // A shown, record or answer already written by the parent can cross our cancel on the wire. It is late, not a new question.
      const cancelled = new Map<string, PendingRouteDialog>();
      let connected = false;
      let opened = false;
      let broken = false;
      const disconnected = () => {
        for (const row of pending.values()) row.resolve({ kind: 'unavailable', reason: 'route' });
        pending.clear();
      };
      const send = (message: Record<string, unknown>): boolean => {
        if (next.destroyed) return false;
        try { next.write(`${JSON.stringify(message)}\n`); return true; } catch { return false; }
      };
      const connection: RouteConnection = {
        close: () => next.destroy(),
        hold: (id, request) => send({ type: 'hold', id, request }),
        release: id => { send({ type: 'release', id }); },
        decided: (id, decision) => { send({ type: 'decided', id, decision }); },
        ask: (question, dialogEvents) => {
          const id = randomUUID();
          let resolveDialog!: (result: DialogResult) => void;
          const result = new Promise<DialogResult>(done => { resolveDialog = done; });
          const invalid = dialogQuestionError(question);
          const line = `${JSON.stringify({ type: 'ask', id, ...question })}\n`;
          if (invalid || pending.size >= DIALOG_PENDING_LIMIT || next.destroyed || Buffer.byteLength(line, 'utf8') > ROUTE_LINE_BYTES) {
            resolveDialog({ kind: 'unavailable', reason: invalid === 'title-too-large' || Buffer.byteLength(line, 'utf8') > ROUTE_LINE_BYTES ? 'title-too-large' : invalid ? 'invalid' : next.destroyed ? 'route' : 'limit' });
            return { id, result, sent: false, cancel: () => {} };
          }
          pending.set(id, { question, events: dialogEvents, resolve: resolveDialog, nextView: 0 });
          try { next.write(line); }
          catch {
            pending.delete(id);
            resolveDialog({ kind: 'unavailable', reason: 'route' });
            return { id, result, sent: false, cancel: () => {} };
          }
          return {
            id, result, sent: true,
            cancel: (reason, result) => {
              const row = pending.get(id);
              if (!row) return;
              pending.delete(id);
              cancelled.set(id, row);
              if (cancelled.size > 64) cancelled.delete(cancelled.keys().next().value!);
              try { next.write(`${JSON.stringify({ type: 'cancel', id, reason })}\n`); } catch { /* the local result is already settled */ }
              row.resolve(result ?? { kind: reason });
            },
          };
        },
      };
      const dialogMessage = (value: unknown): boolean => {
        if (!object(value) || typeof value.id !== 'string') return false;
        const active = pending.get(value.id);
        const row = active ?? cancelled.get(value.id);
        if (!row) return false;
        const late = active === undefined;
        if (value.type === 'shown') {
          if (!keysOnly(value, ['type', 'id', 'view', 'dialog', 'dialogKind', 'queuedMs', 'shownBeforeMs']) ||
              typeof value.view !== 'number' || !Number.isInteger(value.view) || value.view !== row.nextView ||
              typeof value.queuedMs !== 'number' || !Number.isFinite(value.queuedMs) || value.queuedMs < 0 ||
              typeof value.shownBeforeMs !== 'number' || !Number.isFinite(value.shownBeforeMs) || value.shownBeforeMs < 0) return false;
          const expected = dialogView(row.question, value.view);
          if (!expected || value.dialog !== expected.dialog || value.dialogKind !== expected.dialogKind) return false;
          row.nextView++;
          if (!late) row.events.onShown?.({
            view: value.view, dialog: expected.dialog, dialogKind: expected.dialogKind,
            queuedMs: value.queuedMs, shownBeforeMs: value.shownBeforeMs,
          });
          return true;
        }
        if (value.type === 'record') {
          if (!keysOnly(value, ['type', 'id', 'view', 'dialog', 'dialogKind', 'decision', 'waitMs', 'queuedMs', 'shownMs', 'final']) ||
              typeof value.view !== 'number' || !Number.isInteger(value.view) || value.view < 0 || value.view >= row.nextView ||
              typeof value.decision !== 'string' || [...value.decision].length > DIALOG_CHOICE_CHARACTERS || typeof value.final !== 'boolean' ||
              typeof value.waitMs !== 'number' || !Number.isFinite(value.waitMs) || value.waitMs < 0 ||
              typeof value.queuedMs !== 'number' || !Number.isFinite(value.queuedMs) || value.queuedMs < 0 ||
              typeof value.shownMs !== 'number' || !Number.isFinite(value.shownMs) || value.shownMs < 0) return false;
          const expected = dialogView(row.question, value.view);
          if (!expected || value.dialog !== expected.dialog || value.dialogKind !== expected.dialogKind) return false;
          if (!late) row.events.onRecord?.({
            view: value.view, dialog: expected.dialog, dialogKind: expected.dialogKind, decision: value.decision,
            waitMs: value.waitMs, queuedMs: value.queuedMs, shownMs: value.shownMs, final: value.final,
          });
          return true;
        }
        if (value.type === 'answer') {
          if (!keysOnly(value, ['type', 'id', 'result', 'choice']) ||
              value.result !== 'chosen' && value.result !== 'closed' && value.result !== 'unavailable') return false;
          if (value.result === 'chosen') {
            const expected = dialogView(row.question, row.nextView - 1);
            if (!expected || typeof value.choice !== 'string' || !expected.choices.includes(value.choice)) return false;
            if (late) return true;
            pending.delete(value.id);
            row.resolve({ kind: 'chosen', choice: value.choice });
            return true;
          }
          if (value.choice !== undefined) return false;
          if (late) return true;
          pending.delete(value.id);
          row.resolve(value.result === 'closed' ? { kind: 'closed' } : { kind: 'unavailable', reason: 'ui' });
          return true;
        }
        return false;
      };
      const deliver = (line: Buffer): boolean => {
        let message: unknown;
        try { message = JSON.parse(line.toString('utf8')); } catch { return false; }
        if (object(message) && message.type === 'state') {
          try { events.onState(parseState(message)); }
          catch { return false; }
          return true;
        }
        if (object(message) && message.type === 'decide') {
          const id = heldId(message, ['allow']);
          if (id === undefined || typeof message.allow !== 'boolean') return false;
          events.onDecide?.(id, message.allow);
          return true;
        }
        return dialogMessage(message);
      };
      next.on('connect', () => {
        if (settled) return;
        connected = true;
        next.write(`${JSON.stringify({ type: 'hello', v: ROUTE_VERSION, token: address.token })}\n`);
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
        finish({ connection, first: state });
        // The caller reads the first state in the continuation of this promise; the rest of this chunk follows it.
        if (rest.length) queueMicrotask(() => {
          for (const line of rest) if (!deliver(line)) { next.destroy(); return; }
        });
      });
      next.on('close', () => {
        socket = undefined;
        if (opened) { disconnected(); events.onDisconnect(); return; }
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
