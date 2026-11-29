import { join } from 'node:path';
import { readdirSync, renameSync, rmSync } from 'node:fs';
import { instanceIdPattern, instanceOwner, liveness, newInstanceId, type ProcessIdentity } from './capability-proc.ts';
import { auditFailure, CapabilityAudit } from './capability-audit.ts';
import { CapabilityDenied, normalizeCapability } from './capability.ts';
import { assertCapabilityWithinPolicy, normalizeCapabilityPolicy, verifyCapabilityPaths, type CapabilityPolicy } from './capability-profile.ts';
import { within } from './policy.ts';
import { CapabilityExecutor } from './capability-executor.ts';
import { CapabilityLedger, type ExecutionReservation, type RecoveryReport, type TaskRecord } from './capability-ledger.ts';
import { CapabilityPatchManager, type ApplyReport, type PatchSet } from './capability-patch.ts';
import { CapabilityWorkspace, type CopyManifest, type CopyRequest } from './capability-workspace.ts';
import type { CapabilityExecutorOptions, ExecutionSpec } from './capability-executor.ts';

export interface CapabilityRuntimeOptions {
    directory: string;
    // The directory that holds every instance directory of this configuration, `directory` among them. When present,
    // this runtime reclaims the instances whose owner is proved gone. A runtime without it owns exactly one directory and
    // adopts nothing.
    instancesDirectory?: string;
    // The instance id names this process's state. It carries the process identity (see capability-proc.ts), so the name
    // alone tells a later process whose state it is.
    instance?: string;
    // Where patch sets/journals/blobs live (shared by every instance), and the root under which each instance keeps its
    // copy manifests. They default to directories beside `directory`.
    patchesDirectory?: string;
    copyManifestsRoot?: string;
    auditPath?: string;
    clock?: () => number;
    lockTimeoutMs?: number;
    policyVersion?: number;
    audit?: CapabilityAudit;
    systemReads: string[];
    policy: CapabilityPolicy;
    sandbox?: CapabilityExecutorOptions['sandbox'];
    spawn?: CapabilityExecutorOptions['spawn'];
    signalGroup?: CapabilityExecutorOptions['signalGroup'];
    timers?: CapabilityExecutorOptions['timers'];
    killGraceMs?: number;
    procStartTicks?: CapabilityExecutorOptions['procStartTicks'];
    outputLimit?: number;
}

// The runtime owns the two orderings that callers must not reimplement: a task ends by refusing new work before it
// stops running work, and a policy change revokes every record before its processes are signalled.
export class CapabilityRuntime {
    readonly directory: string;
    readonly auditPath: string;
    private readonly instancesDirectory: string | undefined;
    private readonly instance: string;
    private readonly patchesDirectory: string;
    private readonly copyManifests: string;
    private readonly copyManifestsRoot: string;
    private readonly lockTimeoutMs: number;
    private readonly policyVersion: number;
    private readonly clock: () => number;
    private readonly ledger: CapabilityLedger;
    private readonly executor: CapabilityExecutor;
    private readonly workspace: CapabilityWorkspace;
    private readonly patches: CapabilityPatchManager;
    private readonly audit: CapabilityAudit;
    private readonly ownsAudit: boolean;
    private readonly policy: CapabilityPolicy;
    private phase: 'starting' | 'recovering' | 'ready' = 'starting';
    // Reference counts: two concurrent endTask calls for one task must not let the first one clear the guard.
    private readonly ending = new Map<string, number>();
    private changing = 0;
    // A task whose close failed stays refused: reusing an open record would silently carry its budget into later work.
    private readonly refusedTasks = new Set<string>();
    private cleanupTimer: ReturnType<typeof setInterval> | undefined;

    constructor(options: CapabilityRuntimeOptions) {
        if (typeof options.directory !== 'string' || !options.directory) throw new Error('Capability runtime requires a ledger directory');
        if (!options.policy) throw new Error('Capability runtime requires the effective session policy');
        const policy = normalizeCapabilityPolicy(options.policy);
        this.directory = options.directory;
        this.instancesDirectory = options.instancesDirectory;
        this.instance = options.instance ?? newInstanceId();
        if (!instanceIdPattern.test(this.instance)) throw new Error(`Invalid capability instance id: ${this.instance}`);
        if (this.instancesDirectory !== undefined && options.directory !== join(this.instancesDirectory, this.instance))
            throw new Error('Capability runtime directory must be its instance directory inside instancesDirectory');
        // A single-directory runtime keeps everything beside its ledger, which is where its callers look for it. An
        // adoptable instance has to name these outside its directory (checked below), because adoption removes it whole.
        this.auditPath = options.auditPath ?? join(options.directory, 'audit.jsonl');
        this.patchesDirectory = options.patchesDirectory ?? join(options.directory, 'patches');
        this.copyManifestsRoot = options.copyManifestsRoot ?? join(options.directory, 'copies');
        this.copyManifests = join(this.copyManifestsRoot, this.instance);
        this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
        this.policyVersion = options.policyVersion ?? 1;
        this.clock = options.clock ?? Date.now;
        this.ownsAudit = !options.audit;
        this.audit = options.audit ?? new CapabilityAudit(this.auditPath, { clock: options.clock });
        let ledger: CapabilityLedger | undefined;
        let workspace: CapabilityWorkspace | undefined;
        let patches: CapabilityPatchManager | undefined;
        let executor: CapabilityExecutor | undefined;
        try {
            ledger = new CapabilityLedger({
                directory: options.directory,
                audit: this.audit,
                clock: options.clock,
                lockTimeoutMs: options.lockTimeoutMs,
                policyVersion: options.policyVersion ?? 1,
            });
            this.ledger = ledger;
            this.policy = policy;
            workspace = new CapabilityWorkspace({
                directory: this.copyManifests, manifestsRoot: this.copyManifestsRoot,
                instance: this.instance,
                policy: this.policy, audit: this.audit, clock: options.clock,
                policyVersion: options.policyVersion ?? 1,
                // The patch manager is constructed below; the provider is only called by release and garbage collection,
                // which cannot run before the runtime is ready. A missing wiring is an error instead of "no references".
                references: () => {
                    if (!patches) throw new Error('Capability copy references are not wired');
                    return patches.referencedCopyIds();
                },
            });
            this.workspace = workspace;
            // The patch manager is the only reader of patch metadata, so both release and garbage collection ask it
            // which copies an unapplied set still needs.
            patches = new CapabilityPatchManager({
                directory: this.patchesDirectory, policy: this.policy, audit: this.audit, workspace, instance: this.instance,
                clock: options.clock, lockTimeoutMs: options.lockTimeoutMs,
            });
            this.patches = patches;
            // The audit log is host state too: the file that is actually written (not the configured spelling) must be
            // covered by protectedPaths, or a granted directory could rewrite it.
            for (const required of [ledger.directory, this.audit.path, this.patchesDirectory, this.copyManifestsRoot]) {
                if (!this.policy.protectedPaths.some(protectedPath => within(required, protectedPath)))
                    throw new Error(`Capability policy protectedPaths must cover ${required}`);
            }
            // An adoptable instance directory is removed whole once its owner is gone, so nothing that outlives the
            // process may be kept inside it.
            if (this.instancesDirectory !== undefined) {
                for (const outliving of [this.audit.path, this.patchesDirectory, this.copyManifestsRoot]) {
                    if (within(outliving, ledger.directory)) throw new Error(`State that outlives the instance must not be inside its directory: ${outliving}`);
                }
            }
            executor = new CapabilityExecutor({
                ledger,
                audit: this.audit,
                systemReads: options.systemReads,
                policy: this.policy,
                clock: options.clock,
                sandbox: options.sandbox,
                spawn: options.spawn,
                signalGroup: options.signalGroup,
                timers: options.timers,
                killGraceMs: options.killGraceMs,
                procStartTicks: options.procStartTicks,
                outputLimit: options.outputLimit,
                lockedRoots: () => patches!.lockedRoots(),
                copyScope: (taskId: string) => ({ taskId, roots: () => workspace!.copyRootsForTask(taskId) }),
            });
            this.executor = executor;
        } catch (error) {
            // Every resource acquired above is released here, including the ones whose constructor failed after the
            // audit was opened; otherwise a refused start leaks a descriptor for every attempt.
            if (this.ownsAudit) { try { this.audit.close(); } catch { /* already closed */ } }
            try { patches?.close(); } catch { /* not constructed */ }
            try { workspace?.close(); } catch { /* not constructed */ }
            try { ledger?.close(); } catch { /* not constructed */ }
            throw error;
        }
    }

    // Recovery ends records from a previous process, so it is only meaningful against a ledger this runtime has not
    // touched yet: running it later would terminate executions that are still alive, and running it twice would do the
    // same to records created since the first pass. Instances left behind by processes that are gone are reclaimed here
    // too, and every process group either ledger still owes a cleanup is retried once all of them are known.
    async recover(): Promise<RecoveryReport> {
        if (this.executor.running().length)
            throw new CapabilityDenied('invalid-transition', 'Capability recovery is refused while executions are running');
        if (this.phase !== 'starting')
            throw new CapabilityDenied('ledger-recovered', 'Capability ledger recovery runs only once per process');
        this.phase = 'recovering';
        try {
            // Each step below is retryable: the ledger returns its recovery report again instead of refusing, so a
            // failure in patch reconciliation leaves a runtime that can be recovered by calling recover() once more.
            const report = await this.ledger.recover();
            await this.reclaimAbandonedInstances();
            this.executor.restoreCleanup(await this.ledger.listCleanup());
            await this.executor.retryCleanup();
            this.startCleanupRetry();
            // Patch sets are shared by every instance, but a set's life is its owner's: this process ends only the sets
            // it owns (left by an earlier gate of this process, whose tasks the ledger has just closed) and those of
            // owners proved gone. A live instance's sets are never touched.
            await this.patches.abortAbandoned();
            await this.patches.recover();
            await this.patches.collectGarbage();
            await this.workspace.collectGarbage();
            this.phase = 'ready';
            return report;
        } catch (error) {
            this.phase = 'starting';
            throw error;
        }
    }

    // The proof that the gate may be used again after a transient failure. Recovery itself still runs once per process;
    // this only confirms the ledger is reachable and retries the task closes that failed, so a lock timeout no longer
    // needs a new session.
    async confirmAvailable(): Promise<void> {
        this.assertReady('retrying availability');
        // Availability is proved by the two things every entry needs: the ledger lock can be taken without changing
        // anything, and the audit handle still accepts a write. Reading the file alone would report a usable gate while a
        // stale lock or an audit whose last write is still unrepaired makes the first entry fail.
        await this.ledger.probe();
        this.audit.available();
        for (const taskId of [...this.refusedTasks]) {
            try { await this.ledger.closeTask(taskId, 'task-end'); this.refusedTasks.delete(taskId); }
            catch { /* it stays refused and is retried at the next turn */ }
        }
        await this.executor.retryCleanup();
    }

    // A ledger lives as long as the process that owns it; the audit log lives longer. An instance directory is reclaimed
    // here, at startup, once its holder is proved gone. The holder is read from the directory's name: an instance is held
    // by the process its id names, and `.adopted-<adopter>-<instance>` by the adopter that renamed it. The rename to a
    // name that only this process produces is the exclusive claim, so two starting processes cannot both take one
    // directory. The audit must be writable first: taking another process's records over is never urgent, and doing it
    // without a trace would end them silently.
    private async reclaimAbandonedInstances(): Promise<void> {
        const root = this.instancesDirectory;
        if (!root) return;
        try { this.audit.available(); } catch { return; }
        let names: string[];
        try { names = readdirSync(root); } catch { return; }
        for (const name of names) {
            const holder = instanceHolder(name);
            if (!holder || holder.instance === this.instance) continue;
            if (liveness(holder.owner) !== 'dead') continue;
            await this.adopt(root, name, holder);
        }
    }

    private async adopt(root: string, name: string, holder: { instance: string; adopter?: string }): Promise<void> {
        const original = holder.instance;
        const record = (outcome: Parameters<CapabilityRuntime['recordAdoption']>[1]) => this.recordAdoption(holder, outcome);
        const claimed = join(root, `${adoptedPrefix}${this.instance}-${original}`);
        try { renameSync(join(root, name), claimed); }
        catch (error) {
            // Losing the race leaves no directory to rename; any other failure leaves it where it was, unclaimed.
            record((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'claimed-elsewhere' : 'kept');
            return;
        }
        let ledger: CapabilityLedger | undefined;
        let outcome: 'adopted' | 'kept' | 'quarantined' = 'adopted';
        try {
            // Only a document proved corrupt is moved aside for a human, where no later start looks at it: it stays broken
            // however often it is read. Every other failure (no free descriptor, a full disk, a write that did not land)
            // may pass, so the directory goes back under its name and the next start tries again.
            try {
                ledger = new CapabilityLedger({
                    directory: claimed, audit: this.audit, clock: this.clock,
                    lockTimeoutMs: this.lockTimeoutMs, policyVersion: this.policyVersion, takeOver: true,
                });
                await ledger.probe();
            } catch (error) { outcome = error instanceof CapabilityDenied && error.code === 'ledger-corrupt' ? 'quarantined' : 'kept'; }
            if (outcome === 'adopted') {
                try { await ledger!.recover(); } catch { outcome = 'kept'; }
            }
            // Cleanup obligations outlive the ledger that recorded them: each one is written into this ledger first, so a
            // process group that still cannot be signalled is not forgotten with the directory.
            if (outcome === 'adopted') {
                try { for (const record of await ledger!.listCleanup()) await this.ledger.recordCleanup(record); }
                catch { outcome = 'kept'; }
            }
        } finally { try { ledger?.close(); } catch { /* already closed */ } }
        if (outcome !== 'adopted') {
            const destination = outcome === 'quarantined' ? join(root, `${quarantinePrefix}${original}`) : join(root, original);
            // A directory that cannot be moved stays under the claimed name and is reclaimed again once this process is gone.
            try { renameSync(claimed, destination); } catch { outcome = 'kept'; }
            // A directory set aside without its line would be a silent move: it goes back under its name instead.
            if (!record(outcome) && outcome === 'quarantined') { try { renameSync(destination, join(root, original)); } catch { /* stays aside */ } }
            return;
        }
        // The line that says the records were taken over is written before anything is removed; without it the directory
        // goes back and stays.
        if (!record('adopted')) {
            try { renameSync(claimed, join(root, original)); } catch { /* stays claimed */ }
            return;
        }
        try { rmSync(claimed, { recursive: true, force: true }); }
        catch (error) {
            try { this.audit.append({ type: 'cleanup-failure', reason: `adopted:${original}; the directory could not be removed: ${(error as Error).message}` }); }
            catch { /* the next start reclaims it again */ }
        }
    }

    // The line names the instance whose records were taken over and, for a directory a previous adopter left half done,
    // that adopter.
    private recordAdoption(holder: { instance: string; adopter?: string }, outcome: 'adopted' | 'kept' | 'quarantined' | 'claimed-elsewhere'): boolean {
        const owner = instanceOwner(holder.instance);
        try {
            this.audit.append({
                type: 'recover',
                reason: `adopted:${holder.instance}; pid:${owner?.pid ?? 'unknown'}; start:${owner?.startTicks ?? 'unknown'}; state:${outcome}${holder.adopter ? `; via:${holder.adopter}` : ''}`,
            });
            return true;
        } catch { return false; }
    }

    // Pending process groups are retried while the runtime lives, not only once at startup. The timer is unref'd so it
    // never keeps the host process alive.
    private startCleanupRetry(): void {
        if (this.cleanupTimer !== undefined) return;
        this.cleanupTimer = setInterval(() => {
            void this.executor.retryCleanup().catch(() => { /* the next tick retries again */ });
        }, 30_000);
        this.cleanupTimer.unref?.();
    }

    private assertReady(action: string): void {
        if (this.phase === 'ready') return;
        throw new CapabilityDenied('invalid-transition', `Capability runtime is not ready for ${action}: recover() must complete once at startup`);
    }

    // The guards are set synchronously at the entry point of endTask/changePolicy, so a prepare or apply that starts
    // in the same tick is refused instead of slipping between the abort and the drain.
    private assertOpen(action: string, taskId?: string): void {
        if (this.changing > 0) throw new CapabilityDenied('invalid-transition', `Capability policy change is in progress; ${action} is refused`);
        if (taskId !== undefined && (this.ending.get(taskId) ?? 0) > 0)
            throw new CapabilityDenied('task-closed', `Task is ending; ${action} is refused: ${taskId}`);
        if (taskId !== undefined && this.refusedTasks.has(taskId))
            throw new CapabilityDenied('task-closed', `Task close failed; ${action} is refused: ${taskId}`);
    }

    async createCopy(request: CopyRequest): Promise<CopyManifest> {
        this.assertReady('creating a copy');
        this.assertOpen('creating a copy', request?.taskId);
        await this.assertTaskOpen(request.taskId);
        return this.workspace.create(request);
    }

    async releaseCopy(copyId: string, reason = 'manual'): Promise<void> {
        this.assertReady('releasing a copy');
        return this.workspace.release(copyId, reason);
    }

    async collectCopyGarbage(): Promise<{ copies: string[]; orphans: string[]; skipped: string[] }> {
        return this.workspace.collectGarbage();
    }

    readPatch(patchSetId: string): PatchSet {
        return this.patches.read(patchSetId);
    }

    renderPatch(set: PatchSet) {
        return this.patches.render(set);
    }

    renderPatchEntry(set: PatchSet, index: number) {
        return this.patches.renderEntry(set, index);
    }

    async selectPatch(set: PatchSet, paths: string[]): Promise<PatchSet> {
        this.assertReady('selecting a patch');
        this.assertOpen('selecting a patch', set?.taskId);
        await this.assertTaskOpen(set.taskId);
        return this.patches.select(set, paths);
    }

    async approvePatch(patchSetId: string): Promise<PatchSet> {
        this.assertReady('approving a patch');
        const set = this.patches.read(patchSetId);
        this.assertOpen('approving a patch', set.taskId);
        await this.assertTaskOpen(set.taskId);
        return this.patches.approve(set);
    }

    async rejectPatch(patchSetId: string): Promise<PatchSet> {
        this.assertReady('rejecting a patch');
        const set = this.patches.read(patchSetId);
        this.assertOpen('rejecting a patch', set.taskId);
        // A set is decided by the instance whose task it belongs to: the task is looked up in this instance's ledger.
        await this.assertTaskOpen(set.taskId);
        return this.patches.reject(patchSetId);
    }

    async replanPatch(patchSetId: string): Promise<PatchSet> {
        this.assertReady('replanning a patch');
        const set = this.patches.read(patchSetId);
        this.assertOpen('replanning a patch', set.taskId);
        await this.assertTaskOpen(set.taskId);
        return this.patches.replan(patchSetId);
    }

    async startTask(budget: { uses: number; runtimeSeconds: number }): Promise<TaskRecord> {
        this.assertReady('opening a task');
        return this.ledger.openTask(budget);
    }

    async endTask(taskId: string): Promise<void> {
        this.ending.set(taskId, (this.ending.get(taskId) ?? 0) + 1);
        try {
            // The task record is closed first, so no new reservation or approval can be accepted while the rest of the
            // shutdown runs. Closing also revokes the records this task owns, and those ids are what the executor kills.
            try { await this.ledger.closeTask(taskId, 'task-end'); }
            catch (error) {
                // The ledger could not close the task, so the runtime stops everything it still knows about. The refusal
                // itself is recorded in the single catch below.
                await this.executor.stopTask(taskId, 'task-end').catch(() => undefined);
                throw error;
            }
            // Patches belong to the task, so an approval cannot outlive it. The abort is queued behind any apply for the
            // same root, and draining waits for it, so no write can land after the task is closed.
            await this.patches.abortForTask(taskId);
            await this.patches.drain();
            // A second drain covers an apply that was accepted by the old state just before the guard was set.
            await this.patches.abortForTask(taskId);
            await this.patches.drain();
        } catch (error) {
            this.refusedTasks.add(taskId);
            throw error;
        } finally {
            const remaining = (this.ending.get(taskId) ?? 1) - 1;
            if (remaining > 0) this.ending.set(taskId, remaining); else this.ending.delete(taskId);
        }
    }

    // Patches are prepared and applied only through the runtime: a patch that outlives its task, or names a copy from
    // another task, is refused here rather than by every caller.
    async preparePatch(manifest: CopyManifest, taskId: string): Promise<PatchSet> {
        this.assertReady('preparing a patch');
        this.assertOpen('preparing a patch', taskId);
        await this.assertTaskOpen(taskId);
        if (manifest?.taskId !== taskId) throw new CapabilityDenied('patch-rejected', 'Copy does not belong to the patch task');
        return this.patches.prepare(manifest, taskId);
    }

    async applyPatch(patchSetId: string, digest: string): Promise<ApplyReport> {
        this.assertReady('applying a patch');
        const set = this.patches.read(patchSetId);
        this.assertOpen('applying a patch', set.taskId);
        await this.assertTaskOpen(set.taskId);
        const currentVersion = await this.ledger.currentPolicyVersion();
        if (set.policyVersion !== currentVersion)
            throw new CapabilityDenied('policy-version', `Patch policy version ${set.policyVersion} is not current (${currentVersion})`);
        return this.patches.apply({ patchSetId, digest }, {
            assertRunnable: async () => {
                this.assertOpen('applying a patch', set.taskId);
                await this.assertTaskOpen(set.taskId);
                if ((await this.ledger.currentPolicyVersion()) !== set.policyVersion)
                    throw new CapabilityDenied('policy-version', 'Patch policy version is no longer current');
            },
        });
    }

    private async assertTaskOpen(taskId: string): Promise<void> {
        const task = await this.ledger.readTask(taskId);
        if (!task) throw new CapabilityDenied('unknown-task', `Unknown task: ${taskId}`);
        if (task.closedAt !== undefined) throw new CapabilityDenied('task-closed', `Task has ended: ${taskId}`);
    }

    // A refusal that happens before the ledger transaction still has to appear in the audit: normalization and ceiling
    // checks are the two places where a request can be rejected without a record.
    private refuseAndAudit(taskId: string | undefined, request: unknown, action: () => void): void {
        try { action(); }
        catch (error) {
            const reason = error instanceof CapabilityDenied ? error.code : 'invalid-capability';
            try { this.audit.append({ type: 'deny', ...(taskId ? { taskId } : {}), ...(typeof (request as { digest?: unknown })?.digest === 'string' ? { digest: (request as { digest: string }).digest } : {}), reason }); }
            catch (auditError) { throw auditFailure(auditError); }
            throw error;
        }
    }

    async reserve(taskId: string, request: unknown): Promise<ExecutionReservation> {
        this.assertReady('reserving an execution');
        this.assertOpen('reserving an execution', taskId);
        const version = await this.ledger.currentPolicyVersion();
        let capability: ReturnType<typeof normalizeCapability> | undefined;
        this.refuseAndAudit(taskId, request, () => {
            capability = normalizeCapability(request, version);
            assertCapabilityWithinPolicy(capability, this.policy, () => this.patches.lockedRoots(),
                { taskId, roots: () => this.workspace.copyRootsForTask(taskId) });
        });
        return this.ledger.reserve(taskId, capability!);
    }

    // Authorization-only path: it reuses the same policy checks as a reservation but never touches the task budget.
    // `ceiling` is the policy of the session that will actually run the tool (a subagent's own sandbox, for example),
    // so an entry is judged by the set it executes under and not by the outermost session's.
    async authorize(taskId: string, request: unknown, reason?: string, maxAuthorizations?: number,
        ceiling: CapabilityPolicy = this.policy): Promise<{ authorizationId: string; taskId: string; digest: string; policyVersion: number; expiresAt: number }> {
        this.assertReady('authorizing');
        // An authorization is an entry like any other: a task that is ending, refused or already closed must not accept
        // one, or the guard could be bypassed by the path that never spawns a process.
        this.assertOpen('authorizing', taskId);
        const version = await this.ledger.currentPolicyVersion();
        let capability: ReturnType<typeof normalizeCapability> | undefined;
        this.refuseAndAudit(taskId, request, () => {
            capability = normalizeCapability(request, version);
            assertCapabilityWithinPolicy(capability, ceiling, () => this.patches.lockedRoots(),
                { taskId, roots: () => this.workspace.copyRootsForTask(taskId) });
            verifyCapabilityPaths(capability);
        });
        await this.assertTaskOpen(taskId);
        return this.ledger.openAuthorization(taskId, capability!, reason, maxAuthorizations);
    }

    async settleAuthorization(authorizationId: string, outcome: 'consumed' | 'revoked', reason?: string) {
        return this.ledger.settleAuthorization(authorizationId, outcome, reason);
    }

    async run(taskId: string, request: unknown, spec: ExecutionSpec, options: { signal?: AbortSignal } = {}) {
        const reservation = await this.reserve(taskId, request);
        return this.executor.start(reservation, spec, options);
    }

    async revoke(executionId: string, reason = 'manual'): Promise<boolean> {
        return this.executor.revoke(executionId, reason);
    }

    async revokeAll(reason = 'manual'): Promise<number> {
        return this.executor.stopAll(reason);
    }

    async changePolicy(version: number): Promise<number> {
        // The guard is raised before the first await so a prepare or apply in the same tick is refused. The version bump
        // and the revocation happen together and the ledger's notification stops the processes at once; only then is
        // anything drained. Waiting first would leave the old policy's processes running for the length of an apply.
        this.changing += 1;
        try {
            const current = await this.ledger.currentPolicyVersion();
            if (!Number.isSafeInteger(version) || version <= current)
                throw new CapabilityDenied('policy-version', 'The capability policy version must increase');
            const revoked = await this.ledger.changePolicy(version, 'policy-change');
            await this.patches.abortOwned('policy-change');
            await this.patches.drain();
            return revoked.length;
        } finally { this.changing -= 1; }
    }

    async currentPolicyVersion(): Promise<number> {
        return this.ledger.currentPolicyVersion();
    }

    async readTask(taskId: string): Promise<TaskRecord | undefined> {
        return this.ledger.readTask(taskId);
    }

    async readExecution(executionId: string) {
        return this.ledger.read(executionId);
    }

    async listRunning(taskId?: string) {
        return this.ledger.listRunning(taskId);
    }

    // An adoptable instance whose ledger owes nothing removes its own directory on the way out: it is the instance's, and
    // waiting for a later process to adopt it would leave it forever when no process in this scope starts again (after a
    // reboot, for one). One that still owes something stays for adoption.
    close(): void {
        if (this.cleanupTimer !== undefined) { clearInterval(this.cleanupTimer); this.cleanupTimer = undefined; }
        let removable = false;
        if (this.instancesDirectory !== undefined && this.phase === 'ready') {
            try { removable = this.executor.running().length === 0 && this.executor.pendingCleanups() === 0 && this.ledger.isSettled(); }
            catch { removable = false; }
        }
        this.executor.close();
        if (this.ownsAudit) this.audit.close();
        this.ledger.close();
        this.patches.close();
        this.workspace.close();
        if (removable) { try { rmSync(this.directory, { recursive: true, force: true }); } catch { /* adopted later */ } }
    }
}

const adoptedPrefix = '.adopted-';
const quarantinePrefix = '.quarantine-';

// Who holds an entry of the instances directory, read from its name alone. A quarantined directory, or any name this
// package did not produce, has no holder and is never touched.
function instanceHolder(name: string): { instance: string; adopter?: string; owner: ProcessIdentity | undefined } | undefined {
    if (instanceIdPattern.test(name)) return { instance: name, owner: instanceOwner(name) };
    if (!name.startsWith(adoptedPrefix)) return undefined;
    const rest = name.slice(adoptedPrefix.length);
    for (let cut = rest.indexOf('-'); cut !== -1; cut = rest.indexOf('-', cut + 1)) {
        const adopter = rest.slice(0, cut);
        const instance = rest.slice(cut + 1);
        if (instanceIdPattern.test(adopter) && instanceIdPattern.test(instance)) return { instance, adopter, owner: instanceOwner(adopter) };
    }
    return undefined;
}
