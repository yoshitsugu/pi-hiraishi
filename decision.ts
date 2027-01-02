import type { NetworkDenialCode, NetworkVerdict, ReadDenialCode, ReadVerdict } from './policy.ts';

// The words hiraishi_request decides in. The tool result, the session log and the subagent that reads a result all use
// these, so a misspelt reason is a type error rather than a value nobody matches.

/** Who settles a request: the network rules, the auditor, or the user in a dialog. */
export type Decider = 'rules' | 'auditor' | 'user';
/** How far a request got before it was settled. It takes the deciders' names: the rules, then the auditor, then the user. */
export type Stage = Decider;

/** What the tool result says happened. `unavailable` is a request nobody decided, so asking again later may succeed. */
export type RequestStatus = 'granted' | 'denied' | 'unavailable';
/** The same outcome as the session log writes it. `revoke` is the user's `/hiraishi revoke`, which no request makes. */
export type RecordedResult = 'allow' | 'deny' | 'unavailable' | 'revoke';
export const recordedResult = (status: RequestStatus): Exclude<RecordedResult, 'revoke'> =>
  status === 'granted' ? 'allow' : status === 'denied' ? 'deny' : 'unavailable';

/** A decider that can admit what the rules alone do not: the auditor or the user. */
export type Admitter = Exclude<Decider, 'rules'>;

/** Why a request was granted: who admitted it, what already admitted it, or a definition already in place. */
export type AdmissionReason = Admitter | Extract<NetworkVerdict | ReadVerdict, { allow: true }>['by'] | 'already-defined';
/** A request that could not be read. It is refused before anything is judged. */
export type InvalidReason = 'invalid-effect' | 'invalid-args' | 'invalid-definition' | 'invalid-marker';
/** Why a request was refused. A network or a read refusal passes the rules' own classification through. */
export type DenialReason = NetworkDenialCode | ReadDenialCode | InvalidReason
  | 'caller-only' | 'user-required' | 'deadline' | 'dismissed' | 'auditor-denied' | 'auditor-failure' | 'refused-before' | 'repeated-refused'
  | 'quota-full' | 'quota-not-needed' | 'quota-no-claim' | 'quota-denied'
  | 'extend-no-grant' | 'extend-too-long' | 'extend-no-claim' | 'extend-denied'
  | 'define-conflict' | 'define-denied'
  | 'unknown-operation' | 'definition-changed' | 'instructions-changed' | 'cwd-changed' | 'no-path' | 'run-denied';
/** Why a request was left undecided. */
export type UnavailableReason = 'auditor-failure' | 'no-dictionary' | 'dictionary-unreadable' | 'dictionary-write';
export type ReasonCode = AdmissionReason | DenialReason | UnavailableReason;
/** The reasons that go with one status: a grant never carries a refusal's reason, and the other way round. */
export type ReasonFor<S extends RequestStatus> = S extends 'granted' ? AdmissionReason : S extends 'denied' ? DenialReason : UnavailableReason;

/** Why the auditor gave no judgment. A failure is never a decision. */
export type AuditorFailure = 'error' | 'timeout' | 'malformed';
/** How a host operation or a host command ended. */
export type RunOutcome = 'error' | 'cancelled' | 'timeout' | 'complete' | 'failed';
