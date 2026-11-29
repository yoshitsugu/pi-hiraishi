import { closeSync, constants, fsyncSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { capabilityUseKey, isExecutionId, isTaskId, validateNormalizedCapability, ownRecord, CapabilityDenied, CAPABILITY_POLICY_VERSION, type NormalizedCapability } from './capability.ts';
import { PrivateDirectory, atomicWrite } from './capability-state.ts';
import { liveness, ownIdentity, type ProcessIdentity } from './capability-proc.ts';
import { auditFailure, type AuditRecord, type CapabilityAudit } from './capability-audit.ts';

export type ExecutionState = 'reserved' | 'active' | 'consumed' | 'revoked';
export type ExecutionStage = 'reserved' | 'prepared' | 'spawning' | 'started';
export interface TaskRecord {
    id: string;
    createdAt: number;
    remainingUses: number;
    remainingRuntimeSeconds: number;
    // Redemptions are keyed by the access identity (capabilityUseKey: fs, net, secret and cwd). The limit for one
    // identity is the smallest one this task has been asked for with that access, recorded so a later request for the
    // same access cannot raise its own ceiling by asking again with a different ttl or use count.
    redemptions: Record<string, number>;
    redemptionLimits?: Record<string, number>;
    // Counts authorizations for the whole task life. Authorizations are pruned for space, so the counter must live on the
    // task to keep the per-task limit effective.
    authorizationCount?: number;
    closedAt?: number;
    closeReason?: string;
}
export interface ExecutionRecord {
    id: string;
    taskId: string;
    state: ExecutionState;
    stage?: ExecutionStage;
    digest: string;
    policyVersion: number;
    capability: NormalizedCapability;
    createdAt: number;
    expiresAt: number;
    activatedAt?: number;
    startedAt?: number;
    finishedAt?: number;
    pid?: number;
    startTicks?: number;
    exitCode?: number | null;
    signal?: string | null;
    reason?: string;
}
export interface ExecutionReservation {
    executionId: string;
    taskId: string;
    digest: string;
    policyVersion: number;
    expiresAt: number;
    capability: NormalizedCapability;
}
export type AuthorizationState = 'reserved' | 'consumed' | 'revoked';
export interface AuthorizationRecord {
    id: string;
    taskId: string;
    digest: string;
    policyVersion: number;
    createdAt: number;
    expiresAt: number;
    state: AuthorizationState;
    settledAt?: number;
    reason?: string;
}
export interface AuthorizationReservation {
    authorizationId: string;
    taskId: string;
    digest: string;
    policyVersion: number;
    expiresAt: number;
}
export interface RecoveryEntry { executionId: string; outcome: 'consumed' | 'revoked'; reason: string }
export interface RecoveryReport { recovered: RecoveryEntry[] }
// A process group that could not be signalled is persisted so a later run retries instead of forgetting it.
export interface CleanupRecord { executionId: string; pid: number; startTicks?: number }
export interface CapabilityLedgerOptions {
    directory: string;
    audit: CapabilityAudit;
    clock?: () => number;
    lockTimeoutMs?: number;
    lockRetryMs?: number;
    policyVersion?: number;
    maxRecords?: number;
    file?: string;
    // Set only for a directory this process has already acquired exclusively (adoption renames the abandoned instance
    // directory to a name only this process knows). A lock left by the dead owner is then this process's to remove; a
    // lock in a directory that is still contended is never touched.
    takeOver?: boolean;
}

// Authorizations live in their own map so the execution states, recovery outcomes and pruning keep their meaning.
interface LedgerDocument {
    version: 1;
    clock: number;
    policyVersion: number;
    tasks: Record<string, TaskRecord>;
    executions: Record<string, ExecutionRecord>;
    authorizations: Record<string, AuthorizationRecord>;
    cleanup: Record<string, CleanupRecord>;
}
interface AuditContext { taskId?: string; executionId?: string; authorizationId?: string; digest?: string; policyVersion?: number }
// The one record of which executions a transaction ended, and why. The clock regression and the operation itself both
// append here, so the revocation notification is computed from one set instead of from two representations.
class RevokedSet {
    private readonly byReason = new Map<string, string[]>();
    add(records: readonly { id: string }[], reason: string): void {
        // Nothing ended is not a revocation: an empty set would make the ledger notify subscribers with an empty id list.
        if (!records.length) return;
        const ids = this.byReason.get(reason) ?? [];
        for (const record of records) ids.push(record.id);
        this.byReason.set(reason, ids);
    }
    entries(): [string, string[]][] { return [...this.byReason]; }
    clear(): void { this.byReason.clear(); }
}
interface TransactionResult<T> { value: T; events: AuditRecord[] }

const authorizationIdPattern = /^auth-[0-9a-f]{16}$/;
const taskUsesLimit = 1000;
const taskRuntimeSecondsLimit = 86400;
const reasonLimit = 200;
const terminal = (record: ExecutionRecord) => record.state === 'consumed' || record.state === 'revoked';
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const redemptionKeyPattern = /^sha256:[0-9a-f]{64}$/;
const keysOf = (value: Record<string, unknown>) => Object.keys(value);

function reasonText(value: unknown): string {
    if (typeof value !== 'string' || !value.length || value.length > reasonLimit || /[\x00-\x1f\x7f]/.test(value))
        throw new CapabilityDenied('invalid-transition', 'Invalid capability ledger reason');
    return value;
}

export class CapabilityLedger {
    readonly directory: string;
    readonly file: string;
    private readonly state: PrivateDirectory;
    private readonly fileName: string;
    private readonly audit: CapabilityAudit;
    private readonly clock: () => number;
    private readonly lockTimeoutMs: number;
    private readonly lockRetryMs: number;
    private readonly initialPolicyVersion: number;
    private readonly maxRecords: number;
    private readonly takeOver: boolean;
    private recovered = false;
    private recovering = false;
    private ownerClaimed = false;
    private tookOver = false;
    private unreleasedLock: { dev: number; ino: number } | undefined;
    private recoveryReport: RecoveryReport | undefined;
    private readonly revokedSubscribers = new Set<(ids: readonly string[], reason: string) => void>();

    constructor(options: CapabilityLedgerOptions) {
        this.state = new PrivateDirectory(options.directory);
        this.directory = this.state.path;
        this.audit = options.audit;
        this.clock = options.clock ?? Date.now;
        this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
        this.lockRetryMs = options.lockRetryMs ?? 10;
        this.maxRecords = options.maxRecords ?? 1000;
        this.takeOver = options.takeOver === true;
        this.initialPolicyVersion = options.policyVersion ?? CAPABILITY_POLICY_VERSION;
        if (!integer(this.initialPolicyVersion, 1)) throw new Error('Invalid capability ledger policy version');
        if (!integer(this.lockTimeoutMs, 1) || !integer(this.lockRetryMs, 1) || !integer(this.maxRecords, 1))
            throw new Error('Invalid capability ledger limits');
        const file = options.file ?? join(this.directory, 'ledger.json');
        if (dirname(file) !== this.directory) throw new Error('Invalid capability ledger file: must be directly inside the ledger directory');
        this.file = file;
        this.fileName = basename(file);
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(this.fileName) || this.fileName === 'ledger.lock' || this.fileName === 'owner.json')
            throw new Error(`Invalid capability ledger file name: ${this.fileName}`);
    }

    // Every subscriber is notified after a commit, so one revocation can reach more than one observer and no caller
    // can silently replace another one. The ledger is the only place that knows which records became terminal.
    onRevoked(handler: (ids: readonly string[], reason: string) => void): () => void {
        this.revokedSubscribers.add(handler);
        return () => { this.revokedSubscribers.delete(handler); };
    }

    // Whether nothing this ledger records still needs anybody: every task closed, every authorization and execution
    // terminal, no process group owed a cleanup. A directory in that state can go when its process ends.
    isSettled(): boolean {
        const doc = this.load();
        return Object.values(doc.tasks).every(task => task.closedAt !== undefined) &&
            Object.values(doc.authorizations).every(record => record.state !== 'reserved') &&
            Object.values(doc.executions).every(terminal) && Object.keys(doc.cleanup).length === 0;
    }

    close(): void {
        if (this.ownerClaimed) {
            try { this.state.unlink('owner.json'); } catch { /* a stale owner is taken over only when its pid is dead */ }
            this.ownerClaimed = false;
        }
        this.state.close();
    }

    // Guards one directory against two ledgers that would both recover it. An owner that cannot be proved gone keeps the
    // ledger: only "dead" is proof. A directory taken over by adoption is already this process's alone (the rename was
    // the claim), so whatever owner record the dead process left there, readable or not, decides nothing.
    private claimOwner(now: number): void {
        if (this.ownerClaimed || this.takeOver) return;
        if (this.state.exists('owner.json')) {
            let owner: ProcessIdentity;
            try { owner = JSON.parse(this.state.read('owner.json')) as ProcessIdentity; }
            catch (error) { throw new CapabilityDenied('ledger-owned', 'Capability ledger owner record is unreadable', { cause: error }); }
            if (liveness(owner) !== 'dead')
                throw new CapabilityDenied('ledger-owned', `Capability ledger is owned by a process that is not proved gone: ${String(owner?.pid)}`);
        }
        atomicWrite(this.state, 'owner.json', JSON.stringify({ ...ownIdentity(), at: now }), 'ledger-unavailable', 'Cannot record the ledger owner');
        this.ownerClaimed = true;
    }

    private now(): number {
        const value = this.clock();
        if (!integer(value)) throw new CapabilityDenied('clock-regression', 'Capability clock is invalid');
        return value;
    }

    private empty(): LedgerDocument {
        return { version: 1, clock: 0, policyVersion: this.initialPolicyVersion, tasks: {}, executions: {}, authorizations: {}, cleanup: {} };
    }

    // Fail closed: a ledger that cannot be parsed or validated is not replaced by an empty one. Losing the record of a
    // reservation is worse than refusing to run.
    private load(): LedgerDocument {
        let text: string;
        try {
            if (!this.state.exists(this.fileName)) return this.empty();
            text = this.state.read(this.fileName);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.empty();
            throw new Error(`Capability ledger is unreadable: ${(error as Error).message}`, { cause: error });
        }
        // A document that does not parse or validate stays broken however often it is read again, so it gets its own code:
        // a caller that would set it aside for a human must not do so for a read that failed only this time.
        try { return this.validate(JSON.parse(text)); }
        catch (error) { throw new CapabilityDenied('ledger-corrupt', (error as Error).message.startsWith('Capability ledger is corrupt') ? (error as Error).message : `Capability ledger is corrupt: ${(error as Error).message}`, { cause: error }); }
    }

    private validate(value: unknown): LedgerDocument {
        const document = ownRecord(value);
        if (!document) throw new Error('Capability ledger is corrupt: invalid document');
        const clock = document.clock;
        const policyVersion = document.policyVersion;
        const documentKeys = ['version', 'clock', 'policyVersion', 'tasks', 'executions', 'authorizations', 'cleanup'];
        if (keysOf(document).some(key => !documentKeys.includes(key)))
            throw new Error('Capability ledger is corrupt: unknown document field');
        const taskMap = ownRecord(document.tasks);
        const executionMap = ownRecord(document.executions);
        if (document.version !== 1 || !integer(clock) || !integer(policyVersion, 1) || !taskMap || !executionMap)
            throw new Error('Capability ledger is corrupt: invalid document');
        const authorizationMap = ownRecord(document.authorizations);
        if (!authorizationMap) throw new Error('Capability ledger is corrupt: invalid authorizations');
        const cleanupMap = ownRecord(document.cleanup);
        if (!cleanupMap) throw new Error('Capability ledger is corrupt: invalid cleanup records');
        const tasks: Record<string, TaskRecord> = {};
        const taskKeys = ['id', 'createdAt', 'remainingUses', 'remainingRuntimeSeconds', 'redemptions', 'redemptionLimits', 'authorizationCount', 'closedAt', 'closeReason'];
        for (const [id, value] of Object.entries(taskMap)) {
            const raw = ownRecord(value);
            const redemptions = raw && ownRecord(raw.redemptions);
            const limits = raw?.redemptionLimits === undefined ? undefined : ownRecord(raw.redemptionLimits);
            if (!raw || !isTaskId(id) || keysOf(raw).some(key => !taskKeys.includes(key)) || raw.id !== id ||
                !integer(raw.createdAt) || !integer(raw.remainingUses, 0, taskUsesLimit) ||
                !integer(raw.remainingRuntimeSeconds, 0, taskRuntimeSecondsLimit * taskUsesLimit) ||
                !redemptions || keysOf(redemptions).some(key => !redemptionKeyPattern.test(key)) ||
                Object.values(redemptions).some(count => !integer(count, 0, taskUsesLimit)) ||
                (raw.redemptionLimits !== undefined && (!limits || keysOf(limits).some(key => !redemptionKeyPattern.test(key)) ||
                    Object.values(limits).some(limit => !integer(limit, 1, taskUsesLimit)))) ||
                (raw.authorizationCount !== undefined && !integer(raw.authorizationCount, 0, Number.MAX_SAFE_INTEGER)) ||
                (raw.closedAt !== undefined && !integer(raw.closedAt)) || (raw.closeReason !== undefined && typeof raw.closeReason !== 'string'))
                throw new Error(`Capability ledger is corrupt: invalid task ${id}`);
            tasks[id] = { ...raw, redemptions: { ...redemptions }, ...(limits ? { redemptionLimits: { ...limits } } : {}) } as unknown as TaskRecord;
        }
        const executions: Record<string, ExecutionRecord> = {};
        const executionKeys = ['id', 'taskId', 'state', 'stage', 'digest', 'policyVersion', 'capability', 'createdAt', 'expiresAt',
            'activatedAt', 'startedAt', 'finishedAt', 'pid', 'startTicks', 'exitCode', 'signal', 'reason'];
        for (const [id, value] of Object.entries(executionMap)) {
            const raw = ownRecord(value);
            if (!raw) throw new Error(`Capability ledger is corrupt: invalid execution ${id}`);
            if (keysOf(raw).some(key => !executionKeys.includes(key)))
                throw new Error(`Capability ledger is corrupt: unknown execution field for ${id}`);
            const createdAt = raw.createdAt;
            const expiresAt = raw.expiresAt;
            const capabilityValue = ownRecord(raw.capability);
            if (!isExecutionId(id) || raw.id !== id || !isTaskId(raw.taskId) || !tasks[raw.taskId] ||
                !['reserved', 'active', 'consumed', 'revoked'].includes(raw.state as string) ||
                typeof raw.digest !== 'string' || !integer(raw.policyVersion, 1) || !capabilityValue ||
                (raw.pid !== undefined && !integer(raw.pid, 1)) || (raw.startTicks !== undefined && !integer(raw.startTicks, 0)) ||
                (raw.exitCode !== undefined && raw.exitCode !== null && !integer(raw.exitCode)) ||
                (raw.signal !== undefined && raw.signal !== null && typeof raw.signal !== 'string') ||
                (raw.activatedAt !== undefined && !integer(raw.activatedAt)) ||
                (raw.startedAt !== undefined && !integer(raw.startedAt)) ||
                (raw.finishedAt !== undefined && !integer(raw.finishedAt)) ||
                (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length > reasonLimit || /[\x00-\x1f\x7f]/.test(raw.reason))))
                throw new Error(`Capability ledger is corrupt: invalid execution ${id}`);
            if (!integer(createdAt) || !integer(expiresAt) || expiresAt <= createdAt)
                throw new Error(`Capability ledger is corrupt: invalid expiry for ${id}`);
            const record = { ...raw, capability: capabilityValue } as unknown as ExecutionRecord;
            let capability: NormalizedCapability;
            try { capability = validateNormalizedCapability(record.capability); }
            catch (error) { throw new Error(`Capability ledger is corrupt: invalid capability for ${id}`, { cause: error }); }
            if (capability.digest !== record.digest || capability.policyVersion !== record.policyVersion)
                throw new Error(`Capability ledger is corrupt: capability mismatch for ${id}`);
            if (!this.validStage(record)) throw new Error(`Capability ledger is corrupt: invalid stage for ${id}`);
            executions[id] = record;
        }
        const authorizations: Record<string, AuthorizationRecord> = {};
        const authorizationKeys = ['id', 'taskId', 'digest', 'policyVersion', 'createdAt', 'expiresAt', 'state', 'settledAt', 'reason'];
        for (const [id, value] of Object.entries(authorizationMap)) {
            const raw = ownRecord(value);
            if (!raw || keysOf(raw).some(key => !authorizationKeys.includes(key)) ||
                !authorizationIdPattern.test(id) || raw.id !== id || !isTaskId(raw.taskId) || !tasks[raw.taskId] ||
                typeof raw.digest !== 'string' || !integer(raw.policyVersion, 1) ||
                !integer(raw.createdAt) || !integer(raw.expiresAt) || (raw.expiresAt as number) <= (raw.createdAt as number) ||
                !['reserved', 'consumed', 'revoked'].includes(String(raw.state)) ||
                (raw.settledAt !== undefined && !integer(raw.settledAt)) ||
                (raw.reason !== undefined && (typeof raw.reason !== 'string' || raw.reason.length > reasonLimit * 3 || /[\x00-\x1f\x7f]/.test(raw.reason))))
                throw new Error(`Capability ledger is corrupt: invalid authorization ${id}`);
            // Only the digest is stored: the capability itself is never read back, so re-validating a whole grant list on
            // every load would be a check with no decision behind it.
            authorizations[id] = raw as unknown as AuthorizationRecord;
        }
        const cleanup: Record<string, CleanupRecord> = {};
        for (const [id, value] of Object.entries(cleanupMap)) {
            const raw = ownRecord(value);
            if (!raw || keysOf(raw).some(key => !['executionId', 'pid', 'startTicks'].includes(key)) ||
                raw.executionId !== id || !isExecutionId(id) || !integer(raw.pid, 1) ||
                (raw.startTicks !== undefined && !integer(raw.startTicks, 0)))
                throw new Error(`Capability ledger is corrupt: invalid cleanup record ${id}`);
            cleanup[id] = { executionId: id, pid: raw.pid as number, ...(raw.startTicks !== undefined ? { startTicks: raw.startTicks as number } : {}) };
        }
        return { version: 1, clock, policyVersion, tasks, executions, authorizations, cleanup };
    }

    private validStage(record: ExecutionRecord): boolean {
        if (record.state === 'reserved') return record.stage === 'reserved';
        if (record.state === 'active') {
            if (!['prepared', 'spawning', 'started'].includes(record.stage as string)) return false;
            if (record.stage === 'started') return integer(record.pid, 1) && integer(record.startedAt);
            return true;
        }
        return record.stage === undefined;
    }

    // The lock file is deliberately not stolen when its owner is gone: removing a lock by path races with another
    // process that has just re-created it, which could let two writers reserve from the same budget.
    private async withLock<T>(operation: () => T | Promise<T>): Promise<T> {
        // The adopted directory was renamed to a name only this process knows, so a lock its dead owner left here cannot
        // belong to anyone else. It is removed once, before the first attempt; every other directory keeps its lock.
        if (this.takeOver && !this.tookOver) {
            this.tookOver = true;
            try { this.state.unlink('ledger.lock'); } catch { /* no lock was left behind */ }
        }
        const deadline = Date.now() + this.lockTimeoutMs;
        let fd: number | undefined;
        let identity: { dev: number; ino: number } | undefined;
        for (;;) {
            try {
                fd = this.state.open('ledger.lock', constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
                identity = this.state.identity('ledger.lock');
                try {
                    writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
                    fsyncSync(fd);
                } catch (error) {
                    // A lock whose contents could not be written must not be left behind: it would block every
                    // later operation until a human removed it.
                    try { closeSync(fd); } catch { /* the descriptor is already unusable */ }
                    fd = undefined;
                    this.releaseLock(identity);
                    throw new CapabilityDenied('ledger-unavailable', `Cannot write the capability ledger lock: ${(error as Error).message}`, { cause: error });
                }
                break;
            } catch (error) {
                if (error instanceof CapabilityDenied) throw error;
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                    throw new CapabilityDenied('ledger-unavailable', `Cannot lock the capability ledger: ${(error as Error).message}`, { cause: error });
                // A lock this process created but could not remove is remembered by identity. Removing it here is safe
                // because that identity is the inode this process wrote; a lock anybody else created has another one.
                if (this.unreleasedLock) {
                    try { this.releaseLock(this.unreleasedLock); this.unreleasedLock = undefined; continue; }
                    catch { /* it stays remembered for the next attempt */ }
                }
                if (Date.now() >= deadline)
                    throw new CapabilityDenied('ledger-locked', `Capability ledger lock is held: ${join(this.directory, 'ledger.lock')}. Remove it only after confirming that its owner (${this.lockOwner()}) is gone.`);
                await new Promise(resolve => setTimeout(resolve, this.lockRetryMs));
            }
        }
        let result: T | undefined;
        let failure: unknown;
        try { result = await operation(); }
        catch (error) { failure = error; }
        try { closeSync(fd!); } catch { /* the descriptor may already be closed */ }
        try { this.releaseLock(identity); }
        catch (error) {
            // The operation itself already happened and its result is durable. A lock that could not be removed is a
            // cleanup problem, not a failed reserve, and its identity is remembered so the next attempt releases it.
            this.unreleasedLock = identity;
            if (failure === undefined) {
                try { this.audit.append({ type: 'lock-failure', reason: `lock-release: ${(error as Error).message}` }); } catch { /* the pending marker already records the failure */ }
            }
        }
        if (failure !== undefined) throw failure;
        return result as T;
    }

    // The lock is removed only while the name still points at the inode this call created: an operator who removed a
    // lock and let another process create a new one must not have that new lock deleted by this process.
    private releaseLock(identity: { dev: number; ino: number } | undefined): void {
        try {
            const current = this.state.identity('ledger.lock');
            if (current && identity && current.dev === identity.dev && current.ino === identity.ino) this.state.unlink('ledger.lock');
        } catch (error) {
            throw new CapabilityDenied('ledger-unavailable', `Cannot release the capability ledger lock: ${(error as Error).message}`, { cause: error });
        }
    }

    private lockOwner(): string {
        try { return String((JSON.parse(this.state.read('ledger.lock')) as { pid?: unknown }).pid ?? 'unknown'); }
        catch { return 'unknown'; }
    }

    // A wall clock that moved backwards is repaired inside the transaction that noticed it. Only records that were
    // created in the future are ended: their deadlines were computed from a clock that nobody has any more. A record
    // created before the step keeps its deadline and is judged by it (an execution by expiresAt, an authorization by its
    // own window), so a 1ms step cannot revoke work that was legitimately created. Re-basing the ledger's clock on the
    // observed time is what keeps the repair to one pass: the next transaction compares against the new time instead of
    // reporting the same step again.
    private async transact<T>(context: AuditContext, operation: (doc: LedgerDocument, now: number, revoked: RevokedSet) => TransactionResult<T>,
        options: { terminal?: boolean } = {}): Promise<T> {
        return this.withLock(() => {
            const now = this.now();
            let doc: LedgerDocument;
            try { doc = this.load(); }
            catch (error) {
                const code = error instanceof CapabilityDenied ? error.code : 'ledger-unavailable';
                this.recordDeny(context, code);
                throw error instanceof CapabilityDenied ? error : new CapabilityDenied(code, (error as Error).message, { cause: error });
            }
            let events: AuditRecord[] = [];
            const revoked = new RevokedSet();
            if (now < doc.clock) {
                const from = doc.clock;
                events.push({ type: 'recover', reason: `clock-regression: ${from} -> ${now}`, state: 'rebased' });
                for (const record of this.revokeWhere(doc, record => record.createdAt > now, 'clock-regression', now, revoked))
                    events.push(this.revokeEvent(record, 'clock-regression'));
                for (const record of Object.values(doc.authorizations)) {
                    if (record.state !== 'reserved' || record.createdAt <= now) continue;
                    record.state = 'revoked';
                    record.settledAt = now;
                    record.reason = 'clock-regression';
                    events.push({ type: 'settle', authorizationId: record.id, taskId: record.taskId, digest: record.digest, state: 'revoked', reason: 'clock-regression' });
                }
                // A repair is not the caller's operation: it must survive whatever the operation decides. It is written
                // and committed here, before the operation runs, so a refusal (an exhausted budget, a closed task) cannot
                // throw away the revocations of records that were created in the future.
                try { for (const event of events) this.audit.append(event); }
                catch (error) {
                    if (!options.terminal) throw auditFailure(error);
                    try { this.audit.append({ type: 'audit-failure', ...context, reason: 'audit-unavailable: clock repair continued' }); } catch { /* the pending marker already records the failure */ }
                }
                doc.clock = now;
                try { this.commit(doc); }
                catch (error) { this.recordDeny(context, 'ledger-unavailable'); throw error; }
                this.notify(revoked);
                revoked.clear();
                events = [];
            }
            const before = JSON.stringify(doc);
            let result: TransactionResult<T>;
            try { result = operation(doc, now, revoked); }
            catch (error) {
                if (error instanceof CapabilityDenied) this.recordDeny(context, error.code);
                throw error;
            }
            events.push(...result.events);
            // A transaction that changed nothing is not written: callers routinely settle or clear a record that is
            // already gone, and each of those would otherwise take the lock, the audit fsync and the ledger fsync.
            if (events.length === 0 && JSON.stringify(doc) === before) return result.value;
            try { for (const event of events) this.audit.append(event); }
            catch (error) {
                // An unavailable audit must stop a new grant, but it must not stop revocation, settlement or a task
                // close: those are how a session recovers, and leaving them blocked has no remedy. The records that
                // changed are named in the fallback line so the gap can be traced to them.
                if (!options.terminal) throw auditFailure(error);
                try { this.audit.append({ type: 'audit-failure', ...context, reason: 'audit-unavailable: terminal transaction continued' }); } catch { /* the pending marker already records the failure */ }
            }
            doc.clock = now;
            try { this.commit(doc); }
            catch (error) {
                // The failure that stopped the commit is what the caller has to see; a deny line is best effort.
                this.recordDeny(context, 'ledger-unavailable');
                throw error;
            }
            this.notify(revoked);
            return result.value;
        });
    }

    private notify(revoked: RevokedSet): void {
        for (const [reason, ids] of revoked.entries()) {
            for (const handler of this.revokedSubscribers) {
                try { handler(ids, reason); }
                catch { /* one observer cannot block the others */ }
            }
        }
    }

    // A refusal is recorded where the audit can take it, but a broken audit never replaces the code that explains why
    // the operation was refused: the caller's retry decision depends on the original reason.
    private recordDeny(context: AuditContext, reason: string): void {
        try { this.audit.append({ type: 'deny', ...context, reason }); } catch { /* best effort */ }
    }

    private commit(doc: LedgerDocument): void {
        atomicWrite(this.state, this.fileName, JSON.stringify(doc), 'ledger-unavailable', 'Cannot write the capability ledger');
    }

    private prune(doc: LedgerDocument): void {
        const finished = Object.values(doc.executions).filter(terminal)
            .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt));
        for (const record of finished.slice(this.maxRecords)) delete doc.executions[record.id];
        const settled = Object.values(doc.authorizations).filter(record => record.state !== 'reserved')
            .sort((a, b) => (b.settledAt ?? b.createdAt) - (a.settledAt ?? a.createdAt));
        for (const record of settled.slice(this.maxRecords)) delete doc.authorizations[record.id];
        const closed = Object.values(doc.tasks).filter(task => task.closedAt !== undefined)
            .sort((a, b) => b.closedAt! - a.closedAt!);
        for (const task of closed.slice(this.maxRecords)) {
            if (Object.values(doc.executions).some(record => record.taskId === task.id)) continue;
            if (Object.values(doc.authorizations).some(record => record.taskId === task.id)) continue;
            delete doc.tasks[task.id];
        }
    }

    private newId(prefix: 'task' | 'exec' | 'auth', doc: LedgerDocument): string {
        for (;;) {
            const id = `${prefix}-${randomBytes(8).toString('hex')}`;
            if (!doc.tasks[id] && !doc.executions[id] && !doc.authorizations[id]) return id;
        }
    }

    private reservation(record: ExecutionRecord): ExecutionReservation {
        return {
            executionId: record.id,
            taskId: record.taskId,
            digest: record.digest,
            policyVersion: record.policyVersion,
            expiresAt: record.expiresAt,
            capability: structuredClone(record.capability),
        };
    }

    private find(doc: LedgerDocument, executionId: unknown): ExecutionRecord {
        if (!isExecutionId(executionId)) throw new CapabilityDenied('invalid-transition', 'Invalid execution id');
        const record = doc.executions[executionId];
        if (!record) throw new CapabilityDenied('invalid-transition', `Unknown execution: ${executionId}`);
        return record;
    }

    async openTask(budget: { uses: number; runtimeSeconds: number }): Promise<TaskRecord> {
        const values = ownRecord(budget);
        if (!values || !integer(values.uses, 1, taskUsesLimit) || !integer(values.runtimeSeconds, 1, taskRuntimeSecondsLimit))
            throw new CapabilityDenied('invalid-capability', `Invalid task budget: uses 1-${taskUsesLimit}, runtimeSeconds 1-${taskRuntimeSecondsLimit}`);
        // The validated copy is what the record is built from: re-reading the caller's object would let a getter return
        // one value to the check and another to the record.
        const uses = values.uses;
        const runtimeSeconds = values.runtimeSeconds;
        return this.transact({}, (doc, now) => {
            const id = this.newId('task', doc);
            const task: TaskRecord = { id, createdAt: now, remainingUses: uses, remainingRuntimeSeconds: runtimeSeconds, redemptions: {} };
            doc.tasks[id] = task;
            this.prune(doc);
            return { value: structuredClone(task), events: [{ type: 'task-open', taskId: id }] };
        });
    }

    async closeTask(taskId: string, closeReason = 'task-end'): Promise<string[]> {
        if (!isTaskId(taskId)) throw new CapabilityDenied('unknown-task', 'Invalid task id');
        const reason = reasonText(closeReason);
        return this.transact({ taskId }, (doc, now, revoked) => {
            const task = doc.tasks[taskId];
            if (!task) throw new CapabilityDenied('unknown-task', `Unknown task: ${taskId}`);
            if (task.closedAt !== undefined) return { value: [], events: [] };
            task.closedAt = now;
            task.closeReason = reason;
            const ended = this.revokeWhere(doc, record => record.taskId === taskId, reason, now, revoked);
            const settled: AuditRecord[] = [];
            for (const record of Object.values(doc.authorizations)) {
                if (record.taskId !== taskId || record.state !== 'reserved') continue;
                record.state = 'revoked';
                record.settledAt = now;
                record.reason = reason;
                settled.push({ type: 'settle', authorizationId: record.id, taskId, digest: record.digest, state: 'revoked', reason });
            }
            this.prune(doc);
            return {
                value: ended.map(record => record.id),
                events: [{ type: 'task-close', taskId, reason, state: 'closed' }, ...ended.map(record => this.revokeEvent(record, reason)), ...settled],
            };
        }, { terminal: true });
    }

    async reserve(taskId: string, capability: NormalizedCapability): Promise<ExecutionReservation> {
        if (!isTaskId(taskId)) throw new CapabilityDenied('unknown-task', 'Invalid task id');
        const valid = validateNormalizedCapability(capability);
        const context: AuditContext = { taskId, digest: valid.digest, policyVersion: valid.policyVersion };
        return this.transact(context, (doc, now) => {
            const task = doc.tasks[taskId];
            if (!task) throw new CapabilityDenied('unknown-task', `Unknown task: ${taskId}`);
            if (task.closedAt !== undefined) throw new CapabilityDenied('task-closed', `Task has ended: ${taskId}`);
            if (valid.policyVersion !== doc.policyVersion)
                throw new CapabilityDenied('policy-version', `Capability policy version ${valid.policyVersion} is not current (${doc.policyVersion})`);
            if (task.remainingUses < 1) throw new CapabilityDenied('budget-uses', `Task has no executions left: ${taskId}`);
            const usesKey = capabilityUseKey(valid);
            const limit = Math.min(valid.runtime.uses, task.redemptionLimits?.[usesKey] ?? valid.runtime.uses);
            if ((task.redemptions[usesKey] ?? 0) >= limit)
                throw new CapabilityDenied('budget-uses', `Capability has no uses left: ${valid.digest}`);
            if (task.remainingRuntimeSeconds < valid.runtime.maxRuntimeSeconds)
                throw new CapabilityDenied('budget-runtime', `Task has ${task.remainingRuntimeSeconds}s left but needs ${valid.runtime.maxRuntimeSeconds}s`);
            const expiresAt = now + valid.runtime.ttlSeconds * 1000;
            if (!Number.isSafeInteger(expiresAt)) throw new CapabilityDenied('invalid-capability', 'Capability expiry overflows');
            const id = this.newId('exec', doc);
            const record: ExecutionRecord = {
                id, taskId, state: 'reserved', stage: 'reserved', digest: valid.digest, policyVersion: valid.policyVersion,
                capability: structuredClone(valid), createdAt: now, expiresAt,
            };
            doc.executions[id] = record;
            task.remainingUses -= 1;
            task.remainingRuntimeSeconds -= valid.runtime.maxRuntimeSeconds;
            task.redemptions[usesKey] = (task.redemptions[usesKey] ?? 0) + 1;
            task.redemptionLimits = { ...(task.redemptionLimits ?? {}), [usesKey]: limit };
            this.prune(doc);
            return {
                value: this.reservation(record),
                events: [{ type: 'reserve', taskId, executionId: id, digest: record.digest, policyVersion: record.policyVersion, state: 'reserved' }],
            };
        });
    }

    // Authorization records never touch the task budget: they exist so the gate has a durable, settleable record.
    async openAuthorization(taskId: string, capability: NormalizedCapability, authorizeReason?: string,
        maxAuthorizations?: number): Promise<AuthorizationReservation> {
        if (!isTaskId(taskId)) throw new CapabilityDenied('unknown-task', 'Invalid task id');
        const valid = validateNormalizedCapability(capability);
        return this.transact({ taskId, digest: valid.digest, policyVersion: valid.policyVersion }, (doc, now) => {
            const task = doc.tasks[taskId];
            if (!task) throw new CapabilityDenied('unknown-task', `Unknown task: ${taskId}`);
            if (task.closedAt !== undefined) throw new CapabilityDenied('task-closed', `Task has ended: ${taskId}`);
            if (valid.policyVersion !== doc.policyVersion)
                throw new CapabilityDenied('policy-version', `Capability policy version ${valid.policyVersion} is not current (${doc.policyVersion})`);
            // The count is judged inside the same transaction as the insert, so concurrent entries cannot overshoot.
            const used = task.authorizationCount ?? 0;
            if (maxAuthorizations !== undefined && used >= maxAuthorizations)
                throw new CapabilityDenied('budget-uses', `Authorization limit reached for the task: ${maxAuthorizations}`);
            task.authorizationCount = used + 1;
            const expiresAt = now + valid.runtime.ttlSeconds * 1000;
            if (!Number.isSafeInteger(expiresAt)) throw new CapabilityDenied('invalid-capability', 'Capability expiry overflows');
            const id = this.newId('auth', doc);
            // Only the digest is kept: the capability it names was validated by the caller (runtime.authorize) and is
            // never read back, so storing a second copy would only add a value nothing decides from.
            doc.authorizations[id] = {
                id, taskId, digest: valid.digest, policyVersion: valid.policyVersion,
                createdAt: now, expiresAt, state: 'reserved',
            };
            this.prune(doc);
            return {
                value: { authorizationId: id, taskId, digest: valid.digest, policyVersion: valid.policyVersion, expiresAt },
                events: [{ type: 'authorize', authorizationId: id, taskId, digest: valid.digest, policyVersion: valid.policyVersion,
                    state: 'reserved', ...(typeof authorizeReason === 'string' ? { reason: authorizeReason.slice(0, 512) } : {}) }],
            };
        });
    }

    // Settling is one-way and idempotent: a record that is already terminal is a no-op with no extra audit line, so a
    // settle that races with task close never throws. The state that is actually recorded is returned, so a caller can
    // report a settle that lost the race instead of assuming its own outcome won.
    //
    // What settles records is what the entry did. `expiresAt` is not re-judged here: an entry that ran past the window
    // still succeeded, and rewriting its outcome to "revoked" would make the log disagree with the work. The deadline is
    // a property of issuing the permit (authorize), and recovery uses it to name a permit nobody settled.
    async settleAuthorization(authorizationId: string, outcome: 'consumed' | 'revoked', settleReason = 'settled'): Promise<{ changed: boolean; state: AuthorizationState | undefined }> {
        if (!authorizationIdPattern.test(authorizationId)) throw new CapabilityDenied('invalid-transition', 'Invalid authorization id');
        const reason = reasonText(settleReason);
        type Settled = { changed: boolean; state: AuthorizationState | undefined };
        return this.transact<Settled>({ authorizationId }, (doc, now) => {
            const record = doc.authorizations[authorizationId];
            if (!record) throw new CapabilityDenied('invalid-transition', `Unknown authorization: ${authorizationId}`);
            if (record.state !== 'reserved') return { value: { changed: false, state: record.state }, events: [] };
            record.state = outcome;
            record.settledAt = now;
            record.reason = reason;
            this.prune(doc);
            return {
                value: { changed: true, state: outcome },
                events: [{ type: 'settle', authorizationId: record.id, taskId: record.taskId, digest: record.digest, state: outcome, reason }],
            };
        }, { terminal: true });
    }

    async activate(executionId: string, capability: NormalizedCapability): Promise<ExecutionRecord> {
        return this.transact({ executionId, digest: capability?.digest }, (doc, now) => {
            const record = this.find(doc, executionId);
            validateNormalizedCapability(capability);
            if (capability.digest !== record.digest)
                throw new CapabilityDenied('digest-mismatch', `Capability digest changed for ${executionId}`);
            if (capability.policyVersion !== doc.policyVersion || record.policyVersion !== doc.policyVersion)
                throw new CapabilityDenied('policy-version', `Capability policy version is not current for ${executionId}`);
            const task = doc.tasks[record.taskId];
            if (!task) throw new CapabilityDenied('unknown-task', `Unknown task: ${record.taskId}`);
            if (task.closedAt !== undefined) throw new CapabilityDenied('task-closed', `Task has ended: ${record.taskId}`);
            if (record.state !== 'reserved' || record.stage !== 'reserved')
                throw new CapabilityDenied('invalid-transition', `Execution is not reserved: ${executionId}`);
            if (now >= record.expiresAt) throw new CapabilityDenied('expired', `Execution expired before it started: ${executionId}`);
            record.state = 'active';
            record.stage = 'prepared';
            record.activatedAt = now;
            return { value: structuredClone(record), events: [] };
        });
    }

    async beginSpawn(executionId: string): Promise<void> {
        await this.transact({ executionId }, (doc) => {
            const record = this.find(doc, executionId);
            if (record.state !== 'active' || record.stage !== 'prepared')
                throw new CapabilityDenied('invalid-transition', `Execution is not prepared: ${executionId}`);
            record.stage = 'spawning';
            return { value: undefined, events: [] };
        });
    }

    async markStarted(executionId: string, pid: number, startTicks: number): Promise<void> {
        if (!integer(pid, 1)) throw new CapabilityDenied('spawn-failed', 'Invalid process id');
        if (!integer(startTicks, 1)) throw new CapabilityDenied('spawn-failed', 'Invalid process start time');
        await this.transact({ executionId }, (doc, now) => {
            const record = this.find(doc, executionId);
            if (record.state !== 'active' || record.stage !== 'spawning')
                throw new CapabilityDenied('invalid-transition', `Execution is not spawning: ${executionId}`);
            record.stage = 'started';
            record.pid = pid;
            record.startTicks = startTicks;
            record.startedAt = now;
            return { value: undefined, events: [] };
        });
    }

    async consume(executionId: string, result: { exitCode?: number | null; signal?: string | null } = {}): Promise<boolean> {
        return this.transact({ executionId }, (doc, now) => {
            const record = this.find(doc, executionId);
            if (record.state === 'consumed') return { value: false, events: [] };
            if (record.state !== 'active' || record.stage !== 'started')
                throw new CapabilityDenied('invalid-transition', `Execution did not start: ${executionId}`);
            record.state = 'consumed';
            record.stage = undefined;
            record.finishedAt = now;
            record.exitCode = result.exitCode ?? null;
            record.signal = result.signal ?? null;
            return {
                value: true,
                events: [{ type: 'finish', taskId: record.taskId, executionId, state: 'consumed', exitCode: record.exitCode }],
            };
        }, { terminal: true });
    }

    async revoke(executionId: string, revokeReason = 'manual'): Promise<boolean> {
        const reason = reasonText(revokeReason);
        return this.transact({ executionId }, (doc, now, revoked) => {
            const record = this.find(doc, executionId);
            if (terminal(record)) return { value: false, events: [] };
            record.state = 'revoked';
            record.stage = undefined;
            record.finishedAt = now;
            record.reason = reason;
            revoked.add([record], reason);
            return { value: true, events: [this.revokeEvent(record, reason)] };
        }, { terminal: true });
    }

    async revokeTask(taskId: string, revokeReason = 'task-end'): Promise<string[]> {
        if (!isTaskId(taskId)) throw new CapabilityDenied('unknown-task', 'Invalid task id');
        const reason = reasonText(revokeReason);
        return this.transact({ taskId }, (doc, now, revoked) => {
            if (!doc.tasks[taskId]) throw new CapabilityDenied('unknown-task', `Unknown task: ${taskId}`);
            const ended = this.revokeWhere(doc, record => record.taskId === taskId, reason, now, revoked);
            return { value: ended.map(record => record.id), events: ended.map(record => this.revokeEvent(record, reason)) };
        }, { terminal: true });
    }

    async revokeAll(revokeReason = 'manual'): Promise<string[]> {
        const reason = reasonText(revokeReason);
        return this.transact({}, (doc, now, revoked) => {
            const ended = this.revokeWhere(doc, () => true, reason, now, revoked);
            return { value: ended.map(record => record.id), events: ended.map(record => this.revokeEvent(record, reason)) };
        }, { terminal: true });
    }

    async changePolicy(version: number, revokeReason = 'policy-change'): Promise<string[]> {
        if (!integer(version, 1)) throw new CapabilityDenied('policy-version', 'Invalid capability policy version');
        const reason = reasonText(revokeReason);
        return this.transact({ policyVersion: version }, (doc, now, revoked) => {
            if (version <= doc.policyVersion) throw new CapabilityDenied('policy-version', 'Capability policy version must increase');
            doc.policyVersion = version;
            const ended = this.revokeWhere(doc, () => true, reason, now, revoked);
            return {
                value: ended.map(record => record.id),
                events: [{ type: 'policy-change', policyVersion: version, reason }, ...ended.map(record => this.revokeEvent(record, reason))],
            };
        }, { terminal: true });
    }

    private revokeWhere(doc: LedgerDocument, predicate: (record: ExecutionRecord) => boolean, reason: string, now: number,
        revoked: RevokedSet): ExecutionRecord[] {
        const ended: ExecutionRecord[] = [];
        for (const record of Object.values(doc.executions)) {
            if (terminal(record) || !predicate(record)) continue;
            record.state = 'revoked';
            record.stage = undefined;
            record.finishedAt = now;
            record.reason = reason;
            ended.push(record);
        }
        if (ended.length) revoked.add(ended, reason);
        return ended;
    }

    private revokeEvent(record: ExecutionRecord, reason: string): AuditRecord {
        return { type: 'revoke', taskId: record.taskId, executionId: record.id, state: 'revoked', reason, pid: record.pid };
    }

    // A prepared record proves that no process was spawned yet, so it can be cancelled. Once the spawn intent is
    // recorded the process may have started, so the conservative outcome is "consumed" and the budget stays spent.
    // Recovery is idempotent inside one process: a caller that failed after the ledger was already recovered (a patch
    // reconciliation, for example) must be able to retry, and it gets the same report rather than an error.
    async recover(): Promise<RecoveryReport> {
        if (this.recovered) return this.recoveryReport!;
        if (this.recovering) throw new CapabilityDenied('invalid-transition', 'Capability ledger recovery is already running');
        this.recovering = true;
        try {
            const report = await this.transact({}, (doc, now, revoked) => {
                this.claimOwner(now);
                const recovered: RecoveryEntry[] = [];
                const events: AuditRecord[] = [];
                for (const record of Object.values(doc.authorizations)) {
                    if (record.state !== 'reserved') continue;
                    record.state = 'revoked';
                    record.settledAt = now;
                    // A permit whose window had already lapsed when the process died is named as such; one that was
                    // still inside its window simply was not settled.
                    record.reason = now >= record.expiresAt ? 'expired' : 'recovered-unsettled';
                    events.push({ type: 'settle', authorizationId: record.id, taskId: record.taskId, digest: record.digest, state: 'revoked', reason: record.reason });
                }
                for (const record of Object.values(doc.executions)) {
                    if (terminal(record)) continue;
                    const started = record.stage === 'spawning' || record.stage === 'started';
                    const outcome: RecoveryEntry['outcome'] = started ? 'consumed' : 'revoked';
                    const recoveryReason = started ? 'recovered-unknown' : now >= record.expiresAt ? 'expired' : 'recovered-not-started';
                    record.state = outcome;
                    record.stage = undefined;
                    record.finishedAt = now;
                    record.reason = recoveryReason;
                    // A process that may still run is a cleanup obligation from the moment its record ends. Writing it into
                    // the cleanup map in this same commit is what keeps a crash between this commit and the reap from
                    // forgetting the group.
                    if (started && record.pid !== undefined) {
                        doc.cleanup[record.id] = { executionId: record.id, pid: record.pid, ...(record.startTicks !== undefined ? { startTicks: record.startTicks } : {}) };
                    }
                    recovered.push({ executionId: record.id, outcome, reason: recoveryReason });
                    events.push({ type: 'recover', taskId: record.taskId, executionId: record.id, state: outcome, reason: recoveryReason, pid: record.pid });
                }
                // A task that was open when the previous process died can never be resumed: closing it here stops the
                // ledger from accumulating tasks that no turn will ever end.
                for (const task of Object.values(doc.tasks)) {
                    if (task.closedAt !== undefined) continue;
                    task.closedAt = now;
                    task.closeReason = 'recovered';
                    events.push({ type: 'task-close', taskId: task.id, reason: 'recovered', state: 'closed' });
                }
                this.prune(doc);
                // The executions that ended as revoked are reported through the one revocation set, exactly as any other
                // transaction does, so no caller has to rebuild the ids from the recovery entries.
                revoked.add(recovered.filter(entry => entry.outcome === 'revoked').map(entry => ({ id: entry.executionId })), 'recovered');
                return { value: { recovered }, events };
            }, { terminal: true });
            this.recovered = true;
            this.recoveryReport = report;
            return report;
        } finally { this.recovering = false; }
    }

    // A process group that could not be signalled is written here so a later runtime retries it; the executor keeps
    // its in-memory copy only as a cache of this record.
    async recordCleanup(record: CleanupRecord): Promise<void> {
        const values = ownRecord(record);
        if (!values || !isExecutionId(values.executionId) || !integer(values.pid, 1) ||
            (values.startTicks !== undefined && !integer(values.startTicks, 0)))
            throw new CapabilityDenied('invalid-capability', 'Invalid cleanup record');
        const cleanup: CleanupRecord = {
            executionId: values.executionId,
            pid: values.pid,
            ...(values.startTicks !== undefined ? { startTicks: values.startTicks } : {}),
        };
        await this.transact({ executionId: cleanup.executionId }, (doc) => {
            doc.cleanup[cleanup.executionId] = cleanup;
            return { value: undefined, events: [] };
        }, { terminal: true });
    }

    async clearCleanup(executionId: string): Promise<boolean> {
        if (!isExecutionId(executionId)) throw new CapabilityDenied('invalid-transition', 'Invalid execution id');
        return this.transact({ executionId }, (doc) => {
            if (!doc.cleanup[executionId]) return { value: false, events: [] };
            delete doc.cleanup[executionId];
            return { value: true, events: [] };
        }, { terminal: true });
    }

    async listCleanup(): Promise<CleanupRecord[]> {
        return Object.values(this.load().cleanup).map(record => ({ ...record }));
    }

    // The proof that this ledger may be used again: the lock can be taken and the document can be read and validated. It
    // changes nothing, so it can run on every turn without terminating records the way a second recover() would.
    async probe(): Promise<void> {
        await this.transact({}, () => ({ value: undefined, events: [] }), { terminal: true });
    }

    // A patch manager asks this without awaiting: whether a set may still be replanned depends on its task being open,
    // and the answer has to come from the same document the ledger would refuse a new authorization on. `undefined`
    // means the ledger cannot be read, which is never treated as "open".
    taskOpen(taskId: string): boolean | undefined {
        if (!isTaskId(taskId)) return undefined;
        try {
            const task = this.load().tasks[taskId];
            if (!task) return undefined;
            return task.closedAt === undefined;
        } catch { return undefined; }
    }

    async currentPolicyVersion(): Promise<number> {
        return this.load().policyVersion;
    }

    async readTask(taskId: string): Promise<TaskRecord | undefined> {
        if (!isTaskId(taskId)) throw new CapabilityDenied('unknown-task', 'Invalid task id');
        return this.load().tasks[taskId];
    }

    async read(executionId: string): Promise<ExecutionRecord | undefined> {
        if (!isExecutionId(executionId)) throw new CapabilityDenied('invalid-transition', 'Invalid execution id');
        return this.load().executions[executionId];
    }

    async listRunning(taskId?: string): Promise<ExecutionRecord[]> {
        if (taskId !== undefined && !isTaskId(taskId)) throw new CapabilityDenied('unknown-task', 'Invalid task id');
        return Object.values(this.load().executions).filter(record => !terminal(record) && (taskId === undefined || record.taskId === taskId));
    }
}

