import { randomUUID } from 'node:crypto';
import { keysOnly, object } from './dialogs.ts';
import { MAX_GRANT_MINUTES, networkDenialActions, normalizeHost, type NetworkDenialCode } from './policy.ts';
import { recordText, type Records } from './records.ts';

/** How many requests one session may hold. A worker's count on their own, on both ends of the route. */
export const HELD_LIMIT = 16;
const REASON_CHARACTERS = 300;

/** What a held request keeps: values only. The call that asked has ended, and an allow runs the rules from the start. */
export interface HeldRequest { readonly effect: 'get' | 'send'; readonly host: string; readonly minutes: number; readonly reason: string }
/** The worker a row belongs to, one object per connection. A row without one is this session's own. */
export interface HeldPeer { readonly name: string }
export interface HeldRow {
  readonly id: string; readonly number: number; readonly at: number; readonly request: HeldRequest;
  readonly peer?: HeldPeer;
  /** The worker's name as it is shown and recorded. */
  readonly worker?: string;
  /** The user's answer is on its way to the worker. */
  readonly deciding?: true;
}
/** `last` only grows: a number names one request for as long as the session lives, so an old number never allows a new one. */
export interface HeldList { readonly last: number; readonly rows: readonly HeldRow[] }

/** `stopped` and `not-ready` leave the request held; the others end it. */
export type HeldDecision = { readonly outcome: 'granted' | 'denied' | 'stopped' | 'not-ready' } | { readonly outcome: 'rules'; readonly code: NetworkDenialCode };
export const settled = (decision: HeldDecision): boolean => decision.outcome !== 'stopped' && decision.outcome !== 'not-ready';

export const emptyHeld: HeldList = { last: 0, rows: [] };
export const addHeld = (list: HeldList, row: Omit<HeldRow, 'number'>): HeldList =>
  ({ last: list.last + 1, rows: [...list.rows, { ...row, number: list.last + 1 }] });
export const removeHeld = (list: HeldList, gone: (row: HeldRow) => boolean): HeldList => ({ ...list, rows: list.rows.filter(row => !gone(row)) });

export function parseHeldRequest(value: unknown): HeldRequest | undefined {
  if (!object(value) || !keysOnly(value, ['effect', 'host', 'minutes', 'reason']) || value.effect !== 'get' && value.effect !== 'send' ||
      typeof value.host !== 'string' || normalizeHost(value.host) !== value.host ||
      typeof value.minutes !== 'number' || !(value.minutes > 0 && value.minutes <= MAX_GRANT_MINUTES) ||
      typeof value.reason !== 'string' || value.reason.length > REASON_CHARACTERS + 1) return undefined;
  return { effect: value.effect, host: value.host, minutes: value.minutes, reason: value.reason };
}
export function parseHeldDecision(value: unknown): HeldDecision | undefined {
  if (!object(value) || !keysOnly(value, ['outcome', 'code'])) return undefined;
  if (value.outcome === 'rules') {
    return typeof value.code === 'string' && Object.hasOwn(networkDenialActions, value.code) ? { outcome: 'rules', code: value.code as NetworkDenialCode } : undefined;
  }
  return value.code === undefined && (value.outcome === 'granted' || value.outcome === 'denied' || value.outcome === 'stopped' || value.outcome === 'not-ready')
    ? { outcome: value.outcome } : undefined;
}

const describe = ({ request, worker }: HeldRow): string =>
  `${request.effect} https://${request.host}/(${Number(request.minutes.toFixed(2))}分${worker !== undefined ? `、作業者 ${worker}` : ''})`;

export interface HeldOptions {
  records?: Records;
  worker: () => boolean;
  /** A worker's connection to the session that shows its requests. False when the request cannot be handed over. */
  toParent: () => { hold(id: string, request: HeldRequest): boolean; release(id: string): void; decided(id: string, decision: HeldDecision): void } | undefined;
  /** Hand the user's answer to the worker that holds the request. */
  toWorker: (peer: HeldPeer, id: string, allow: boolean) => void;
  /** Run the rules for a request of this session and apply the user's answer. */
  decide: (request: HeldRequest, allow: boolean) => HeldDecision;
  /** Hide the route's tokens in a worker's text. */
  redact: (text: string) => string;
  notify: (text: string) => void;
  /** The number of rows changed. */
  changed: () => void;
}

/**
 * The get and send requests whose dialog ran out of time, for the user to decide later. A session holds its own; the
 * session with the user also lists those of its workers, and only there can they be decided. The session that asked
 * always runs the rules itself, so an answer never changes what another session may do.
 */
export class HeldRequests {
  private list: HeldList = emptyHeld;
  private readonly options: HeldOptions;
  constructor(options: HeldOptions) { this.options = options; }

  get count(): number { return this.list.rows.length; }

  /** Keep a request that ran out of time. False when it is not held and ends as refused. */
  hold(request: HeldRequest): boolean {
    const values = { ...request, reason: recordText(request.reason, REASON_CHARACTERS) };
    this.release(row => row.request.effect === request.effect && row.request.host === request.host);
    if (this.list.rows.filter(row => !row.peer).length >= HELD_LIMIT) return false;
    const id = randomUUID();
    if (this.options.worker() && !this.options.toParent()?.hold(id, values)) return false;
    this.add(id, values);
    return true;
  }

  /** The user or the auditor decided the same destination another way: an allow of the old request would say nothing new. */
  settle(effect: HeldRequest['effect'], host: string, granted: boolean): void {
    // Granting a send opens reads too, and refusing the destination, which a get names, closes both.
    this.release(row => row.request.host === host && (row.request.effect === effect || effect === (granted ? 'send' : 'get')));
  }

  /** A worker's request, as it arrived on the route. */
  receive(peer: HeldPeer, id: string, request: HeldRequest): void {
    this.add(id, { ...request, reason: this.options.redact(request.reason) }, peer);
  }

  /** The worker took its request back: it was asked again or decided another way. */
  released(peer: HeldPeer, id: string): void {
    const row = this.find(peer, id);
    if (!row) return;
    this.drop(row, 'dropped');
    if (row.deciding) this.options.notify(`Hiraishi: 保留 ${row.number} は、作業者が先に取り下げました。`);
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
    if (row) this.report(row, decision);
  }

  /** `/hiraishi allow <number>` and `/hiraishi deny <number>`. Returns what to say when nothing was decided. */
  answer(argument: string, allow: boolean): string | undefined {
    const verb = allow ? 'allow' : 'deny';
    if (this.options.worker()) {
      this.options.records?.denial('held', `${verb} ${argument}`, 'worker');
      return '作業者の保留は、親の画面で決めてください。この画面からは決められません。';
    }
    const row = /^\d+$/.test(argument) ? this.list.rows.find(row => row.number === Number(argument)) : undefined;
    if (!row) {
      const numbers = this.list.rows.map(row => row.number).join('、');
      return `番号を指定してください: /hiraishi ${verb} <番号>(${numbers ? `今の保留: ${numbers}` : '今は保留がありません'})`;
    }
    if (row.deciding) return `保留 ${row.number} は、作業者の返事を待っています。`;
    if (row.peer) {
      this.replace({ ...row, deciding: true });
      this.options.toWorker(row.peer, row.id, allow);
      return undefined;
    }
    this.report(row, this.apply(row, allow));
    return undefined;
  }

  /** The connections of these workers ended; without a name, every worker's. */
  removePeer(peer?: HeldPeer): void {
    const rows = this.list.rows.filter(row => row.peer && (!peer || row.peer === peer));
    for (const row of rows) this.drop(row, 'dropped');
    if (peer && rows.length) this.options.notify(`Hiraishi: 作業者 ${rows[0]!.worker} との接続が切れたので、保留 ${rows.map(row => row.number).join('、')} は消えました。`);
  }

  clear(): void { for (const row of this.list.rows) this.drop(row, 'dropped'); }

  /** The rows of the `/hiraishi` screen. */
  lines(now = Date.now()): string[] {
    if (!this.count) return [];
    const worker = this.options.worker();
    return [`保留: ${this.count} 件(${worker ? '親の画面で決める' : '許可: /hiraishi allow <番号>、拒否: /hiraishi deny <番号>'})`,
      ...this.list.rows.map(row => `- ${worker ? '' : `${row.number}: `}${describe(row)}、${Math.max(0, Math.floor((now - row.at) / 60_000))}分前、理由: ${recordText(row.request.reason, REASON_CHARACTERS)}`)];
  }

  private find(peer: HeldPeer | undefined, id: string): HeldRow | undefined { return this.list.rows.find(row => row.id === id && row.peer === peer); }
  private replace(row: HeldRow): void { this.list = { ...this.list, rows: this.list.rows.map(old => old.id === row.id && old.peer === row.peer ? row : old) }; }

  private add(id: string, request: HeldRequest, peer?: HeldPeer): void {
    this.list = addHeld(this.list, { id, at: Date.now(), request, ...(peer ? { peer, worker: recordText(this.options.redact(peer.name), 64) } : {}) });
    const row = this.list.rows.at(-1)!;
    this.record(row, 'held');
    this.options.changed();
    if (!this.options.worker())
      this.options.notify(`Hiraishi: 時間切れの要求を保留にしました。${row.number}: ${describe(row)}。許可: /hiraishi allow ${row.number}、拒否: /hiraishi deny ${row.number}`);
  }

  private drop(row: HeldRow, outcome: string): void {
    this.list = removeHeld(this.list, other => other.id === row.id && other.peer === row.peer);
    this.record(row, outcome);
    this.options.changed();
  }

  /** Take back rows of this session's own, telling the parent that lists them. */
  private release(gone: (row: HeldRow) => boolean): void {
    for (const row of this.list.rows.filter(row => !row.peer && gone(row))) {
      this.drop(row, 'dropped');
      if (this.options.worker()) this.options.toParent()?.release(row.id);
    }
  }

  /** Decide a row of this session's own. It leaves the list first, so the grant it makes does not take it back. */
  private apply(row: HeldRow, allow: boolean): HeldDecision {
    const before = this.list;
    this.list = removeHeld(this.list, other => other === row);
    const decision = this.options.decide(row.request, allow);
    if (settled(decision)) { this.record(row, decision.outcome); this.options.changed(); }
    else this.list = before;
    return decision;
  }

  /** Tell the user what became of the answer, and close a worker's row once it is settled. */
  private report(row: HeldRow, decision: HeldDecision): void {
    const { request, number } = row;
    if (row.peer) {
      if (settled(decision)) this.drop(row, decision.outcome);
      else { const { deciding: _, ...waiting } = row; this.replace(waiting); }
    }
    const where = row.peer ? '親と作業者の両方で ' : '';
    this.options.notify(`Hiraishi: ${decision.outcome === 'granted' ? `保留 ${number} を許可しました: ${describe(row)}。エージェントに知らせて再開します。`
      : decision.outcome === 'denied' ? `保留 ${number} を拒否しました。このあとも ${request.effect === 'send' ? `https://${request.host}/ への送信` : `https://${request.host}/`} を拒否し続けます。`
      : decision.outcome === 'stopped' ? `off の間は許可できません。保留 ${number} は残っています。${where}/hiraishi on を打ってから、もう一度許可してください。`
      : decision.outcome === 'not-ready' ? `サンドボックスが切り替え中か、使えない状態です。保留 ${number} は残っています。少し待ってから、もう一度決めてください。`
      : `保留 ${number} は許可できません。今の規則が ${describe(row)} を拒否します(${decision.outcome === 'rules' ? decision.code : ''})。一覧から外しました。`}`);
  }

  private record(row: HeldRow, outcome: string): void {
    this.options.records?.held(row.request.effect, row.request.host, { id: row.id, outcome, ...(row.worker !== undefined ? { worker: row.worker } : {}) });
  }
}
