import { spawn as nodeSpawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { processGroupStartTimes, processStartTicks } from './capability-proc.ts';
import { CapabilityDenied, type CapabilityDenialCode } from './capability.ts';
import { auditFailure, type CapabilityAudit } from './capability-audit.ts';
import { assertCapabilityWithinPolicy, buildExecutionProfile, normalizeCapabilityPolicy, toSandboxConfig, verifyCapabilityPaths, type CapabilityPolicy, type CopyGrantScope, type ExecutionProfile } from './capability-profile.ts';
import type { CapabilityLedger, CleanupRecord, ExecutionReservation } from './capability-ledger.ts';

export interface ExecutionSpec { argv: string[] }
export interface ExecutionOutcome {
    executionId: string;
    state: 'consumed' | 'revoked';
    reason?: string;
    exitCode: number | null;
    signal: string | null;
    output: string;
    cleanupFailure?: string;
}
export interface SandboxPlan { argv: string[]; env: NodeJS.ProcessEnv }
export type SandboxWrapper = (profile: ExecutionProfile, spec: ExecutionSpec, signal: AbortSignal) => Promise<SandboxPlan>;
export interface CapabilityChild {
    pid?: number;
    stdout?: NodeJS.ReadableStream | null;
    stderr?: NodeJS.ReadableStream | null;
    once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
    once(event: 'error', listener: (error: Error) => void): unknown;
}
export type CapabilitySpawn = (argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv; detached: true; stdio: ['ignore', 'pipe', 'pipe'] }) => CapabilityChild;
export interface ExecutorTimers { set(callback: () => void, milliseconds: number): unknown; clear(handle: unknown): void }
export interface CapabilityExecutorOptions {
    ledger: CapabilityLedger;
    audit: CapabilityAudit;
    systemReads: string[];
    policy: CapabilityPolicy;
    clock?: () => number;
    sandbox?: SandboxWrapper;
    spawn?: CapabilitySpawn;
    signalGroup?: (pid: number, signal: NodeJS.Signals) => void;
    timers?: ExecutorTimers;
    killGraceMs?: number;
    procStartTicks?: (pid: number) => number;
    processGroupStartTimes?: (pgid: number) => number[];
    outputLimit?: number;
    lockedRoots?: () => readonly string[];
    copyScope?: (taskId: string) => CopyGrantScope;
}

interface RunningEntry {
    reservation: ExecutionReservation;
    profile: ExecutionProfile;
    pid?: number;
    startTicks?: number;
    revoked?: string;
    timer?: unknown;
    grace?: unknown;
    settled: boolean;
    chunks: Buffer[];
    bytes: number;
    truncated: boolean;
    cleanupFailure?: string;
}

interface PendingCleanup {
    pid: number;
    executionId: string;
    startTicks?: number;
}

// Only these errors prove that the process is gone. Anything else (EACCES, a parse failure) leaves the identity of the
// pid unknown, and a pid that cannot be identified must not be signalled.
const gone = (error: unknown): boolean => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ESRCH' || code === 'ENOENT';
};

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

// Only these names reach the child. SRT returns its own environment, which is derived from process.env, so it must
// never be passed through as-is: an API token in the parent's environment would otherwise enter the sandbox.
export const executionEnvironmentKeys = [
    'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'USER', 'LOGNAME', 'SHELL',
    'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'AWS_CA_BUNDLE',
    'GIT_SSL_CAINFO', 'PIP_CERT', 'DENO_CERT', 'NIX_SSL_CERT_FILE', 'NO_PROXY', 'no_proxy',
];
// Proxy URLs and JAVA_TOOL_OPTIONS can carry credentials (user:pass@host, -Djavax.net.ssl.trustStorePassword). They
// are dropped even when the name is otherwise harmless, because the value is what would leak into the sandbox.
const credentialPattern = /(?:\/\/|@)[^/@\s]*:[^/@\s]*@|password=|passwd=|secret=|token=/i;

export function executionEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const key of executionEnvironmentKeys) {
        const value = source[key];
        if (typeof value === 'string' && !credentialPattern.test(value)) environment[key] = value;
    }
    return environment;
}

// An incomplete trailing UTF-8 sequence is removed rather than replaced, so truncation never invents a character.
function completeUtf8(buffer: Buffer): Buffer {
    let start = buffer.length;
    while (start > 0 && (buffer[start - 1]! & 0xc0) === 0x80) start--;
    if (start === 0) return buffer;
    const lead = buffer[start - 1]!;
    const needed = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    return buffer.length - (start - 1) >= needed ? buffer : buffer.subarray(0, start - 1);
}

// The session-level SRT configuration is initialized by the host. A run is refused when that session can reach the
// network through a Unix socket or a local bind, because per-run allowedDomains cannot take those back.
async function srtSandbox(profile: ExecutionProfile, spec: ExecutionSpec, signal: AbortSignal): Promise<SandboxPlan> {
    const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
    if (SandboxManager.getAllowUnixSockets()?.length) throw new CapabilityDenied('sandbox-failed', 'SRT allows Unix sockets; capability runs require none');
    if (SandboxManager.getAllowLocalBinding()) throw new CapabilityDenied('sandbox-failed', 'SRT allows local binding; capability runs require none');
    const plan = await SandboxManager.wrapWithSandboxArgv(spec.argv.map(quote).join(' '), '/bin/bash', toSandboxConfig(profile), signal, profile.cwd);
    return { argv: plan.argv, env: plan.env };
}

const defaultTimers: ExecutorTimers = { set: (callback, milliseconds) => setTimeout(callback, milliseconds), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };
const defaultSpawn: CapabilitySpawn = (argv, options) => nodeSpawn(argv[0]!, argv.slice(1), options);
const defaultSignalGroup = (pid: number, signal: NodeJS.Signals) => process.kill(-pid, signal);

export class CapabilityExecutor {
    private readonly ledger: CapabilityLedger;
    private readonly audit: CapabilityAudit;
    private readonly systemReads: string[];
    private readonly policy: CapabilityPolicy;
    private readonly clock: () => number;
    private readonly sandbox: SandboxWrapper;
    private readonly spawnProcess: CapabilitySpawn;
    private readonly signalGroup: (pid: number, signal: NodeJS.Signals) => void;
    private readonly timers: ExecutorTimers;
    private readonly killGraceMs: number;
    private readonly procStartTicks: (pid: number) => number;
    private readonly processGroupStartTimes: (pgid: number) => number[];
    private readonly outputLimit: number;
    private readonly lockedRoots?: () => readonly string[];
    private readonly copyScope?: (taskId: string) => CopyGrantScope;
    private readonly entries = new Map<string, RunningEntry>();
    private readonly pendingCleanup = new Map<string, PendingCleanup>();
    private readonly unsubscribe: () => void;

    constructor(options: CapabilityExecutorOptions) {
        this.ledger = options.ledger;
        this.audit = options.audit;
        this.systemReads = options.systemReads;
        this.policy = normalizeCapabilityPolicy(options.policy);
        this.clock = options.clock ?? Date.now;
        this.sandbox = options.sandbox ?? srtSandbox;
        this.spawnProcess = options.spawn ?? defaultSpawn;
        this.signalGroup = options.signalGroup ?? defaultSignalGroup;
        this.timers = options.timers ?? defaultTimers;
        this.killGraceMs = options.killGraceMs ?? 2000;
        this.procStartTicks = options.procStartTicks ?? processStartTicks;
        this.processGroupStartTimes = options.processGroupStartTimes ?? processGroupStartTimes;
        this.outputLimit = options.outputLimit ?? 256 * 1024;
        this.lockedRoots = options.lockedRoots;
        this.copyScope = options.copyScope;
        if (!Number.isSafeInteger(this.killGraceMs) || this.killGraceMs < 0 || !Number.isSafeInteger(this.outputLimit) || this.outputLimit < 0)
            throw new Error('Invalid capability executor limits');
        // The ledger knows which records became terminal, so this is the only place that has to translate a revocation
        // into a signal. stopTask, stopAll, changePolicy and closeTask all arrive here, through the notification alone.
        this.unsubscribe = this.ledger.onRevoked((ids, reason) => { this.stopExecutions(ids, reason); });
    }

    // Releasing the subscription keeps a closed executor from being signalled by a ledger that outlives it.
    close(): void { this.unsubscribe(); }

    running(): string[] {
        return [...this.entries.values()].filter(entry => !entry.settled).map(entry => entry.reservation.executionId);
    }

    pendingCleanups(): number {
        return this.pendingCleanup.size;
    }

    async start(reservation: ExecutionReservation, spec: ExecutionSpec, options: { signal?: AbortSignal } = {}): Promise<ExecutionOutcome> {
        validateSpec(spec);
        const executionId = reservation.executionId;
        if (this.entries.has(executionId)) throw new CapabilityDenied('invalid-transition', `Execution is already running: ${executionId}`);

        // The reservation the caller passed is only a hint: the activated record is what the ledger will treat as
        // this execution, so every later decision (task, expiry, capability) comes from it.
        let activated;
        try { activated = await this.ledger.activate(executionId, reservation.capability); }
        catch (error) {
            if (error instanceof CapabilityDenied) throw error;
            throw new CapabilityDenied('ledger-unavailable', String((error as Error).message), { cause: error });
        }
        if (activated.taskId !== reservation.taskId || activated.expiresAt !== reservation.expiresAt ||
            activated.digest !== reservation.digest || activated.capability.digest !== reservation.digest)
            throw new CapabilityDenied('digest-mismatch', `Reservation does not match the activated record: ${executionId}`);
        const checked = activated.capability;
        const canonical: ExecutionReservation = {
            executionId, taskId: activated.taskId, digest: activated.digest, policyVersion: activated.policyVersion,
            expiresAt: activated.expiresAt, capability: checked,
        };
        let profile: ExecutionProfile;
        try {
            assertCapabilityWithinPolicy(checked, this.policy, this.lockedRoots, this.copyScope?.(canonical.taskId));
            profile = buildExecutionProfile({
                capability: checked,
                taskId: canonical.taskId,
                executionId,
                expiresAt: canonical.expiresAt,
                systemReads: this.systemReads,
                protectedPaths: this.policy.protectedPaths,
                denyRead: this.policy.denyRead,
            });
        } catch (error) {
            await this.deny(executionId, 'profile-rejected', error);
            throw error;
        }

        const entry: RunningEntry = { reservation: canonical, profile, settled: false, chunks: [], bytes: 0, truncated: false };
        this.entries.set(executionId, entry);
        const controller = new AbortController();
        const abort = () => { void this.revoke(executionId, 'cancelled').catch(error => this.recordCleanupFailure(executionId, `Cancellation failed: ${(error as Error).message}`)); };
        if (options.signal) {
            if (options.signal.aborted) abort();
            else options.signal.addEventListener('abort', abort, { once: true });
        }
        try {
            await this.ledger.beginSpawn(executionId);
            if (entry.revoked) return await this.settleRevoked(entry);
            // The deadline runs from before the sandbox is built, so a slow wrap cannot extend the run.
            this.arm(entry);
            const plan = await this.wrap(entry, spec, controller.signal);
            if (entry.revoked) return await this.settleRevoked(entry);
            if (options.signal?.aborted) { await this.revoke(executionId, 'cancelled'); return await this.settleRevoked(entry); }

            try {
                if (this.clock() >= profile.expiresAt) { await this.revoke(executionId, 'expired'); return await this.settleRevoked(entry); }
                const record = await this.ledger.read(executionId);
                if (!record || record.state !== 'active' || record.stage !== 'spawning') return await this.settleRevoked(entry);
                // A revocation may have landed while the ledger was being read; the process must not be spawned for a
                // record that is already terminal.
                if (entry.revoked) return await this.settleRevoked(entry);
                assertCapabilityWithinPolicy(entry.reservation.capability, this.policy, this.lockedRoots, this.copyScope?.(entry.reservation.taskId));
                // The system reads the run always receives are part of the executed path set, so they are re-checked here
                // with the capability instead of being trusted because they were valid when the profile was built.
                verifyCapabilityPaths(entry.reservation.capability, this.systemReads);
            } catch (error) {
                await this.deny(executionId, 'profile-rejected', error);
                throw error;
            }

            let child: CapabilityChild;
            try {
                child = this.spawnProcess(plan.argv, { cwd: profile.cwd, env: executionEnvironment(plan.env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (error) {
                await this.deny(executionId, 'spawn-failed', error);
                throw error;
            }
            if (!child.pid) {
                const error = new CapabilityDenied('spawn-failed', 'The sandboxed process did not report a pid');
                await this.deny(executionId, 'spawn-failed', error);
                throw error;
            }
            entry.pid = child.pid;
            this.collect(entry, child);
            // Attach before any await: a very short command can exit while the ledger lock is still being taken.
            const exiting = this.wait(child);
            let ticks: number;
            try { ticks = this.procStartTicks(child.pid); }
            catch (error) {
                this.terminate(entry, 'SIGKILL');
                await this.deny(executionId, 'spawn-failed', error);
                throw error;
            }
            entry.startTicks = ticks;
            try { await this.ledger.markStarted(executionId, child.pid, ticks); }
            catch (error) {
                this.terminate(entry, 'SIGKILL');
                if (entry.revoked) return await this.settleRevoked(entry);
                throw error;
            }
            // The ledger may have been revoked while markStarted was waiting for the lock: the entry must not keep the
            // process alive after the record it belongs to is terminal.
            if (entry.revoked) { this.terminate(entry); return await this.settleRevoked(entry); }
            try {
                this.audit.append({ type: 'start', taskId: entry.reservation.taskId, executionId, digest: profile.digest, policyVersion: profile.policyVersion, pid: child.pid });
            } catch (error) {
                this.terminate(entry, 'SIGKILL');
                await this.ledger.revoke(executionId, 'audit-unavailable');
                throw auditFailure(error);
            }
            return await this.finish(entry, await exiting);
        } finally {
            options.signal?.removeEventListener('abort', abort);
            this.disarm(entry);
            entry.settled = true;
            this.entries.delete(executionId);
        }
    }

    // One stop path for every reason an execution ends. The in-memory entry is stopped first, so a ledger that cannot be
    // written (locked, unavailable, corrupt) cannot leave a process running; the record is written afterwards and the
    // ledger's notification repeats the stop harmlessly. The failure is still returned, because the task is then in an
    // unknown state.
    async revoke(executionId: string, revokeReason = 'manual'): Promise<boolean> {
        this.stopWhere(entry => entry.reservation.executionId === executionId, revokeReason);
        return this.ledger.revoke(executionId, revokeReason);
    }

    async stopTask(taskId: string, revokeReason = 'task-end'): Promise<number> {
        const stopped = this.stopWhere(entry => entry.reservation.taskId === taskId, revokeReason);
        await this.ledger.revokeTask(taskId, revokeReason);
        return stopped;
    }

    // Used by the ledger's revocation notification: the ids are authoritative and no second revocation pass is needed.
    stopExecutions(executionIds: readonly string[], reason: string): number {
        const ids = new Set(executionIds);
        return this.stopWhere(entry => ids.has(entry.reservation.executionId), reason);
    }

    async stopAll(revokeReason = 'manual'): Promise<number> {
        const stopped = this.stopWhere(() => true, revokeReason);
        await this.ledger.revokeAll(revokeReason);
        return stopped;
    }

    private stopWhere(predicate: (entry: RunningEntry) => boolean, reason: string): number {
        let stopped = 0;
        for (const entry of this.entries.values()) {
            if (entry.settled || !predicate(entry)) continue;
            if (!entry.revoked) entry.revoked = reason;
            this.terminate(entry);
            stopped += 1;
        }
        return stopped;
    }

    // Pending groups recorded in the ledger (by a previous process, by recovery for a run that may still be alive, or by
    // this one) are retried here, so a restart does not forget them.
    restoreCleanup(records: CleanupRecord[]): void {
        for (const record of records) if (!this.pendingCleanup.has(record.executionId)) this.pendingCleanup.set(record.executionId, { ...record });
    }

    // A group that could not be signalled is kept so the host can retry instead of treating the run as fully cleaned.
    async retryCleanup(): Promise<number> {
        for (const [executionId, pending] of [...this.pendingCleanup]) {
            if (this.stopVerified(pending.executionId, pending.pid, pending.startTicks)) this.forgetCleanup(executionId);
        }
        return this.pendingCleanup.size;
    }

    private rememberCleanup(pending: PendingCleanup): void {
        this.pendingCleanup.set(pending.executionId, pending);
        void this.ledger.recordCleanup(pending).catch(() => { /* the in-memory retry still runs */ });
    }

    private forgetCleanup(executionId: string): void {
        this.pendingCleanup.delete(executionId);
        void this.ledger.clearCleanup(executionId).catch(() => { /* a stale record is retried next start */ });
    }

    // The pid alone does not identify the process: after a crash the same pid (and process group id) can belong to an
    // unrelated process, so the group is killed only while the recorded start time still proves it is the original one.
    // Returns true when the group needs no further attempts, either because it is gone or because it was signalled.
    private stopVerified(executionId: string, pid: number, startTicks: number | undefined): boolean {
        if (startTicks === undefined) {
            // Without a start time the group cannot be told apart from a recycled pid, so it is never signalled. Retrying
            // forever would write a cleanup-failure line on every pass and never resolve anything, so the record is
            // ended here with one line that says it could not be verified.
            this.recordCleanupFailure(executionId, `Cannot verify process group ${pid}: its start time is unknown`);
            return true;
        }
        let current: number;
        try { current = this.procStartTicks(pid); }
        catch (error) {
            if (gone(error)) return this.killRemainingMembers(executionId, pid, startTicks);
            this.recordCleanupFailure(executionId, `Cannot verify process group ${pid}: ${(error as Error).message}`);
            return false;
        }
        if (current !== startTicks) return true;
        try { this.signalGroup(pid, 'SIGKILL'); return true; }
        catch (error) {
            if (gone(error)) return this.killRemainingMembers(executionId, pid, startTicks);
            this.recordCleanupFailure(executionId, `Cannot clean up process group ${pid}: ${(error as Error).message}`);
            return false;
        }
    }

    // The group leader is gone but members of its group may still be running: they are identified by the recorded
    // group id and a start time at or after the leader's, and the group is signalled as a whole.
    private killRemainingMembers(executionId: string, pid: number, startTicks: number): boolean {
        let members: number[];
        try { members = this.processGroupStartTimes(pid); }
        catch (error) { this.recordCleanupFailure(executionId, `Cannot inspect process group ${pid}: ${(error as Error).message}`); return false; }
        if (!members.some(ticks => ticks >= startTicks)) return true;
        try { this.signalGroup(pid, 'SIGKILL'); return true; }
        catch (error) {
            if (gone(error)) return true;
            this.recordCleanupFailure(executionId, `Cannot clean up the remaining members of group ${pid}: ${(error as Error).message}`);
            return false;
        }
    }

    private async deny(executionId: string, code: CapabilityDenialCode, cause: unknown): Promise<never> {
        try { await this.ledger.revoke(executionId, code); }
        catch (error) { throw error instanceof CapabilityDenied ? error : new CapabilityDenied('ledger-unavailable', String((error as Error).message), { cause: error }); }
        try { this.audit.append({ type: 'deny', executionId, reason: code }); }
        catch (error) { throw auditFailure(error); }
        throw cause instanceof CapabilityDenied ? cause : new CapabilityDenied(code, String((cause as Error)?.message ?? cause), { cause });
    }

    private async wrap(entry: RunningEntry, spec: ExecutionSpec, signal: AbortSignal): Promise<SandboxPlan> {
        try { return await this.sandbox(entry.profile, spec, signal); }
        catch (error) { await this.deny(entry.reservation.executionId, 'sandbox-failed', error); throw error; }
    }

    private collect(entry: RunningEntry, child: CapabilityChild): void {
        const append = (chunk: Buffer | string) => {
            if (entry.truncated) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const remaining = this.outputLimit - entry.bytes;
            if (buffer.length <= remaining) { entry.chunks.push(buffer); entry.bytes += buffer.length; return; }
            if (remaining > 0) { entry.chunks.push(buffer.subarray(0, remaining)); entry.bytes += remaining; }
            entry.truncated = true;
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);
    }

    private wait(child: CapabilityChild): Promise<{ code: number | null; signal: string | null; error?: Error }> {
        return new Promise(resolve => {
            let settled = false;
            const finish = (code: number | null, signal: string | null, error?: Error) => {
                if (settled) return;
                settled = true;
                resolve({ code, signal, ...(error ? { error } : {}) });
            };
            child.once('close', (code, signal) => finish(code ?? null, signal ?? null));
            child.once('error', error => finish(null, null, error));
        });
    }

    private arm(entry: RunningEntry): void {
        const remaining = entry.profile.expiresAt - this.clock();
        const runtime = entry.profile.maxRuntimeSeconds * 1000;
        const reason = runtime <= remaining ? 'max-runtime' : 'expired';
        const milliseconds = Math.min(runtime, remaining);
        const revoke = () => { void this.revoke(entry.reservation.executionId, reason).catch(error => this.recordCleanupFailure(entry.reservation.executionId, `Revocation failed: ${(error as Error).message}`)); };
        if (milliseconds <= 0) revoke();
        else entry.timer = this.timers.set(revoke, milliseconds);
    }

    private async finish(entry: RunningEntry, exit: { code: number | null; signal: string | null; error?: Error }): Promise<ExecutionOutcome> {
        const executionId = entry.reservation.executionId;
        this.disarm(entry);
        this.cleanup(entry);
        if (exit.error && !entry.revoked) await this.deny(executionId, 'spawn-failed', exit.error);
        if (entry.revoked) return this.outcome(entry, 'revoked', entry.revoked, exit.code, exit.signal);
        try { await this.ledger.consume(executionId, { exitCode: exit.code, signal: exit.signal }); }
        catch (error) {
            if (error instanceof CapabilityDenied && (error.code === 'invalid-transition' || error.code === 'expired')) {
                const record = await this.ledger.read(executionId);
                return this.outcome(entry, 'revoked', record?.reason ?? error.code, exit.code, exit.signal);
            }
            throw error;
        }
        return this.outcome(entry, 'consumed', undefined, exit.code, exit.signal);
    }

    private async settleRevoked(entry: RunningEntry): Promise<ExecutionOutcome> {
        this.disarm(entry);
        this.cleanup(entry);
        const reason = entry.revoked ?? 'cancelled';
        try { await this.ledger.revoke(entry.reservation.executionId, reason); }
        catch (error) { throw error instanceof CapabilityDenied ? error : new CapabilityDenied('ledger-unavailable', String((error as Error).message), { cause: error }); }
        return this.outcome(entry, 'revoked', reason, null, null);
    }

    private outcome(entry: RunningEntry, state: 'consumed' | 'revoked', reason: string | undefined, exitCode: number | null, signal: string | null): ExecutionOutcome {
        const text = completeUtf8(Buffer.concat(entry.chunks)).toString('utf8');
        return {
            executionId: entry.reservation.executionId, state, ...(reason ? { reason } : {}), exitCode, signal,
            output: text + (entry.truncated ? '\n[Output truncated]' : ''),
            ...(entry.cleanupFailure ? { cleanupFailure: entry.cleanupFailure } : {}),
        };
    }

    private disarm(entry: RunningEntry): void {
        if (entry.timer !== undefined) { this.timers.clear(entry.timer); entry.timer = undefined; }
        if (entry.grace !== undefined) { this.timers.clear(entry.grace); entry.grace = undefined; }
    }

    private terminate(entry: RunningEntry, signal: NodeJS.Signals = 'SIGTERM'): void {
        if (!entry.pid) return;
        // While the grace timer runs, another SIGTERM adds nothing: only the timer decides when SIGKILL is sent.
        if (signal === 'SIGTERM' && entry.grace !== undefined) return;
        const pid = entry.pid;
        try { this.signalGroup(pid, signal); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
            this.rememberCleanup({ pid, executionId: entry.reservation.executionId, startTicks: entry.startTicks });
            this.recordCleanupFailure(entry.reservation.executionId, `Cannot signal process group ${pid}: ${(error as Error).message}`);
            return;
        }
        if (signal === 'SIGTERM' && this.killGraceMs > 0) {
            entry.grace = this.timers.set(() => { entry.grace = undefined; this.terminate(entry, 'SIGKILL'); }, this.killGraceMs);
        } else if (signal === 'SIGTERM') {
            this.terminate(entry, 'SIGKILL');
        }
    }

    private cleanup(entry: RunningEntry): void {
        if (!entry.pid) return;
        try { this.signalGroup(entry.pid, 'SIGKILL'); this.forgetCleanup(entry.reservation.executionId); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') { this.forgetCleanup(entry.reservation.executionId); return; }
            this.rememberCleanup({ pid: entry.pid, executionId: entry.reservation.executionId, startTicks: entry.startTicks });
            this.recordCleanupFailure(entry.reservation.executionId, `Cannot clean up process group ${entry.pid}: ${(error as Error).message}`);
        }
    }

    private recordCleanupFailure(executionId: string, message: string): void {
        const entry = this.entries.get(executionId);
        if (entry) entry.cleanupFailure = message;
        try { this.audit.append({ type: 'cleanup-failure', executionId, reason: message }); } catch { /* the failure is already returned to the caller */ }
    }
}

function validateSpec(spec: ExecutionSpec): void {
    if (!spec || !Array.isArray(spec.argv) || !spec.argv.length || spec.argv.length > 64)
        throw new CapabilityDenied('invalid-capability', 'Invalid execution argv: expected 1-64 arguments');
    for (const argument of spec.argv) {
        if (typeof argument !== 'string' || !argument.length || argument.length > 4096 || argument.includes('\x00'))
            throw new CapabilityDenied('invalid-capability', 'Invalid execution argv: arguments must be non-empty strings without NUL');
    }
    if (!isAbsolute(spec.argv[0]!)) throw new CapabilityDenied('invalid-capability', 'Invalid execution argv: the executable must be an absolute path');
}
