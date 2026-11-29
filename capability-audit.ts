import { closeSync, constants, fsyncSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { CapabilityDenied, ownRecord } from './capability.ts';
import { PrivateDirectory } from './capability-state.ts';

export type AuditType = 'task-open' | 'task-close' | 'reserve' | 'start' | 'finish' | 'revoke' | 'deny' | 'recover' | 'policy-change' | 'cleanup-failure'
    | 'lock-failure' | 'audit-failure'
    | 'copy-create' | 'copy-release' | 'copy-gc' | 'patch-prepare' | 'patch-approve' | 'patch-apply' | 'patch-abort' | 'patch-recover'
    | 'authorize' | 'settle' | 'delegation' | 'gate-refused';

export interface AuditRecord {
    type: AuditType;
    authorizationId?: string;
    taskId?: string;
    executionId?: string;
    digest?: string;
    policyVersion?: number;
    state?: string;
    reason?: string;
    pid?: number;
    exitCode?: number | null;
    paths?: string[];
}

const auditTypes = new Set<AuditType>([
    'task-open', 'task-close', 'reserve', 'start', 'finish', 'revoke', 'deny', 'recover', 'policy-change', 'cleanup-failure',
    'lock-failure', 'audit-failure',
    'copy-create', 'copy-release', 'copy-gc', 'patch-prepare', 'patch-approve', 'patch-apply', 'patch-abort', 'patch-recover',
    'authorize', 'settle', 'delegation', 'gate-refused',
]);
const ansi = /[\x1b\u009b](?:\[[0-9;?]*[ -/]*[@-~]|[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[@-Z\\-_])/gu;
const valueLimit = 512;
const pathLimit = 16;

// The audit is a dependency of whatever it records, so every way of failing to open, write or prove it is one typed
// refusal. Callers act on the code instead of re-reading an fs error, and the reason they surface is the one found here.
const auditUnavailable = (reason: string, cause?: unknown) =>
    new CapabilityDenied('audit-unavailable', `Capability audit is unavailable: ${reason}`, cause === undefined ? undefined : { cause });

// A caller that caught a failed audit call hands it here instead of composing its own message: an already classified
// failure keeps its wording, and anything else becomes the same refusal.
export const auditFailure = (error: unknown): CapabilityDenied =>
    error instanceof CapabilityDenied && error.code === 'audit-unavailable'
        ? error
        : auditUnavailable((error as Error).message, error);

const sanitize = (value: string) => value.replace(ansi, '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();

function text(value: unknown, limit = valueLimit): string | undefined {
    if (typeof value !== 'string') return undefined;
    const clean = sanitize(value);
    return clean.length > limit ? clean.slice(0, limit) + '...' : clean;
}

// The audit line is built from this allow-list, so an accidental extra property (a task body, a grants blob, an
// environment value) cannot reach the log even when a caller passes it.
function entry(record: AuditRecord, at: number): Record<string, string | number | null | string[]> {
    const fields = ownRecord(record);
    if (!fields || !auditTypes.has(fields.type as AuditType)) throw new Error('Invalid capability audit record');
    const result: Record<string, string | number | null | string[]> = { type: fields.type as AuditType, at };
    if (typeof fields.authorizationId === 'string' && /^auth-[0-9a-f]{16}$/.test(fields.authorizationId)) result.authorizationId = fields.authorizationId;
    for (const key of ['taskId', 'executionId', 'digest', 'state', 'reason'] as const) {
        const value = text(fields[key]);
        if (value) result[key] = value;
    }
    if (typeof fields.policyVersion === 'number' && Number.isSafeInteger(fields.policyVersion)) result.policyVersion = fields.policyVersion;
    if (typeof fields.pid === 'number' && Number.isSafeInteger(fields.pid) && fields.pid > 0) result.pid = fields.pid;
    if (fields.exitCode === null) result.exitCode = null;
    else if (typeof fields.exitCode === 'number' && Number.isSafeInteger(fields.exitCode)) result.exitCode = fields.exitCode;
    if (Array.isArray(fields.paths)) {
        const paths = fields.paths.slice(0, pathLimit).map(path => text(path)).filter((path): path is string => !!path);
        if (paths.length) result.paths = paths;
        // The caller does not truncate: the total stays visible even when the stored array is capped.
        if (fields.paths.length > pathLimit) {
            const suffix = `paths:${fields.paths.length}`;
            result.reason = result.reason === undefined ? suffix : `${String(result.reason)}; ${suffix}`.slice(0, valueLimit);
        }
    }
    return result;
}

// One writer appends with O_APPEND. An operator may point several processes at the same file, which is why a failed
// write is never repaired by truncating back to a remembered size: bytes another process appended in between would be
// removed with it.
export class CapabilityAudit {
    readonly path: string;
    private readonly directory: PrivateDirectory;
    private readonly name: string;
    private readonly fd: number;
    private clock: () => number;
    private closed = false;
    // The marker that still has to close a failed write. While it is pending the log may end in half a line, so nothing
    // else is appended; once it lands the log is consistent again and the handle is usable. Every record refused in the
    // meantime is carried by the marker (the first ones in full, the rest counted), so a record that was turned away is
    // never one the log knows nothing about.
    private pending: { at: number; dropped: ReturnType<typeof entry>; refused: ReturnType<typeof entry>[]; refusedCount: number } | undefined;
    constructor(path: string, options: { clock?: () => number } = {}) {
        if (typeof path !== 'string' || !path.length || path.length > 4096 || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path))
            throw auditUnavailable('Invalid path: use an absolute path');
        this.path = path;
        this.clock = options.clock ?? Date.now;
        // A parent that is not a private directory of the owner's is refused here: a log the session may rewrite is not a
        // log, so this is a refusal to record, never a reason to record nothing.
        let directory: PrivateDirectory;
        try { directory = new PrivateDirectory(dirname(path)); }
        catch (error) { throw auditUnavailable((error as Error).message, error); }
        this.directory = directory;
        this.name = basename(path);
        try { this.fd = directory.open(this.name, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY, 0o600); }
        catch (error) { directory.close(); throw auditUnavailable((error as Error).message, error); }
    }

    private writeLine(line: string): void {
        const written = writeSync(this.fd, line);
        if (written !== Buffer.byteLength(line)) throw new Error('Capability audit write was incomplete');
        fsyncSync(this.fd);
    }

    append(record: AuditRecord): void {
        if (this.closed) throw auditUnavailable('the log is closed');
        const at = this.clock();
        if (!Number.isSafeInteger(at) || at < 0) throw auditUnavailable('the clock is invalid');
        const fields = entry(record, at);
        if (this.pending) {
            try { this.repair(); }
            catch (error) {
                if (this.pending.refused.length < pathLimit) this.pending.refused.push(fields);
                this.pending.refusedCount += 1;
                throw error;
            }
        }
        try { this.writeLine(JSON.stringify(fields) + '\n'); }
        catch (error) {
            // A short or failed write can leave half a line. The partial bytes are closed with a newline and followed by a
            // marker line, so the damage stays visible and the next record still starts on its own line. The marker
            // carries the record that could not be written (its ids, digest, state and reason). A marker that cannot be
            // written now is kept and written before anything else, so a passing failure (a full disk that was cleared)
            // leaves a consistent log and a usable handle instead of one refused for the rest of the session.
            this.pending = { at: this.clock(), dropped: fields, refused: [], refusedCount: 0 };
            try { this.repair(); } catch { /* still pending */ }
            throw error instanceof CapabilityDenied ? error : auditUnavailable((error as Error).message, error);
        }
    }

    private repair(): void {
        if (this.pending === undefined) return;
        const { at, dropped, refused, refusedCount } = this.pending;
        const marker = { type: 'audit-failure', at, reason: 'audit-write-incomplete', dropped, ...(refusedCount ? { refused, refusedCount } : {}) };
        try { this.writeLine('\n' + JSON.stringify(marker) + '\n'); }
        catch (error) { throw auditUnavailable(`an earlier write could not be completed and its marker cannot be written yet: ${(error as Error).message}`, error); }
        this.pending = undefined;
    }

    // The proof that this log may be used again: the handle is open, the marker of an earlier failure (if any) has
    // landed, and the descriptor still accepts the one call that cannot leave a trace. A ledger that answers but a log
    // that cannot be written is not an available gate, so the caller checks both.
    available(): void {
        if (this.closed) throw auditUnavailable('the log is closed');
        this.repair();
        try { fsyncSync(this.fd); }
        catch (error) { throw auditUnavailable((error as Error).message, error); }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try { closeSync(this.fd); } catch { /* the descriptor is already gone */ }
        this.directory.close();
    }
}
