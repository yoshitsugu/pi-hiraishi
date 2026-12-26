import { randomInt, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { exact, keysOnly, object, visible } from './dialogs.ts';
import { isNetworkMode, MAX_GRANT_MINUTES, networkDenialActions, normalizeHost, readDenialActions, type NetworkDenialCode, type NetworkMode, type ReadDenialCode } from './policy.ts';
import { recordText, type Records } from './records.ts';

/** How many requests one session may hold. A worker's count on their own, on both ends of the route. */
export const HELD_LIMIT = 16;
const REASON_CHARACTERS = 300;
// Without 0, o, 1, l and i, which are easily read as one another.
const CODE_CHARACTERS = '23456789abcdefghjkmnpqrstuvwxyz';
/** What the user types to name a held request: random, so a code read before pi was restarted names a later one only by chance. */
export const heldCode = (): string => Array.from({ length: 4 }, () => CODE_CHARACTERS[randomInt(CODE_CHARACTERS.length)]).join('');

type Asked = { readonly minutes: number; readonly reason: string };
/**
 * One grant the user is asked for, as values only. The dialog shows it, and it is all that a held request keeps: the call
 * that asked has ended, and an allow runs the rules from the start.
 */
export type HeldRequest = Asked & (
  | { readonly effect: 'get'; readonly host: string }
  /** `ceiling` is there when the grant opens more than the session's highest mode. */
  | { readonly effect: 'send'; readonly host: string; readonly ceiling?: NetworkMode }
  | { readonly effect: 'read'; readonly path: string });
/** What a request is about, for the record and to find the request for the same thing. */
export const targetOf = (request: HeldRequest): string => request.effect === 'read' ? request.path : request.host;
/** What the user decides, on one line. The dialog and the held list both show this, so neither says less than the other. */
export const describeRequest = (request: HeldRequest, worker?: HeldRow['worker']): string => {
  const what = request.effect === 'read' ? exact(request.path) : `https://${request.host}/`;
  const notes = request.effect === 'read' ? ['中のファイルとフォルダをすべて読める。書き込みはできない']
    : request.effect === 'send' ? ['すべてのメソッド。リモートを変えうる', ...(request.ceiling ? [`このセッションの上限 ${request.ceiling} を超える`] : [])] : [];
  return `${request.effect} ${what}(${[`${Number(request.minutes.toFixed(2))}分`, ...notes, ...(worker ? [`作業者 ${worker.name}(${JSON.stringify(worker.cwd)})`] : [])].join('、')})`;
};
/** The worker a row belongs to, one object per connection. A row without one is this session's own. */
export interface HeldPeer { readonly name: string; readonly cwd: string }
export interface HeldRow {
  readonly id: string; readonly code: string; readonly at: number; readonly request: HeldRequest;
  readonly peer?: HeldPeer;
  /** The worker's name and directory as they are shown and recorded. */
  readonly worker?: { readonly name: string; readonly cwd: string };
  /** The user's answer is on its way to the worker. */
  readonly deciding?: true;
}

/** `stopped` and `not-ready` leave the request held; the others end it. `open` is an allow of what was open already. */
export type HeldDecision = { readonly outcome: 'granted' | 'open' | 'denied' | 'stopped' | 'not-ready' } | { readonly outcome: 'rules'; readonly code: NetworkDenialCode | ReadDenialCode };
export const settled = (decision: HeldDecision): boolean => decision.outcome !== 'stopped' && decision.outcome !== 'not-ready';

export function parseHeldRequest(value: unknown): HeldRequest | undefined {
  if (!object(value)) return undefined;
  const { effect, host, path, minutes, reason, ceiling } = value;
  if (typeof minutes !== 'number' || !(minutes > 0 && minutes <= MAX_GRANT_MINUTES) || typeof reason !== 'string' || reason.length > REASON_CHARACTERS + 1) return undefined;
  if (effect === 'read')
    return keysOnly(value, ['effect', 'path', 'minutes', 'reason']) && typeof path === 'string' && isAbsolute(path) && path.length <= 4096 ? { effect, path, minutes, reason } : undefined;
  if (typeof host !== 'string' || normalizeHost(host) !== host) return undefined;
  if (effect === 'get') return keysOnly(value, ['effect', 'host', 'minutes', 'reason']) ? { effect, host, minutes, reason } : undefined;
  if (effect !== 'send' || !keysOnly(value, ['effect', 'host', 'minutes', 'reason', 'ceiling']) || ceiling !== undefined && !isNetworkMode(ceiling)) return undefined;
  return { effect, host, minutes, reason, ...(ceiling ? { ceiling } : {}) };
}
export function parseHeldDecision(value: unknown): HeldDecision | undefined {
  if (!object(value) || !keysOnly(value, ['outcome', 'code'])) return undefined;
  if (value.outcome === 'rules') {
    return typeof value.code === 'string' && (Object.hasOwn(networkDenialActions, value.code) || Object.hasOwn(readDenialActions, value.code))
      ? { outcome: 'rules', code: value.code as NetworkDenialCode | ReadDenialCode } : undefined;
  }
  return value.code === undefined && (value.outcome === 'granted' || value.outcome === 'open' || value.outcome === 'denied' || value.outcome === 'stopped' || value.outcome === 'not-ready')
    ? { outcome: value.outcome } : undefined;
}

export interface HeldOptions {
  records?: Records;
  worker: () => boolean;
  /** For the tests: the codes to use instead of random ones. */
  newCode?: () => string;
  /** A worker's connection to the session that shows its requests. False when the request cannot be handed over. */
  toParent: () => { hold(id: string, request: HeldRequest): boolean; release(id: string): void; decided(id: string, decision: HeldDecision): void } | undefined;
  /** Hand the user's answer to the worker that holds the request. */
  toWorker: (peer: HeldPeer, id: string, allow: boolean) => void;
  /** Whether the user stopped this session. Its workers are stopped with it, whatever they have heard so far. */
  stopped: () => boolean;
  /** Run the rules for a request of this session and apply the user's answer. */
  decide: (request: HeldRequest, allow: boolean) => HeldDecision;
  /** Hide the route's tokens in a worker's text. */
  redact: (text: string) => string;
  notify: (text: string) => void;
  /** The number of rows changed. */
  changed: () => void;
}

/**
 * The get, send and read requests whose dialog ran out of time, for the user to decide later. A session holds its own; the
 * session with the user also lists those of its workers, and only there can they be decided. The session that asked
 * always runs the rules itself, so an answer never changes what another session may do.
 */
export class HeldRequests {
  private rows: readonly HeldRow[] = [];
  private readonly options: HeldOptions;
  constructor(options: HeldOptions) { this.options = options; }

  get count(): number { return this.rows.length; }

  /** Keep a request that ran out of time. False when it is not held and ends as refused. */
  hold(request: HeldRequest): boolean {
    const values = { ...request, reason: recordText(this.options.redact(request.reason), REASON_CHARACTERS) };
    this.release(row => row.request.effect === request.effect && targetOf(row.request) === targetOf(request));
    if (this.rows.filter(row => !row.peer).length >= HELD_LIMIT) return false;
    const id = randomUUID();
    if (this.options.worker() && !this.options.toParent()?.hold(id, values)) return false;
    this.add(id, values);
    return true;
  }

  /** Take back this session's requests that were decided another way. */
  settle(decided: (request: HeldRequest) => boolean): void { this.release(row => decided(row.request)); }

  /** A worker's request, as it arrived on the route. False for one over the limit or already there, which its worker never sends. */
  receive(peer: HeldPeer, id: string, request: HeldRequest): boolean {
    if (this.find(peer, id) || this.rows.filter(row => row.peer === peer).length >= HELD_LIMIT) return false;
    this.add(id, { ...request, reason: this.options.redact(request.reason) }, peer);
    return true;
  }

  /** The worker took its request back: it was asked again or decided another way. */
  released(peer: HeldPeer, id: string): void {
    const row = this.find(peer, id);
    if (!row) return;
    this.drop(row, 'dropped');
    if (row.deciding) this.options.notify(`Hiraishi: 保留 ${row.code} は、作業者が先に取り下げました。`);
  }

  /** The user's answer reached the worker that holds the request. */
  receiveAnswer(id: string, allow: boolean): void {
    const row = this.find(undefined, id);
    if (!row) return;
    this.options.toParent()?.decided(id, this.apply(row, allow));
  }

  /** The worker's reply to the user's answer. */
  decided(peer: HeldPeer, id: string, decision: HeldDecision): void {
    const row = this.find(peer, id);
    if (row?.deciding) this.report(row, decision);
  }

  /** `/hiraishi allow <code>` and `/hiraishi deny <code>`. Returns what to say when nothing was decided. */
  answer(argument: string, allow: boolean): string | undefined {
    const verb = allow ? 'allow' : 'deny';
    if (this.options.worker()) {
      this.options.records?.denial('held', `${verb} ${argument}`, 'worker');
      return '作業者の保留は、親の画面で決めてください。この画面からは決められません。';
    }
    const row = this.rows.find(row => row.code === argument);
    if (!row) {
      const codes = this.rows.map(row => row.code).join('、');
      return `符号を指定してください: /hiraishi ${verb} <符号>(${codes ? `今の保留: ${codes}` : '今は保留がありません'})`;
    }
    if (row.deciding) return `保留 ${row.code} は、作業者の返事を待っています。`;
    if (row.peer) {
      if (allow && this.options.stopped()) { this.report(row, { outcome: 'stopped' }); return undefined; }
      this.replace({ ...row, deciding: true });
      this.options.toWorker(row.peer, row.id, allow);
      return undefined;
    }
    this.report(row, this.apply(row, allow));
    return undefined;
  }

  /** The connections of these workers ended; without a name, every worker's. */
  removePeer(peer?: HeldPeer): void {
    const rows = this.rows.filter(row => row.peer && (!peer || row.peer === peer));
    for (const row of rows) this.drop(row, 'dropped');
    if (peer && rows.length) this.options.notify(`Hiraishi: 作業者 ${rows[0]!.worker!.name} との接続が切れたので、保留 ${rows.map(row => row.code).join('、')} は消えました。`);
  }

  clear(): void { for (const row of this.rows) this.drop(row, 'dropped'); }

  /** The rows of the `/hiraishi` screen. */
  lines(now = Date.now()): string[] {
    if (!this.count) return [];
    const worker = this.options.worker();
    return [`保留: ${this.count} 件(${worker ? '親の画面で決める' : '許可: /hiraishi allow <符号>、拒否: /hiraishi deny <符号>'})`,
      ...this.rows.map(row => `- ${worker ? '' : `${row.code}: `}${describeRequest(row.request, row.worker)}、${Math.max(0, Math.floor((now - row.at) / 60_000))}分前、理由: ${recordText(row.request.reason, REASON_CHARACTERS)}`)];
  }

  private find(peer: HeldPeer | undefined, id: string): HeldRow | undefined { return this.rows.find(row => row.id === id && row.peer === peer); }
  private replace(row: HeldRow): void { this.rows = this.rows.map(old => old.code === row.code ? row : old); }

  private add(id: string, request: HeldRequest, peer?: HeldPeer): void {
    const shown = (text: string) => visible(this.options.redact(text), false);
    let code: string;
    do code = (this.options.newCode ?? heldCode)(); while (this.rows.some(row => row.code === code));
    const row: HeldRow = {
      id, code, at: Date.now(), request,
      ...(peer ? { peer, worker: { name: shown(peer.name), cwd: shown(peer.cwd) } } : {}),
    };
    this.rows = [...this.rows, row];
    this.record(row, 'held');
    this.options.changed();
    if (!this.options.worker())
      this.options.notify(`Hiraishi: 時間切れの要求を保留にしました。${row.code}: ${describeRequest(row.request, row.worker)}。許可: /hiraishi allow ${row.code}、拒否: /hiraishi deny ${row.code}`);
  }

  private drop(row: HeldRow, outcome: string): void {
    this.rows = this.rows.filter(other => other.code !== row.code);
    this.record(row, outcome);
    this.options.changed();
  }

  /** Take back rows of this session's own, telling the parent that lists them. */
  private release(gone: (row: HeldRow) => boolean): void {
    for (const row of this.rows.filter(row => !row.peer && gone(row))) {
      this.drop(row, 'dropped');
      if (this.options.worker()) this.options.toParent()?.release(row.id);
    }
  }

  /** Decide a row of this session's own. It leaves the list first, so the grant it makes does not take it back. */
  private apply(row: HeldRow, allow: boolean): HeldDecision {
    const before = this.rows;
    this.rows = before.filter(other => other !== row);
    let decision: HeldDecision | undefined;
    try { decision = this.options.decide(row.request, allow); }
    finally { if (!decision || !settled(decision)) this.rows = before; }
    if (settled(decision)) { this.record(row, decision.outcome); this.options.changed(); }
    return decision;
  }

  /** Tell the user what became of the answer, and close a worker's row once it is settled. */
  private report(row: HeldRow, decision: HeldDecision): void {
    const { request, code } = row;
    if (row.peer) {
      if (settled(decision)) this.drop(row, decision.outcome);
      else { const { deciding: _, ...waiting } = row; this.replace(waiting); }
    }
    const where = row.peer ? '親と作業者の両方で ' : '';
    const target = request.effect === 'read' ? `${exact(request.path)} の読み取り` : request.effect === 'send' ? `https://${request.host}/ への送信` : `https://${request.host}/`;
    this.options.notify(`Hiraishi: ${decision.outcome === 'granted' ? `保留 ${code} を許可しました: ${describeRequest(row.request, row.worker)}。エージェントに知らせを送りました。`
      : decision.outcome === 'denied' ? `保留 ${code} を拒否しました。このあとも ${target} を拒否し続けます。`
      : decision.outcome === 'stopped' ? `off の間は許可できません。保留 ${code} は残っています。${where}/hiraishi on を打ってから、もう一度許可してください。`
      : decision.outcome === 'open' ? `保留 ${code} の${request.effect === 'read' ? 'フォルダは、すでに読めます' : '宛先は、今のモードか付与ですでに通ります'}。新しい付与は作っていません。エージェントに知らせを送りました。`
      : decision.outcome === 'not-ready' ? `今は受け取れません。会話の要約中、エージェントの応答の切れ目、サンドボックスの切り替え中か、サンドボックスが使えない状態です。保留 ${code} は残っています。少し待ってから、もう一度決めてください。`
      : `保留 ${code} は許可できません。今の規則が ${describeRequest(row.request, row.worker)} を拒否します(${decision.outcome === 'rules' ? decision.code : ''})。一覧から外しました。`}`);
  }

  private record(row: HeldRow, outcome: string): void {
    this.options.records?.held(row.request.effect, targetOf(row.request), { id: row.id, outcome, ...(row.worker ? { worker: row.worker.name } : {}) });
  }
}
