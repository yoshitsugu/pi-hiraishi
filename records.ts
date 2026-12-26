import { createHash } from 'node:crypto';
import type { AuditorFailure, Decider, RecordedResult, ReasonCode, RunOutcome, Stage } from './decision.ts';
import type { NetworkMode } from './policy.ts';

/** The custom entry type hiraishi writes into the session log. It is never sent to the model. */
export const RECORD_TYPE = 'hiraishi-record';

export type RecordsSink = (type: string, data: Record<string, unknown>) => void;

// A tool call does not always have every field: a nested call may carry no id, and only bash has a command.
export interface Attribution { tool?: string; call?: string; command?: string; ambiguous?: boolean }

const textLimit = 300;
const commandLimit = 400;

/** One line of untrusted text, without control characters and short enough for a log entry. */
export const recordText = (value: string, limit = textLimit): string => {
  const clean = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
};

// Two sessions are compared by the file the operator edits: the digest of its bytes, so a comment or a formatting change
// counts as an edit and nothing about the paths or the commands is stored.
export const settingsDigest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * The judgment record of one session. Every entry says what was decided, about what, why, and which tool call was
 * running at the time: one running call gets the entry, two or more get "ambiguous", and no running call leaves the
 * attribution out. Nothing here holds file contents, request bodies, headers or credential values, and the sink (pi's
 * session log) is on the host side, out of the sandbox's reach.
 */
const denialTargetLimit = 8;

/** One decision as the session log writes it, whatever was asked for. */
type RecordedDecision = { stage: Stage; decider: Decider; result: Exclude<RecordedResult, 'revoke'>; reason?: ReasonCode };

export class Records {
  private sink?: RecordsSink;
  private calls = new Map<string, { tool: string; command?: string }>();
  // Refusals are counted, not written one by one: a command that is refused a thousand times is one entry with a count.
  private counts = new Map<string, { attribution: Attribution; count: number; items: Map<string, { denied: string; target: string; reason: string; count: number }> }>();

  // One destination is one item: the same host refused for two reasons is two items, in either record path.
  private static itemKey(item: { denied: string; target: string; reason: string }) { return `${item.denied}\t${item.target}\t${item.reason}`; }

  /** The sink is what makes recording possible at all; without one (--no-session) entries are dropped. */
  attach(sink: RecordsSink) { this.sink = sink; this.calls.clear(); this.counts.clear(); }
  detach() { this.sink = undefined; this.calls.clear(); this.counts.clear(); }

  /** Write what is still counted. The end of a call writes its own refusals; this is the safety net for the rest. */
  flush() {
    for (const key of [...this.counts.keys()]) this.writeDenials(key);
  }

  enter(call: string | undefined, tool: string, command?: string) {
    if (typeof call !== 'string' || !call) return;
    this.calls.set(call, { tool, ...(typeof command === 'string' ? { command: recordText(command, commandLimit) } : {}) });
  }
  leave(call: string | undefined) {
    if (typeof call !== 'string') return;
    this.calls.delete(call);
    // The refusals of this call are written once, with their count, when it ends.
    for (const [key, bucket] of [...this.counts]) if (bucket.attribution.call === call) this.writeDenials(key);
  }

  // Attribution arrives from the tool wrapper and from the tool_call event as well, so it is normalized here once
  // instead of at each call site: no control characters, no unbounded command text, no untyped fields.
  private normalize(who: Attribution | {}): Attribution {
    const source = who as Attribution;
    if (source.ambiguous) return { ambiguous: true };
    const text = (value: unknown, limit: number) => typeof value === 'string' ? recordText(value, limit) : undefined;
    const tool = text(source.tool, 64), call = text(source.call, 64), command = text(source.command, commandLimit);
    return { ...(tool ? { tool } : {}), ...(call ? { call } : {}), ...(command ? { command } : {}) };
  }

  private who(): Attribution | {} {
    // A nested call has its parent as its context, not as a second candidate: pi spells the child's id as
    // `<parent>/<n>`, so a call whose id is a prefix of another running call is dropped before counting.
    const running = [...this.calls].filter(([call]) => ![...this.calls.keys()].some(other => other !== call && other.startsWith(`${call}/`)));
    if (running.length > 1) return { ambiguous: true };
    if (!running.length) return {};
    const [call, current] = running[0]!;
    return { tool: current.tool, call, ...(current.command !== undefined ? { command: current.command } : {}) };
  }


  private write(kind: string, fields: Record<string, unknown>, who?: Attribution | {}) {
    if (!this.sink) return;
    const entry = { at: new Date().toISOString(), kind, ...this.normalize(who ?? this.who()), ...fields };
    // The sink reports its own failure to the user once; a record must never break the operation it describes.
    try { this.sink(RECORD_TYPE, entry); } catch { /* reported by the sink */ }
  }

  /**
   * Record one refusal. A refusal of a call that is running is counted and written when that call ends, so a command
   * that is refused a thousand times is one entry. A refusal of a call that is not running — a tool call that was
   * stopped before it started, a session that never started, a call that has already ended — is written at once, because
   * there is no later moment that belongs to it.
   */
  denial(denied: string, target: string, reason: string, who?: Attribution | {}) {
    const attribution = this.normalize(who ?? this.who());
    const item = {
      denied: recordText(denied, 64), target: recordText(target), reason: recordText(reason), count: 1,
    };
    const running = typeof attribution.call === 'string' && attribution.call !== '' && this.calls.has(attribution.call);
    if (!running) {
      this.write('denial', { count: 1, items: [item] }, attribution);
      return;
    }
    const bucketKey = JSON.stringify(attribution);
    const bucket = this.counts.get(bucketKey) ?? { attribution, count: 0, items: new Map() };
    const itemKey = Records.itemKey(item);
    const counted = bucket.items.get(itemKey) ?? { ...item, count: 0 };
    counted.count += 1;
    bucket.items.set(itemKey, counted);
    bucket.count += 1;
    this.counts.set(bucketKey, bucket);
  }

  /**
   * Record the refusals one request reported, counted, with the attribution of the call that made it. A request says
   * which refusals it caused, so nothing here depends on when they arrive. Each refusal carries the short
   * classification of the rule that refused it; the mode is already in the session records.
   */
  denials(entries: readonly { kind: string; target: string; count: number; code: string }[], who: Attribution | {}) {
    for (const entry of entries) {
      const attribution = this.normalize(who);
      const item = {
        denied: recordText(entry.kind, 64), target: recordText(entry.target), reason: recordText(entry.code), count: Math.max(1, Math.round(entry.count)),
      };
      const running = typeof attribution.call === 'string' && attribution.call !== '' && this.calls.has(attribution.call);
      if (!running) {
        this.write('denial', { count: item.count, items: [item] }, attribution);
        continue;
      }
      const key = JSON.stringify(attribution);
      const bucket = this.counts.get(key) ?? { attribution, count: 0, items: new Map() };
      const itemKey = Records.itemKey(item);
      const counted = bucket.items.get(itemKey) ?? { ...item, count: 0 };
      counted.count += item.count;
      bucket.items.set(itemKey, counted);
      bucket.count += item.count;
      this.counts.set(key, bucket);
    }
  }

  private writeDenials(key: string) {
    const bucket = this.counts.get(key);
    if (!bucket) return;
    this.counts.delete(key);
    const items = [...bucket.items.values()].slice(0, denialTargetLimit);
    this.write('denial', {
      count: bucket.count,
      ...(bucket.items.size > denialTargetLimit ? { targets: bucket.items.size } : { items }),
    }, bucket.attribution);
  }

  grant(grant: string, target: string, detail?: Record<string, unknown>) {
    this.write('grant', { grant, target: recordText(target), ...(detail ? { detail } : {}) });
  }

  /**
   * One request for a network or a read grant and the decision it reached. `stage` is how far the request got and `decider` is
   * who settled it: a request refused by the session policy after an auditor failure is stage `auditor`, decider
   * `rules`. The reason is a short classification, never the agent's own text or the auditor's findings.
   */
  request(effect: 'get' | 'send' | 'read' | 'invalid', target: string, decision: RecordedDecision & { expiresAt?: number }, who?: Attribution | {}) {
    this.write('request', {
      effect: recordText(effect, 32), target: recordText(target), stage: decision.stage, decider: decision.decider, result: decision.result,
      ...(decision.reason ? { reason: recordText(decision.reason, 64) } : {}),
      ...(decision.expiresAt !== undefined ? { expiresAt: new Date(decision.expiresAt).toISOString() } : {}),
    }, who);
  }

  /** One failed attempt to obtain a judgment: an error, the timeout, or output that was not the fixed shape. */
  auditor(target: string, failure: AuditorFailure, attempts: number) {
    this.write('auditor', { target: recordText(target), failure: recordText(failure, 32), attempts: Math.max(1, Math.round(attempts)) });
  }

  /**
   * One decision about extending the grant of a get. `minutes` is what the agent asked for and `expiresAt` is where the
   * grant ends after it (unchanged when the extension was refused); `extensions` is how often it has been extended.
   */
  extend(target: string, decision: RecordedDecision & { minutes: number; expiresAt: number; extensions: number }) {
    this.write('extend', {
      target: recordText(target), stage: decision.stage, decider: decision.decider, result: decision.result,
      ...(decision.reason ? { reason: recordText(decision.reason, 64) } : {}),
      minutes: Math.max(0, Math.round(decision.minutes * 100) / 100),
      expiresAt: new Date(decision.expiresAt).toISOString(),
      extensions: Math.max(0, Math.round(decision.extensions)),
    });
  }

  /**
   * One decision about the destinations the auditor may admit: what the agent asked for, how many were added, and the
   * limit afterwards. The target is the name of the session's working directory, as the auditor is told it.
   */
  quota(target: string, decision: RecordedDecision & { requested: number; added: number; limit: number }) {
    this.write('quota', {
      target: recordText(target), stage: decision.stage, decider: decision.decider, result: decision.result,
      ...(decision.reason ? { reason: recordText(decision.reason, 64) } : {}),
      requested: Math.max(1, Math.round(decision.requested)), added: Math.max(0, Math.round(decision.added)), limit: Math.max(0, Math.round(decision.limit)),
    });
  }

  /** A definition judged for the dictionary of host operations, or revoked by the user. Never the script itself. */
  definition(name: string, decision: Omit<RecordedDecision, 'result'> & { result: RecordedResult; sha256?: string }) {
    this.write('definition', {
      target: recordText(name, 64), stage: decision.stage, decider: decision.decider, result: decision.result,
      ...(decision.reason ? { reason: recordText(decision.reason, 64) } : {}),
      ...(decision.sha256 ? { sha256: recordText(decision.sha256, 64) } : {}),
    });
  }

  /**
   * One request to run a host operation from the dictionary: who decided it and, when it ran, how it ended. The quote is
   * the user's own instruction the auditor relied on, cut short; the arguments' values are never written.
   */
  run(name: string, decision: RecordedDecision & { sha256?: string; instruction?: string; outcome?: RunOutcome; exitCode?: number | null; signal?: string }) {
    this.write('run', {
      target: recordText(name, 64), stage: decision.stage, decider: decision.decider, result: decision.result,
      ...(decision.reason ? { reason: recordText(decision.reason, 64) } : {}),
      ...(decision.sha256 ? { sha256: recordText(decision.sha256, 64) } : {}),
      ...(decision.instruction ? { instruction: recordText(decision.instruction) } : {}),
      ...(decision.outcome ? { outcome: recordText(decision.outcome, 32) } : {}),
      ...(typeof decision.exitCode === 'number' ? { exitCode: decision.exitCode } : {}),
      ...(decision.signal ? { signal: recordText(decision.signal, 16) } : {}),
    });
  }

  /** `dialogKind` tells the two kinds apart: one the user reads a destination or an argument for, one a script. */
  dialog(dialog: string, decision: string, waitMs: number, dialogKind: 'view' | 'read' = 'view', relayed?: {
    id?: string; worker?: string; queuedMs?: number; shownMs?: number;
  }) {
    this.write('dialog', {
      dialog: recordText(dialog, 64), decision: recordText(decision, 80), waitMs: Math.max(0, Math.round(waitMs)), dialogKind,
      ...(relayed?.id ? { id: recordText(relayed.id, 64) } : {}),
      ...(relayed?.worker ? { worker: recordText(relayed.worker, 64) } : {}),
      ...(relayed?.queuedMs !== undefined ? { queuedMs: Math.max(0, Math.round(relayed.queuedMs)) } : {}),
      ...(relayed?.shownMs !== undefined ? { shownMs: Math.max(0, Math.round(relayed.shownMs)) } : {}),
    }, relayed?.worker ? {} : undefined);
  }

  /**
   * One step of a request whose dialog ran out of time: `held`, then how it ended. `dropped` is a request that ended
   * without an answer. The sessions of a worker and its parent write the same id. The grant or the refusal an answer made
   * has its own `request` entry in the session that asked.
   */
  held(effect: 'get' | 'send' | 'read', target: string, step: { id: string; outcome: string; worker?: string }) {
    this.write('held', {
      effect, target: recordText(target), outcome: recordText(step.outcome, 32), id: recordText(step.id, 64),
      ...(step.worker ? { worker: recordText(step.worker, 64) } : {}),
    }, {});
  }

  session(phase: 'start' | 'end', mode: NetworkMode, ceiling?: NetworkMode) {
    this.write('session', { phase, mode, ...(ceiling ? { ceiling } : {}) });
  }

  /** The configuration file as the operator left it, identified by a digest of its text. */
  settings(text: string) {
    this.write('settings', { digest: settingsDigest(text) });
  }
}
