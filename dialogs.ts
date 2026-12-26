import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { validDefinitionScript } from './operations.ts';
import type { Records } from './records.ts';
import { numberedScript, ScriptView } from './script-view.ts';

export const DIALOG_TITLE_BYTES = 64 * 1024;
export const DIALOG_LINE_BYTES = 256 * 1024;
export const DIALOG_CHOICE_LIMIT = 6;
export const DIALOG_CHOICE_CHARACTERS = 200;
export const DIALOG_PENDING_LIMIT = 4;
/** The asking session ends a question at this deadline. The parent of a worker that stalled waits a little longer. */
export const DIALOG_DEADLINE_MS = 300_000;
const PARENT_DEADLINE_MS = DIALOG_DEADLINE_MS + 10_000;
const KEY_GRACE_MS = 150;

export const DIALOG_NAMES = [
  'network-get', 'network-send', 'network-extend', 'network-quota', 'read-directory', 'operation-define', 'operation-run',
  'operation-script', 'auditor-failure', 'host-child', 'subagent',
] as const;
export type DialogName = typeof DIALOG_NAMES[number];
export type DialogKind = 'view' | 'read';
export type DialogResult =
  | { kind: 'chosen'; choice: string }
  /** `stopped`: an off made the question pointless before it was answered. */
  | { kind: 'closed' | 'deadline' | 'cancelled' | 'stopped' }
  | { kind: 'unavailable'; reason?: 'title-too-large' | 'route' | 'ui' | 'invalid' | 'limit'; cause?: unknown };

/** Why a worker's question never reached a user, for the text its agent reads. */
export const unavailableText = (reason?: Extract<DialogResult, { kind: 'unavailable' }>['reason']): string =>
  reason === 'title-too-large' ? 'its dialog title is too large to send to the parent'
  : reason === 'limit' ? 'too many questions from this session are already waiting on the parent'
  : reason === 'invalid' ? 'the question could not be put in a form the parent accepts'
  : "the route or the parent's screen is unavailable";

export interface DialogContinuation {
  trigger: string;
  dialog: DialogName;
  title: string;
  choices: readonly string[];
  back: string;
  script?: string;
}
export interface DialogQuestion {
  dialog: DialogName;
  title: string;
  choices: readonly string[];
  continuation?: DialogContinuation;
}
export interface DialogShown {
  view: number;
  dialog: DialogName;
  dialogKind: DialogKind;
  queuedMs: number;
  shownBeforeMs: number;
}
export interface DialogRecord {
  view: number;
  dialog: DialogName;
  dialogKind: DialogKind;
  decision: string;
  waitMs: number;
  queuedMs: number;
  shownMs: number;
  final: boolean;
}
export interface DialogEvents {
  onShown?: (shown: DialogShown) => void;
  onRecord?: (record: DialogRecord) => void;
}
export interface PendingDialog {
  id: string;
  sent: boolean;
  result: Promise<DialogResult>;
  cancel(reason: 'deadline' | 'cancelled', result?: DialogResult): void;
}
export interface DialogRelay {
  ask(question: DialogQuestion, events: DialogEvents): PendingDialog;
}
export interface RemoteDialog {
  peer: { name: string; cwd: string };
  id: string;
  question: DialogQuestion;
  redact(text: string): string;
  shown(shown: DialogShown): void;
  record(record: DialogRecord): void;
  answer(result: DialogResult): void;
}

export const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export const keysOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const names = new Set<string>(DIALOG_NAMES);
const characters = (value: string) => [...value].length;
const validChoices = (value: unknown): value is string[] => Array.isArray(value) && value.length >= 1 && value.length <= DIALOG_CHOICE_LIMIT &&
  value.every(choice => typeof choice === 'string' && choice.length > 0 && characters(choice) <= DIALOG_CHOICE_CHARACTERS && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(choice));

export type DialogQuestionError = 'title-too-large' | 'script' | 'choices' | 'shape';
export function dialogQuestionError(value: unknown): DialogQuestionError | undefined {
  if (!object(value) || !keysOnly(value, ['dialog', 'title', 'choices', 'continuation']) || typeof value.dialog !== 'string' || !names.has(value.dialog) ||
      typeof value.title !== 'string' || !value.title) return 'shape';
  if (Buffer.byteLength(value.title, 'utf8') > DIALOG_TITLE_BYTES) return 'title-too-large';
  if (!validChoices(value.choices)) return 'choices';
  if (value.continuation === undefined) return undefined;
  const continuation = value.continuation;
  if (!object(continuation) || !keysOnly(continuation, ['trigger', 'dialog', 'title', 'choices', 'back', 'script']) ||
      typeof continuation.trigger !== 'string' || typeof continuation.dialog !== 'string' || !names.has(continuation.dialog) ||
      typeof continuation.title !== 'string' || !continuation.title || typeof continuation.back !== 'string') return 'shape';
  if (Buffer.byteLength(continuation.title, 'utf8') > DIALOG_TITLE_BYTES) return 'title-too-large';
  if (!validChoices(continuation.choices)) return 'choices';
  if (!value.choices.includes(continuation.trigger) || !continuation.choices.includes(continuation.back)) return 'shape';
  if (continuation.script !== undefined && !validDefinitionScript(continuation.script)) return 'script';
  return undefined;
}

/** Text from another session with its control and format characters spelled out. */
export const visible = (text: string, multiline: boolean) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
  multiline && character === '\n' ? character : `\\u{${character.codePointAt(0)!.toString(16)}}`);
/** Text the user decides on, with every character that a screen would hide or merge written as an escape. */
export const exact = (text: string) =>
  JSON.stringify(text).replace(/ (?= )|[^\P{Z} ]|[\p{C}\p{M}]/gu, character => `\\u{${character.codePointAt(0)!.toString(16)}}`);
export const dialogSourceTitle = (peer: { name: string; cwd: string }, title: string) =>
  `要求元: 作業者 ${visible(peer.name, false)}(${JSON.stringify(visible(peer.cwd, false))})。以下の「このセッション」はこの作業者のことです\n${visible(title, true)}\n(作業者 ${visible(peer.name, false)} からの問い)`;
const sourceQuestion = (peer: { name: string; cwd: string }, question: DialogQuestion): DialogQuestion => ({
  ...question,
  title: dialogSourceTitle(peer, question.title),
  ...(question.continuation ? { continuation: { ...question.continuation, title: dialogSourceTitle(peer, question.continuation.title) } } : {}),
});

export function dialogView(question: DialogQuestion, view: number) {
  if (view < 0) return undefined;
  const detail = view % 2 === 1 ? question.continuation : question;
  if (!detail) return undefined;
  return { dialog: detail.dialog, dialogKind: kindOf(detail.dialog), choices: detail.choices, title: detail.title, continuation: detail === question ? undefined : question.continuation };
}
const kindOf = (dialog: DialogName): DialogKind => dialog === 'operation-script' ? 'read' : 'view';
const eachView = (dialog: DialogName) => dialog === 'operation-define' || dialog === 'operation-run';
const decisionOf = (result: DialogResult) => result.kind === 'chosen' ? result.choice
  : result.kind === 'deadline' ? 'deadline' : result.kind === 'unavailable' ? (result.cause ? 'none' : 'unavailable') : 'none';
const expired = (entry: Entry): DialogResult => entry.remote ? { kind: 'unavailable', reason: 'route' } : { kind: 'deadline' };

interface Entry {
  ctx: ExtensionContext;
  question: DialogQuestion;
  signal?: AbortSignal;
  deadline?: number;
  stopped?: () => boolean;
  remote?: RemoteDialog;
  id?: string;
  worker?: string;
  state: 'queued' | 'active' | 'done';
  controller: AbortController;
  cancelResult?: DialogResult;
  queuedAt: number;
  initialQueuedMs?: number;
  shownTotal: number;
  nextView: number;
  recorded: boolean;
  timer?: ReturnType<typeof setTimeout>;
  abort?: () => void;
  resolve(result: DialogResult): void;
  done: Promise<DialogResult>;
}

async function openView(ctx: ExtensionContext, title: string, choices: readonly string[], script: string | undefined,
  back: string, signal: AbortSignal, dialog: DialogName): Promise<string | undefined> {
  if (!script) return ctx.ui.select(title, [...choices], { signal, ...(dialog === 'auditor-failure' ? {} : { blockedKind: 'permission' as const }) });
  let shown = false;
  let abort: (() => void) | undefined;
  const custom = ctx.ui.custom<string | undefined>((tui, _theme, _keybindings, done) => {
    shown = true;
    abort = () => done(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    return new ScriptView(tui, title, script, () => done(back));
  });
  try {
    const answer = await custom;
    return shown || signal.aborted ? answer
      : ctx.ui.select(`${title}\n${numberedScript(script, Number.MAX_SAFE_INTEGER).map(row => row.text).join('\n')}`, [back], { signal });
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}

async function showView(ctx: ExtensionContext, title: string, choices: readonly string[], script: string | undefined,
  back: string, signal: AbortSignal, dialog: DialogName): Promise<DialogResult> {
  if (!ctx.hasUI) return { kind: 'unavailable', reason: 'ui' };
  if (signal.aborted) return { kind: 'cancelled' };
  let abort: (() => void) | undefined;
  const interrupted = new Promise<DialogResult>(resolve => {
    abort = () => resolve({ kind: 'cancelled' });
    signal.addEventListener('abort', abort, { once: true });
  });
  let remove: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settling: ReturnType<typeof setImmediate> | undefined;
  const release = () => {
    clearTimeout(timer);
    clearImmediate(settling);
    remove?.();
    remove = undefined;
  };
  // Keys typed while the event loop was stalled, or a lone Esc that pi holds for up to 100 ms to see whether it starts a
  // sequence, arrive after the second is over. They still belong to the pause, so it ends a little later: the wait lets
  // Esc arrive, and the immediate runs after a stalled loop has read its input.
  const settle = () => { timer = setTimeout(() => { settling = setImmediate(release); }, KEY_GRACE_MS); };
  if (ctx.mode !== 'rpc' && typeof ctx.ui.onTerminalInput === 'function') {
    remove = ctx.ui.onTerminalInput(data => {
      if (/^\x1b(?:\[\d+;\d+;\d+t|\][^\x07]*(?:\x07|\x1b\\))$/.test(data)) return;
      clearTimeout(timer);
      clearImmediate(settling);
      timer = setTimeout(settle, 1000);
      return { consume: true };
    });
    timer = setTimeout(settle, 1000);
    title += '\n(開いて 1 秒、入力が途切れるまで、キーは効きません)';
  }
  const opened = openView(ctx, title, choices, script, back, signal, dialog).then(choice =>
    choice === undefined ? { kind: 'closed' } as const
      : choices.includes(choice) ? { kind: 'chosen', choice } as const
      : { kind: 'unavailable', reason: 'ui' } as const,
  (cause: unknown) => ({ kind: 'unavailable', reason: 'ui', cause } as const));
  try { return await Promise.race([opened, interrupted]); }
  finally { release(); if (abort) signal.removeEventListener('abort', abort); }
}

class DialogQueue {
  private entries: Entry[] = [];
  private active: Entry | undefined;
  private closed = false;
  private readonly records: Records | undefined;

  constructor(records: Records | undefined) { this.records = records; }

  enqueue(ctx: ExtensionContext, question: DialogQuestion, options: {
    signal?: AbortSignal; stopped?: () => boolean; deadline?: number; remote?: RemoteDialog; id?: string; worker?: string;
  } = {}): Promise<DialogResult> {
    if (options.signal?.aborted) return Promise.resolve({ kind: 'cancelled' });
    if (options.deadline !== undefined && options.deadline <= Date.now()) return Promise.resolve({ kind: 'deadline' });
    if (this.closed) return Promise.resolve(options.remote ? { kind: 'unavailable', reason: 'route' } : { kind: 'cancelled' });
    let resolve!: (result: DialogResult) => void;
    const done = new Promise<DialogResult>(done => { resolve = done; });
    const entry: Entry = {
      ctx, question, stopped: options.stopped, signal: options.signal, deadline: options.deadline, remote: options.remote, id: options.id, worker: options.worker,
      state: 'queued', controller: new AbortController(), queuedAt: Date.now(), shownTotal: 0, nextView: 0, recorded: false, resolve, done,
    };
    if (options.signal) {
      entry.abort = () => this.cancel(entry, { kind: 'cancelled' });
      options.signal.addEventListener('abort', entry.abort, { once: true });
    }
    if (options.deadline !== undefined) {
      entry.timer = setTimeout(() => this.cancel(entry, expired(entry)), Math.max(0, options.deadline - Date.now()));
    }
    this.entries.push(entry);
    this.pump();
    return done;
  }

  cancelRemote(peer: { name: string; cwd: string }, id: string, result: DialogResult): void {
    for (const entry of [...this.entries, ...(this.active ? [this.active] : [])]) {
      if (entry.remote?.peer === peer && entry.id === id) { this.cancel(entry, result); return; }
    }
  }

  removePeer(peer: { name: string; cwd: string }): void {
    for (const entry of [...this.entries, ...(this.active ? [this.active] : [])]) {
      if (entry.remote?.peer === peer) this.cancel(entry, { kind: 'unavailable', reason: 'route' });
    }
  }

  close(): Promise<void> {
    this.closed = true;
    const all = [...this.entries, ...(this.active ? [this.active] : [])];
    for (const entry of all) this.cancel(entry, entry.remote ? { kind: 'unavailable', reason: 'route' } : { kind: 'cancelled' });
    return Promise.all(all.map(entry => entry.done)).then(() => {});
  }

  private cancel(entry: Entry, result: DialogResult): void {
    if (entry.state === 'done') return;
    entry.cancelResult ??= result;
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.state === 'queued') {
      this.entries.splice(this.entries.indexOf(entry), 1);
      this.recordWithoutView(entry, entry.cancelResult);
      this.finish(entry, entry.cancelResult);
      return;
    }
    entry.controller.abort();
  }

  private pump(): void {
    if (this.closed || this.active) return;
    const entry = this.entries.shift();
    if (!entry) return;
    entry.state = 'active';
    this.active = entry;
    void this.run(entry).catch(() => {
      if (entry.state !== 'done') {
        const result = entry.cancelResult ?? { kind: 'unavailable', reason: 'ui' } as DialogResult;
        this.recordWithoutView(entry, result);
        this.finish(entry, result);
      }
    }).finally(() => {
      if (this.active === entry) this.active = undefined;
      this.pump();
    });
  }

  private async run(entry: Entry): Promise<void> {
    for (;;) {
      const ended = entry.deadline !== undefined && Date.now() >= entry.deadline ? expired(entry)
        : entry.stopped?.() ? { kind: 'stopped' } as const : undefined;
      if (ended) {
        this.recordWithoutView(entry, ended);
        this.finish(entry, ended);
        return;
      }
      const view = entry.nextView++;
      const { dialog, dialogKind, choices, title, continuation } = dialogView(entry.question, view)!;
      entry.initialQueuedMs ??= Date.now() - entry.queuedAt;
      // Only the first view of a question recorded view by view carries the time it waited in the queue.
      const queuedMs = eachView(entry.question.dialog) && view > 0 ? 0 : entry.initialQueuedMs;
      const started = Date.now();
      entry.remote?.shown({ view, dialog, dialogKind, queuedMs, shownBeforeMs: entry.shownTotal });
      const opened = await showView(entry.ctx, title, choices, continuation?.script, continuation?.back ?? '', entry.controller.signal, dialog);
      const result = entry.cancelResult ?? (entry.signal?.aborted ? { kind: 'cancelled' } as const
        : entry.deadline !== undefined && Date.now() >= entry.deadline ? expired(entry) : opened);
      const shownMs = Math.max(0, Date.now() - started);
      entry.shownTotal += shownMs;
      const final = result.kind !== 'chosen' || result.choice !== (continuation?.back ?? entry.question.continuation?.trigger);
      if (eachView(entry.question.dialog) || final) {
        const shown = eachView(entry.question.dialog) ? shownMs : entry.shownTotal;
        this.emit(entry, {
          view, dialog, dialogKind, decision: decisionOf(result), queuedMs, shownMs: shown,
          waitMs: queuedMs + shown, final,
        });
      }
      if (final) { this.finish(entry, result); return; }
    }
  }

  private recordWithoutView(entry: Entry, result: DialogResult): void {
    // Every view that was shown already has its own record.
    if (entry.recorded) return;
    const queuedMs = entry.initialQueuedMs ?? Math.max(0, Date.now() - entry.queuedAt);
    this.emit(entry, {
      view: entry.nextView, dialog: entry.question.dialog, dialogKind: 'view', decision: decisionOf(result),
      queuedMs, shownMs: entry.shownTotal, waitMs: queuedMs + entry.shownTotal, final: true,
    });
  }

  private emit(entry: Entry, record: DialogRecord): void {
    entry.recorded = true;
    this.records?.dialog(record.dialog, record.decision, record.waitMs, record.dialogKind, {
      ...(entry.id ? { id: entry.id } : {}), ...(entry.worker ? { worker: entry.worker } : {}),
      queuedMs: record.queuedMs, shownMs: record.shownMs,
    });
    // A script record belongs to the side that displayed it, not to the worker that supplied it.
    if (record.dialogKind === 'view' && record.view < entry.nextView) entry.remote?.record(record);
  }

  private finish(entry: Entry, result: DialogResult): void {
    if (entry.state === 'done') return;
    entry.state = 'done';
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.abort) entry.signal?.removeEventListener('abort', entry.abort);
    entry.remote?.answer(result);
    entry.resolve(result);
  }
}

export interface DialogServiceOptions {
  records?: Records;
  worker?: () => boolean;
  relay?: () => DialogRelay | undefined;
  canRelay?: () => boolean;
}

export class DialogService {
  private queue: DialogQueue;
  private readonly worker: () => boolean;
  private readonly relay: () => DialogRelay | undefined;
  private readonly canRelay: () => boolean;
  private readonly records: Records | undefined;
  private context: ExtensionContext | undefined;
  private closed = false;
  private readonly relayed = new Set<{ stopped?: () => boolean; settle(result: DialogResult): void }>();
  private readonly relayWaits = new Set<Promise<void>>();

  constructor(options: DialogServiceOptions = {}) {
    this.records = options.records;
    this.queue = new DialogQueue(options.records);
    this.worker = options.worker ?? (() => false);
    this.relay = options.relay ?? (() => undefined);
    this.canRelay = options.canRelay ?? (() => false);
  }

  attach(ctx: ExtensionContext): void {
    if (this.closed) { this.queue = new DialogQueue(this.records); this.closed = false; }
    this.context = ctx;
  }
  canAsk(ctx: ExtensionContext): boolean { return this.worker() ? !!this.relay() && this.canRelay() : ctx.hasUI; }

  ask(ctx: ExtensionContext, question: DialogQuestion, options: { signal?: AbortSignal; stopped?: () => boolean; deadline?: number } = {}): Promise<DialogResult> {
    if (this.closed) return Promise.resolve({ kind: 'cancelled' });
    if (!this.worker()) return this.queue.enqueue(ctx, question, options);
    const result = this.askParent(question, options);
    const wait = result.then(() => {}, () => {});
    this.relayWaits.add(wait);
    void wait.finally(() => this.relayWaits.delete(wait));
    return result;
  }

  receive(remote: RemoteDialog): void {
    const ctx = this.context;
    if (!ctx) { remote.answer({ kind: 'unavailable', reason: 'route' }); return; }
    const redact = (text: string) => remote.redact(text);
    const peer = { name: redact(remote.peer.name), cwd: redact(remote.peer.cwd) };
    const question = remote.question;
    const displayed: DialogQuestion = {
      ...question,
      title: redact(question.title),
      ...(question.continuation ? { continuation: {
        ...question.continuation,
        title: redact(question.continuation.title),
        ...(question.continuation.script !== undefined ? { script: redact(question.continuation.script) } : {}),
      } } : {}),
    };
    void this.queue.enqueue(ctx, sourceQuestion(peer, displayed), {
      remote, deadline: Date.now() + PARENT_DEADLINE_MS, id: remote.id, worker: peer.name,
    });
  }

  cancelRemote(peer: { name: string; cwd: string }, id: string, reason: 'deadline' | 'cancelled' | 'unavailable'): void {
    this.queue.cancelRemote(peer, id, { kind: reason });
  }

  removePeer(peer: { name: string; cwd: string }): void { this.queue.removePeer(peer); }

  /** Take back the questions an off made pointless, so they do not wait on the parent's screen for an answer nobody uses. */
  withdrawStopped(): void {
    for (const row of [...this.relayed]) if (row.stopped?.()) row.settle({ kind: 'stopped' });
  }

  close(): Promise<void> {
    this.closed = true;
    this.context = undefined;
    for (const row of [...this.relayed]) row.settle({ kind: 'unavailable', reason: 'route' });
    return Promise.all([this.queue.close(), ...this.relayWaits]).then(() => {});
  }

  private async askParent(question: DialogQuestion, options: { signal?: AbortSignal; stopped?: () => boolean; deadline?: number }): Promise<DialogResult> {
    if (options.signal?.aborted) return { kind: 'cancelled' };
    const deadline = options.deadline ?? Date.now() + DIALOG_DEADLINE_MS;
    if (deadline <= Date.now()) return { kind: 'deadline' };
    if (options.stopped?.()) return { kind: 'stopped' };
    const relay = this.relay();
    if (!relay || !this.canRelay()) return { kind: 'unavailable', reason: 'route' };
    const started = Date.now();
    let current: (DialogShown & { started: number }) | undefined;
    let sawView = false;
    let finalRecord = false;
    let pending: PendingDialog;
    const events: DialogEvents = {
      onShown: shown => { current = { ...shown, started: Date.now() }; sawView = true; },
      onRecord: record => {
        if (record.dialogKind === 'view') this.writeRelayRecord(pending.id, record);
        if (current?.view === record.view) current = undefined;
        if (record.final) finalRecord = true;
      },
    };
    try { pending = relay.ask(question, events); }
    catch { return { kind: 'unavailable', reason: 'route' }; }
    if (!pending.sent) return pending.result;
    const cancel = () => pending.cancel('cancelled');
    const row = { stopped: options.stopped, settle: (result: DialogResult) => pending.cancel('cancelled', result) };
    this.relayed.add(row);
    if (options.signal) options.signal.addEventListener('abort', cancel, { once: true });
    // Never unref'd: a --print worker with nothing else to wait on must stay alive until its question is settled.
    const timer = setTimeout(() => pending.cancel('deadline'), Math.max(0, deadline - Date.now()));
    try {
      const answer = await pending.result;
      const result = (answer.kind === 'chosen' || answer.kind === 'closed') && Date.now() >= deadline ? { kind: 'deadline' } as const : answer;
      if (!finalRecord && result.kind !== 'chosen' && result.kind !== 'closed') {
        if (current && current.dialogKind === 'view') {
          const shownMs = Math.max(0, Date.now() - current.started) + (eachView(question.dialog) ? 0 : current.shownBeforeMs);
          this.writeRelayRecord(pending.id, {
            view: current.view, dialog: current.dialog, dialogKind: 'view', decision: decisionOf(result),
            queuedMs: current.queuedMs, shownMs, waitMs: current.queuedMs + shownMs, final: true,
          });
        } else if (!sawView) {
          const queuedMs = Math.max(0, Date.now() - started);
          this.writeRelayRecord(pending.id, {
            view: 0, dialog: question.dialog, dialogKind: 'view', decision: decisionOf(result),
            queuedMs, shownMs: 0, waitMs: queuedMs, final: true,
          });
        }
      }
      return result;
    } finally {
      clearTimeout(timer);
      this.relayed.delete(row);
      if (options.signal) options.signal.removeEventListener('abort', cancel);
    }
  }

  private writeRelayRecord(id: string, record: DialogRecord): void {
    this.records?.dialog(record.dialog, record.decision, record.waitMs, record.dialogKind, {
      id, queuedMs: record.queuedMs, shownMs: record.shownMs,
    });
  }
}
