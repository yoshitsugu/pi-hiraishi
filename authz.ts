import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityDenied, type CapabilityDenialCode } from './capability.ts';
import { CapabilityAudit } from './capability-audit.ts';
import { readCeilingRoots, writeCeilingRoots, type CapabilityPolicy } from './capability-profile.ts';
import { CapabilityRuntime } from './capability-runtime.ts';
import { canonicalPath, authzDirectories, ceilingOf, within, type Config, type ParentSession, type SandboxPathSets } from './policy.ts';

export type AuthzEntry = 'read' | 'write' | 'edit' | 'bash' | 'user_bash' | 'host' | 'subagent';

export interface AuthzOptions {
    config: Config;
    cwd: string;
    directory: string;
    auditPath: string;
    instance?: string;
    instancesDirectory?: string;
    patchesDirectory?: string;
    copyManifestsRoot?: string;
    policyVersion?: number;
    clock?: () => number;
    lockTimeoutMs?: number;
    audit?: CapabilityAudit;
    // The session's sandbox sets: `roots` is what the execution may touch (the gate's ceiling) and
    // `binds.denyRead` is what SRT denies (the gate's deny set). Both come from one sandboxPaths() call.
    paths: SandboxPathSets;
    onStatus?: (available: boolean, reason: string) => void;
}

export interface AuthorizationHandle {
    authorizationId: string;
    entry: AuthzEntry;
    taskId: string;
    digest: string;
    expiresAt: number;
    // A just-in-time call owns the task it opened and is the only one allowed to close it.
    openedTask: boolean;
}

// Nested roots are collapsed to their covering root before anything is judged: 64 configured paths that sit under one
// root are one root, not sixty-four decisions.
function collapseRoots(paths: string[]): string[] {
    const kept: string[] = [];
    for (const path of [...paths].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))) {
        if (kept.some(root => within(path, root))) continue;
        kept.push(path);
    }
    return kept.sort();
}

// The ceiling of the gate is exactly the root set of the session that runs the entry: `paths.roots` is what the
// execution may touch, so the gate neither widens nor narrows it. Delegation to a child (including
// maxReadOnly/maxReadWrite) is decided once, by runSubagent / the host bridge, and shows up here only as the child
// session's own roots.
export function buildAuthzPolicy(config: Config, paths: Pick<SandboxPathSets, 'roots'>, directory: string, auditPath: string): CapabilityPolicy {
    const roots = paths.roots;
    const copyWriteRoot = config.authz?.copyWriteRoot;
    const canonicalUnique = (entries: string[]) => collapseRoots([...new Set(entries.map(path => canonicalPath(path)))]);
    // Every path the gate writes is host state: the instance directory, the audit log, and (when they live under the
    // shared stateDir) the patch sets, blobs and copy manifests. Denying the state directory covers all of them with one
    // entry, and the individual paths stay in the list for a configuration without one.
    const stateDir = config.authz?.stateDir;
    return {
        networkMode: 'off',
        readOnly: canonicalUnique(roots.read),
        readWrite: canonicalUnique(roots.write),
        // Denials are applied to the real target in requestFor(); keeping them here as well would make the structural
        // overlap check reject a sibling that only shares a grant directory.
        denyRead: [],
        protectedPaths: canonicalUnique([...(stateDir ? [stateDir] : []), directory, auditPath]),
        ...(copyWriteRoot ? { copyWriteRoot } : {}),
    };
}

// The grant is the closest existing directory around the target, never "/": the ceiling may legitimately be "/" and is
// then checked by the caller.
export function nearestExistingAncestor(path: string): string | undefined {
    let current = canonicalPath(path);
    for (;;) {
        try { if (statSync(current).isDirectory() && current !== '/') return current; }
        catch { /* keep walking up */ }
        const next = canonicalPath(dirname(current));
        if (next === current) return undefined;
        current = next;
    }
}

function ceilingContains(path: string, roots: readonly string[]): boolean {
    return roots.some(root => root === '/' || within(path, root));
}

// A grant is the narrowest existing directory around the target, never a broad ceiling root: granting /work would
// make the bidirectional denyRead check reject /work/public as soon as /work/secret is denied.
// Denial is judged on the real target, not on the grant directory: a denyRead entry below the working directory must
// not block a sibling file just because both share a parent. The ceiling is judged on the target too.
function deniedTarget(target: string, denyTargets: readonly string[]): boolean {
    return denyTargets.some(denied => within(target, denied));
}

function narrowGrant(target: string, roots: readonly string[], label: string, denyTargets: readonly string[], denialTarget = target): string {
    if (!ceilingContains(denialTarget, roots)) throw new CapabilityDenied('policy-ceiling', `${label} is outside the session ceiling: ${denialTarget}`);
    if (deniedTarget(denialTarget, denyTargets)) throw new CapabilityDenied('policy-ceiling', `${label} is denied by the session policy: ${denialTarget}`);
    const grant = nearestExistingAncestor(target);
    if (!grant) throw new CapabilityDenied('policy-ceiling', `${label} has no existing parent directory: ${target}`);
    if (!ceilingContains(grant, roots)) throw new CapabilityDenied('policy-ceiling', `${label} parent is outside the session ceiling: ${target}`);
    return grant;
}

// A target path is not a grant: pi resolves and opens it, including names with a format or zero-width character, so the
// gate refuses only control characters. The grant side applies its own rule when the capability is normalized.
const controlCharacter = /[\p{Cc}]/u;
// pi normalises a tool path in this order (unicode spaces, "@" prefix, "~", file:), so the gate must too. Doing it in
// any other order lets a spelling reach a path the other side resolved differently.
const unicodeSpaces = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function resolveTarget(value: string, cwd: string): string {
    let target = value.replace(unicodeSpaces, ' ');
    if (target.startsWith('@')) target = target.slice(1);
    if (target === '~') target = homedir();
    else if (target.startsWith('~/')) target = join(homedir(), target.slice(2));
    if (/^file:\/\//.test(target)) {
        try { target = fileURLToPath(target); }
        catch (error) { throw new CapabilityDenied('invalid-capability', `Invalid file URL: ${value}`, { cause: error }); }
    }
    if (!target.length || controlCharacter.test(target)) throw new CapabilityDenied('invalid-capability', 'Invalid path');
    return canonicalPath(isAbsolute(target) ? target : join(cwd, target));
}

// The base cwd is the directory the entry actually runs in: a subagent entry uses its workspace, user_bash the cwd the
// shell will use. `host` and `subagent` are recorded against the session they are called from: the decision about the
// child's own cwd belongs to the bridge / runSubagent (one ceilingOf check), not to a second gate rule.
export function requestFor(entry: AuthzEntry, input: unknown, cwd: string, policy: CapabilityPolicy, denyTargets: readonly string[] = policy.denyRead): unknown {
    const base = canonicalPath(cwd);
    const runtime = { cwd: base, ttlSeconds: 3600, uses: 1000, maxRuntimeSeconds: 3600 };
    const pathOf = (): string => {
        const value = (input as { path?: unknown } | undefined)?.path;
        if (typeof value !== 'string' || !value.length) throw new CapabilityDenied('invalid-capability', `Invalid ${entry} path`);
        return resolveTarget(value, base);
    };
    switch (entry) {
        case 'read': {
            const absolute = pathOf();
            // The narrowest read grant is the file itself when it exists: the parent directory would hand out every
            // sibling, and the ceiling would then have to include directories the sandbox never allowed (for example
            // /etc next to the /etc/hosts that is allowed). A missing path falls back to its parent so the tool, not the
            // gate, reports that the file is absent.
            let file = false;
            try { file = statSync(absolute).isFile(); } catch { file = false; }
            if (file) {
                if (!ceilingContains(absolute, readCeilingRoots(policy)))
                    throw new CapabilityDenied('policy-ceiling', `Read path is outside the session ceiling: ${absolute}`);
                if (deniedTarget(absolute, denyTargets))
                    throw new CapabilityDenied('policy-ceiling', `Read path is denied by the session policy: ${absolute}`);
                return { fs: { read: [absolute] }, runtime };
            }
            return { fs: { read: [narrowGrant(dirname(absolute), readCeilingRoots(policy), 'Read path', denyTargets, absolute)] }, runtime };
        }
        case 'write':
        case 'edit': {
            const absolute = pathOf();
            return { fs: { write: [narrowGrant(absolute, writeCeilingRoots(policy), 'Write path', denyTargets)] }, runtime };
        }
        case 'bash':
        case 'user_bash': {
            const readRoot = narrowGrant(base, readCeilingRoots(policy), 'cwd', denyTargets);
            const writeRoot = narrowGrant(base, writeCeilingRoots(policy), 'cwd', denyTargets);
            return { fs: { read: [readRoot], write: [writeRoot] }, runtime };
        }
        case 'host': {
            // The host effect is not mapped to a filesystem grant; only the cwd read is recorded.
            const readRoot = narrowGrant(base, readCeilingRoots(policy), 'cwd', denyTargets);
            return { fs: { read: [readRoot] }, runtime };
        }
        case 'subagent': {
            return { fs: { read: [narrowGrant(base, readCeilingRoots(policy), 'cwd', denyTargets)] }, runtime };
        }
        default: throw new CapabilityDenied('invalid-capability', 'Unknown authz entry');
    }
}

export function auditReason(entry: AuthzEntry | undefined, code: CapabilityDenialCode | 'ok' | 'revoked'): string {
    return `entry:${entry ?? 'authz'}; code:${code}`;
}

// The audit line is the proof that an operation happened, so a line that cannot be written is a failure of that
// operation, never a note. One wording and one code for that case, because a delegation, a refusal and a settlement must
// not disagree about what an unwritable log means.
const auditDependency = (what: string, error: unknown) =>
    new CapabilityDenied('audit-unavailable', `${what}: ${(error as Error).message}`, { cause: error });

export class CapabilityAuthz {
    readonly directory: string;
    readonly auditPath: string;
    readonly policy: CapabilityPolicy;
    readonly runtime: CapabilityRuntime;
    private readonly audit: CapabilityAudit;
    private readonly config: Config;
    private readonly cwd: string;
    private readonly paths: SandboxPathSets;
    private readonly maxAuthorizationsPerTask: number;
    private readonly ownsAudit: boolean;
    private readonly onStatus: (available: boolean, reason: string) => void;
    private readonly entryPolicies = new WeakMap<object, CapabilityPolicy>();
    private readonly pendingEntries = new Set<Promise<unknown>>();
    // The tasks a just-in-time entry opened and has not closed yet. shutdown closes what the caller did not, so a stop
    // during an entry cannot leave an open task in a ledger that is about to be closed.
    private readonly openTasks = new Set<string>();
    private taskId: string | undefined;
    private beginPromise: Promise<string> | undefined;
    private startPromise: Promise<void> | undefined;
    private ending: { taskId: string; promise: Promise<void> } | undefined;
    private recovered = false;
    private available = false;
    private unavailableReason = 'authz has not started';
    private unavailableCode: CapabilityDenialCode = 'journal-unavailable';
    private closed = false;

    constructor(options: AuthzOptions) {
        this.config = options.config;
        this.cwd = canonicalPath(options.cwd);
        this.directory = options.directory;
        this.auditPath = options.auditPath;
        this.paths = options.paths;
        this.maxAuthorizationsPerTask = options.config.authz?.limits.maxAuthorizationsPerTask ?? 1000;
        this.ownsAudit = !options.audit;
        this.onStatus = options.onStatus ?? (() => undefined);
        this.audit = options.audit ?? new CapabilityAudit(this.auditPath, { clock: options.clock });
        try {
            this.policy = buildAuthzPolicy(this.config, options.paths, this.directory, this.auditPath);
            this.entryPolicies.set(options.paths, this.policy);
            this.runtime = new CapabilityRuntime({
                directory: this.directory,
                ...(options.instance ? { instance: options.instance } : {}),
                ...(options.instancesDirectory ? { instancesDirectory: options.instancesDirectory } : {}),
                ...(options.patchesDirectory ? { patchesDirectory: options.patchesDirectory } : {}),
                ...(options.copyManifestsRoot ? { copyManifestsRoot: options.copyManifestsRoot } : {}),
                auditPath: this.auditPath,
                clock: options.clock,
                lockTimeoutMs: options.lockTimeoutMs,
                policyVersion: options.policyVersion ?? 1,
                policy: this.policy,
                systemReads: [process.execPath],
                audit: this.audit,
            });
        } catch (error) {
            if (this.ownsAudit) { try { this.audit.close(); } catch { /* already closed */ } }
            throw error;
        }
    }

    get isAvailable(): boolean { return this.available && !this.closed; }
    get reason(): string { return this.unavailableReason; }

    // The code says why the gate is unavailable (the ledger, the audit, ...), so a refusal recorded because of it names
    // that cause instead of a generic one.
    private setStatus(available: boolean, reason: string, cause?: unknown): void {
        this.available = available;
        this.unavailableReason = available ? '' : reason;
        this.unavailableCode = cause instanceof CapabilityDenied ? cause.code : 'journal-unavailable';
        try { this.onStatus(available, this.unavailableReason); } catch { /* a display failure cannot change the gate */ }
    }

    // Recovery happens once per instance, because it terminates records from a previous one. A gate that became
    // unavailable later is retried without it: recovering again would end the records this instance created since, so a
    // transient failure is retried by proving the ledger and the audit are usable, not by recovering a second time.
    // Concurrent callers share one attempt: a second caller arriving while the first is still recovering must neither
    // start a second recovery nor be refused because one is running.
    start(): Promise<void> {
        if (!this.startPromise) {
            this.startPromise = this.startOnce();
            const clear = () => { this.startPromise = undefined; };
            this.startPromise.then(clear, clear);
        }
        return this.startPromise;
    }

    private async startOnce(): Promise<void> {
        try {
            if (!this.recovered) { await this.runtime.recover(); this.recovered = true; }
            else await this.runtime.confirmAvailable();
            this.setStatus(true, '');
        } catch (error) {
            this.setStatus(false, error instanceof Error ? error.message : String(error), error);
            throw error;
        }
    }

    // A gate that failed once is retried on the entry itself, not only at the next turn: a session that only uses
    // user_bash or a tool executed by another extension never reaches beginTurn, and a lock that was removed after the
    // failure must be enough to make the gate usable again.
    private async retryAvailability(entry?: AuthzEntry): Promise<void> {
        if (this.available && !this.closed) return;
        if (this.closed) throw new CapabilityDenied('invalid-transition', 'Hiraishi authz is closed');
        try { await this.start(); }
        catch (error) {
            const code = error instanceof CapabilityDenied ? error.code : 'journal-unavailable';
            this.refuse(entry, code, (error as Error).message);
            throw new CapabilityDenied(code, `Hiraishi authz is unavailable: ${(error as Error).message}`, { cause: error });
        }
    }

    private assertAvailable(entry?: AuthzEntry): void {
        if (this.available && !this.closed) return;
        this.refuse(entry, this.unavailableCode, this.unavailableReason || 'authz is unavailable');
        throw new CapabilityDenied(this.unavailableCode, `Hiraishi authz is unavailable: ${this.unavailableReason}`);
    }

    private refuse(entry: AuthzEntry | undefined, code: CapabilityDenialCode, reason: string): void {
        try { this.audit.append({ type: 'gate-refused', reason: `${auditReason(entry, code)}; ${reason}` }); }
        catch (error) {
            // The refusal stands -- nothing was allowed -- but a gate that cannot show what it decided is no longer
            // available: the failed append stops the gate instead of being dropped.
            this.setStatus(false, `the refusal could not be recorded: ${(error as Error).message}`, error);
        }
    }

    // A refusal decided outside the gate (a tool that is not adapted, a call while the gate is unavailable) is written
    // through the gate's own log handle, so one log never has two writers in this process. The code of an unavailable
    // gate is the cause it recorded. Returns the failure to append, or undefined when the line was written.
    recordRefusal(tool: string, reason: string, code: CapabilityDenialCode = this.unavailableCode): string | undefined {
        try {
            this.audit.append({ type: 'gate-refused', reason: `${auditReason(undefined, code)}; tool:${tool}; ${reason}`.slice(0, 512) });
            return undefined;
        } catch (error) {
            this.setStatus(false, `the refusal could not be recorded: ${(error as Error).message}`, error);
            return (error as Error).message;
        }
    }

    // The ceiling of the session that will actually run this entry. A subagent's tool call arrives here with the child
    // session's sets, so the gate judges it by the sandbox it will run in rather than by the outer session.
    private policyFor(paths: SandboxPathSets): CapabilityPolicy {
        const known = this.entryPolicies.get(paths);
        if (known) return known;
        const policy = buildAuthzPolicy(this.config, paths, this.directory, this.auditPath);
        this.entryPolicies.set(paths, policy);
        return policy;
    }

    // Concurrent callers share one startTask: two entries in the same tick must not open two tasks.
    async beginTurn(): Promise<string> {
        await this.retryAvailability();
        this.assertAvailable();
        // A turn never starts on top of a task that is still closing: the old task's record must be terminal first.
        if (this.ending) await this.ending.promise.catch(() => undefined);
        if (this.taskId) return this.taskId;
        if (!this.beginPromise) {
            const start = async () => {
                let task;
                try { task = await this.runtime.startTask({ uses: this.maxAuthorizationsPerTask, runtimeSeconds: 86400 }); }
                catch (error) {
                    // A turn that could not open its task leaves the gate in an unknown state: every later entry would
                    // open its own just-in-time task and the per-task limit would stop applying.
                    this.setStatus(false, `turn start failed: ${(error as Error).message}`, error);
                    throw error;
                }
                // The session may have stopped while the task was being opened; an unowned open task is never reused.
                if (this.closed) {
                    await this.runtime.endTask(task.id).catch(() => undefined);
                    throw new CapabilityDenied('invalid-transition', 'Hiraishi authz closed while the turn was starting');
                }
                this.taskId = task.id;
                return task.id;
            };
            this.beginPromise = start();
            // Clear the slot on both outcomes without creating a derived rejection that nobody observes.
            this.beginPromise.then(() => { this.beginPromise = undefined; }, () => { this.beginPromise = undefined; });
        }
        return this.beginPromise;
    }

    // The task id is kept until the ledger close actually finishes, and concurrent endTurn calls share one promise. A
    // task that is still being opened is waited for first, so a stop during beginTurn cannot leave it open.
    async endTurn(): Promise<void> {
        if (this.beginPromise) await this.beginPromise.catch(() => undefined);
        const taskId = this.taskId;
        if (!taskId) return;
        if (this.ending?.taskId !== taskId) {
            const promise = this.runtime.endTask(taskId).then(
                () => { if (this.taskId === taskId) this.taskId = undefined; if (this.ending?.taskId === taskId) this.ending = undefined; },
                (error: unknown) => {
                    // Keeping the task id would reuse an open record on the next turn; keeping the gate available
                    // would let work continue against a ledger whose state is unknown. Fail closed instead.
                    if (this.taskId === taskId) this.taskId = undefined;
                    if (this.ending?.taskId === taskId) this.ending = undefined;
                    this.setStatus(false, `task close failed: ${(error as Error).message}`, error);
                    throw error;
                },
            );
            this.ending = { taskId, promise };
        }
        await this.ending.promise;
    }

    // Inside a turn every entry shares the turn's task. Outside a turn (user_bash, or a tool executed by another
    // extension) a short-lived task is opened and closed by this call, so the entry is never refused just for having
    // no turn. A task that is closing is waited for, and the entry then runs in a just-in-time task: an authorization is
    // never added to a task that is on its way out.
    async enter(entry: AuthzEntry, input: unknown, options: { cwd?: string; paths?: SandboxPathSets } = {}): Promise<AuthorizationHandle> {
        // Registered before the first await: shutdown waits for every authorization this gate handed out, so the task a
        // just-in-time entry opened is closed by the same call that opened it even when the session stops meanwhile.
        const pending = this.enterOnce(entry, input, options);
        this.pendingEntries.add(pending);
        try { return await pending; }
        finally { this.pendingEntries.delete(pending); }
    }

    private async enterOnce(entry: AuthzEntry, input: unknown, options: { cwd?: string; paths?: SandboxPathSets }): Promise<AuthorizationHandle> {
        await this.retryAvailability(entry);
        this.assertAvailable(entry);
        if (this.ending) await this.ending.promise.catch(() => undefined);
        // The wait above can run for a whole task close, during which the gate may have become unavailable.
        this.assertAvailable(entry);
        let taskId = this.taskId;
        let jit = false;
        if (!taskId) {
            jit = true;
            try { taskId = (await this.runtime.startTask({ uses: this.maxAuthorizationsPerTask, runtimeSeconds: 3600 })).id; }
            catch (error) {
                // Same rule as beginTurn: a task that could not be opened leaves the gate unable to enforce its own
                // limits, and the failure itself belongs in the audit whatever the cause.
                this.refuse(entry, error instanceof CapabilityDenied ? error.code : 'journal-unavailable', (error as Error).message);
                this.setStatus(false, `task start failed: ${(error as Error).message}`, error);
                throw error;
            }
            if (this.closed) {
                await this.runtime.endTask(taskId).catch(() => undefined);
                throw new CapabilityDenied('invalid-transition', 'Hiraishi authz closed while the entry was starting');
            }
            this.openTasks.add(taskId);
        }
        try {
            const paths = options.paths ?? this.paths;
            const ceiling = this.policyFor(paths);
            const denyTargets = paths.binds.denyRead;
            const request = requestFor(entry, input, options.cwd ?? this.cwd, ceiling, denyTargets);
            // The ledger writes the authorize/settle lines itself, so one entry produces exactly one pair; the entry
            // name travels as the reason so a refusal and a success are distinguishable.
            // The count and the insert happen inside one ledger transaction, so parallel entries cannot overshoot.
            const authorization = await this.runtime.authorize(taskId, request, auditReason(entry, 'ok'), this.maxAuthorizationsPerTask, ceiling);
            return {
                authorizationId: authorization.authorizationId, entry, taskId, digest: authorization.digest,
                expiresAt: authorization.expiresAt, openedTask: jit,
            };
        } catch (error) {
            const code = error instanceof CapabilityDenied ? error.code : 'invalid-capability';
            this.refuse(entry, code, (error as Error).message);
            if (jit) await this.runtime.endTask(taskId).catch(() => undefined);
            throw error;
        }
    }

    // settle goes straight to the ledger: it bypasses the ending guard and is a no-op once the record is terminal,
    // so racing with endTask cannot throw. The state that was actually recorded is returned so a lost race is visible.
    async settle(handle: AuthorizationHandle, ok: boolean): Promise<'consumed' | 'revoked' | 'reserved' | undefined> {
        try {
            const settled = await this.runtime.settleAuthorization(handle.authorizationId, ok ? 'consumed' : 'revoked',
                auditReason(handle.entry, ok ? 'ok' : 'revoked'));
            return settled.state;
        } catch (error) {
            if (error instanceof CapabilityDenied && error.code === 'invalid-transition') return undefined;
            throw error;
        }
    }

    // The one exit for an entry's authorization: settle it, close the task this call opened, and report what failed.
    // Every entry point (the tool guard, the host gate, the subagent gate) uses this, so a late failure is a warning
    // everywhere instead of a thrown error that would turn a completed side effect into a reported failure.
    async finish(handle: AuthorizationHandle, ok: boolean): Promise<{ settled: boolean; closed: boolean; state?: 'consumed' | 'revoked' | 'reserved'; warning?: string }> {
        const problems: string[] = [];
        let settled = false;
        let state: 'consumed' | 'revoked' | 'reserved' | undefined;
        let closed = false;
        try {
            state = await this.settle(handle, ok);
            settled = true;
            // The record may already have been ended by the task close: saying nothing would report a success that the
            // audit contradicts (a user_bash that outlived its turn is recorded as revoked).
            const expected = ok ? 'consumed' : 'revoked';
            if (state !== undefined && state !== expected)
                problems.push(`settled as ${state} although the entry ${ok ? 'succeeded' : 'failed'}`);
        } catch (error) { problems.push(`settle failed: ${(error as Error).message}`); }
        if (handle.openedTask) {
            try { await this.runtime.endTask(handle.taskId); closed = true; this.openTasks.delete(handle.taskId); }
            catch (error) { problems.push(`task close failed: ${(error as Error).message}`); }
        }
        return { settled, closed, ...(state ? { state } : {}), ...(problems.length ? { warning: `Hiraishi ${handle.entry}: ${problems.join('; ')}` } : {}) };
    }

    // The close waits for the entries this gate already authorized and for a task that is still opening, so no task
    // this process opened is left behind in a ledger that is about to be closed.
    async shutdown(): Promise<void> {
        try {
            await Promise.allSettled([...this.pendingEntries]);
            await this.endTurn();
            // An entry that was still running when the session stopped never reached its own finish(); its task is closed
            // here, before the ledger is closed under it.
            for (const taskId of [...this.openTasks]) {
                try { await this.runtime.endTask(taskId); this.openTasks.delete(taskId); }
                catch { /* the next start reclaims the instance this ledger belongs to */ }
            }
        } finally { this.close(); }
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.available = false;
        this.runtime.close();
        if (this.ownsAudit) this.audit.close();
    }

    // A child started from this session has no gate of its own: the parent records one delegation line naming the
    // child. Written before the child starts: if this line cannot be written, the caller must not spawn the child.
    async recordDelegation(entry: 'host' | 'subagent', child: string, handle?: AuthorizationHandle): Promise<void> {
        try {
            this.audit.append({
                type: 'delegation',
                ...(handle ? { authorizationId: handle.authorizationId, taskId: handle.taskId } : { taskId: this.taskId }),
                reason: `${auditReason(entry, 'ok')}; child:${child}`.slice(0, 512),
            });
        } catch (error) {
            // The child is about to start without a gate of its own, so this line is the only record of it: the caller
            // aborts the spawn when this throws, and the gate stops because it can no longer record what it allowed.
            this.setStatus(false, `the delegation could not be recorded: ${(error as Error).message}`, error);
            throw auditDependency('A delegation must be recorded before the child starts', error);
        }
    }
}

// Where a refusal may be recorded: only in a log the gate already owns. A refusal must not create the state directory
// (that would turn a missing directory into a configured one on the next start) and must not write into a directory the
// session is supposed to be denied.
export function refusalAuditPathFor(config: Config): string | undefined {
    if (!config.authz?.enabled || !config.authz.stateDir) return undefined;
    const { auditPath } = authzDirectories(config);
    return existsSync(dirname(auditPath)) ? auditPath : undefined;
}

// A child that runs without its own gate leaves one line saying so, appended to its parent's log. The line carries the
// authorization the parent started it under (the parent's delegation line carries the same id), this process and the
// workspace it serves. A child whose parent starts it more than once (a new session tree, for example) writes one line
// per start, which is the fact being recorded. The line is the only record that this process ran ungated, so a path
// that cannot be written throws: the caller ends the session instead of running ungated and untraced.
export function recordDelegatedChild(gate: NonNullable<ParentSession['gate']>, cwd: string, instance: string): void {
    try {
        const audit = new CapabilityAudit(gate.auditPath);
        try {
            audit.append({
                type: 'delegation', pid: process.pid, authorizationId: gate.authorizationId,
                reason: `${auditReason(undefined, 'ok')}; child:delegated; instance:${instance}; cwd:${cwd}`.slice(0, 512),
            });
        }
        finally { audit.close(); }
    } catch (error) { throw auditDependency('A delegated child must record its delegation line', error); }
}

// Where one instance keeps its ledger, audit log, patch state and copy manifests is decided once in policy.ts
// (authzDirectories); this module re-exports it so callers that already depend on the gate do not have to know the
// spelling.
export { authzDirectories } from './policy.ts';

// State is created only when the configuration opts in; every other path stays exactly as before. The directory and
// audit spelling come from policy.ts (authzDirectories), so the gate, the session and the SRT deny set cannot name
// different files.
export function createAuthz(config: Config, cwd: string,
    options: { policyVersion?: number; clock?: () => number; lockTimeoutMs?: number; paths: SandboxPathSets; instance?: string;
        onStatus?: (available: boolean, reason: string) => void }): CapabilityAuthz | undefined {
    const authz = config.authz;
    if (!authz?.enabled) return undefined;
    const { stateDir, instance, instances, directory, auditPath, patches, copies } = authzDirectories(config, options.instance);
    const stats = (() => {
        try { return statSync(stateDir); }
        catch { return undefined; }
    })();
    if (!stats || !stats.isDirectory()) throw new Error(`Invalid authz.stateDir: not an existing directory: ${stateDir}`);
    if ((Number(stats.mode) & 0o777) !== 0o700) throw new Error(`Invalid authz.stateDir: must have mode 0700: ${stateDir}`);
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid())
        throw new Error(`Invalid authz.stateDir: must be owned by the current user: ${stateDir}`);
    // The ledger and audit log must not live inside a directory the session can read or write: neither the gate's
    // deny set nor the SRT configuration is guaranteed to exclude them there.
    const ceiling = ceilingOf(config, canonicalPath(cwd));
    for (const root of [...ceiling.readOnly, ...ceiling.readWrite]) {
        const canonical = canonicalPath(root);
        if (within(stateDir, canonical) || within(canonical, stateDir) || within(auditPath, canonical) || within(canonical, auditPath))
            throw new Error(`Invalid authz.stateDir: must not overlap the session ceiling: ${stateDir}`);
    }
    return new CapabilityAuthz({
        config, cwd, directory, auditPath, instance, instancesDirectory: instances, patchesDirectory: patches, copyManifestsRoot: copies,
        policyVersion: options.policyVersion, clock: options.clock, lockTimeoutMs: options.lockTimeoutMs,
        paths: options.paths, ...(options.onStatus ? { onStatus: options.onStatus } : {}),
    });
}
