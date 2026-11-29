import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { CapabilityDenied, ownRecord, isTaskId, type CapabilityDenialCode } from './capability.ts';
import { auditFailure, type AuditRecord, type CapabilityAudit } from './capability-audit.ts';
import { normalizeCapabilityPolicy, writeCeilingRoots, writeDenialReason, type CapabilityPolicy } from './capability-profile.ts';
import { PrivateDirectory, readStored, temporaryName, writeJsonFile } from './capability-state.ts';
import { instanceIdPattern, instanceOwner, liveness, newInstanceId, ownIdentity, type ProcessIdentity } from './capability-proc.ts';
import {
    CapabilityWorkspace, compareBytes, hashFd, openDirectory, openFileAt, openParentAt, openVerifiedRoot, relativeDir,
    sha256, validateManifest, validateRelativePath, validateSegment, type CopyManifest, type OpenedRoot,
} from './capability-workspace.ts';
import { within } from './policy.ts';

export type PatchKind = 'add' | 'modify' | 'delete';
// A set that stopped and a set that was retired are different facts, so they are different states. `stopped` means the
// apply stopped with entries that did not land; it can still become a new proposal. `retired` means somebody decided
// the set will not go on (a rejection, the end of its task, a policy change, a permanent refusal); nothing may revive
// it. The journal keeps only what happened to the entries: applied / partial / aborted(nothing landed).
export type PatchState = 'proposed' | 'approved' | 'applying' | 'applied' | 'partial' | 'stopped' | 'retired' | 'superseded';
export type JournalPhase = 'applying' | 'applied' | 'partial' | 'aborted';
export type JournalEntryState = 'pending' | 'staged' | 'applied' | 'failed';

export interface PatchEntry {
    index: number;
    path: string;
    kind: PatchKind;
    beforeMode: number | null;
    afterMode: number | null;
    beforeHash: string | null;
    afterHash: string | null;
    beforeBytes: number;
    afterBytes: number;
    // The directory the entry is written through, pinned at prepare time. A rename that swaps an approved parent for
    // another directory (.git/hooks, for example) keeps every name in place, so the parent's identity is the only thing
    // that can show the swap. Every entry has it; a set without one is rejected rather than applied unchecked.
    parentDev: number;
    parentIno: number;
}
export interface PatchSet {
    version: 1;
    patchSetId: string;
    copyId: string;
    root: string;
    // The instance that prepared the set. The directory of sets is shared, but only the owner (or, once the owner is
    // proved gone, whoever starts next) may end a set: a set's task and policy version live in its owner's ledger.
    owner: string;
    // The approved root's identity, taken from the copy manifest when the set is prepared. It belongs to the set because
    // the set outlives a copy that may be released while its journal is still being recovered.
    rootDev: number;
    rootIno: number;
    policyVersion: number;
    taskId: string;
    createdAt: number;
    expiresAt: number;
    state: PatchState;
    entries: PatchEntry[];
    selected: number[];
    // The set this one was rebuilt from. The successor is written first, so a crash cannot leave a proposal with no
    // record of the set it replaced; "already replanned" is then a lookup, not an inference from the state.
    replannedFrom?: string;
    digest: string;
}
export interface JournalDocument {
    version: 1;
    patchSetId: string;
    digest: string;
    root: string;
    taskId: string;
    phase: JournalPhase;
    auditPending: boolean;
    startedAt?: number;
    finishedAt?: number;
    entries: { index: number; path: string; kind: PatchKind; state: JournalEntryState; error?: string }[];
}
export interface PatchSummary {
    index: number;
    path: string;
    kind: PatchKind;
    beforeMode: number | null;
    afterMode: number | null;
    beforeLines: number;
    afterLines: number;
    preview: string;
    truncated: boolean;
}
export interface ApplyReport {
    patchSetId: string;
    state: 'applied' | 'partial' | 'stopped' | 'retired';
    applied: number[];
    failed: { index: number; code: CapabilityDenialCode; message: string }[];
}
export interface PatchRecovery {
    patchSetId: string;
    // `applying` means recovery could not decide: the journal is left as it was so a later pass (or a human) sees the
    // unknown outcome instead of a guess.
    state: 'partial' | 'stopped' | 'retired' | 'applied' | 'applying';
    applied: number[];
    pending: number[];
    removedTemps: string[];
    removedLocks: string[];
}
export interface ApplyOptions {
    assertRunnable?: () => Promise<void> | void;
}
export interface PatchOptions {
    directory: string;
    policy: CapabilityPolicy;
    audit: CapabilityAudit;
    workspace: CapabilityWorkspace;
    // This process's instance id: the owner written into every set it prepares.
    instance?: string;
    clock?: () => number;
    lockTimeoutMs?: number;
    lockRetryMs?: number;
    maxEntries?: number;
    maxBlobBytes?: number;
    maxTotalBytes?: number;
    // How long a terminal set and its blobs are kept for inspection after its window has closed. A patch set is not
    // state that may vanish while somebody could still read it, so nothing is collected before the retention ends.
    retentionMs?: number;
    // Test seams: the defaults keep the production behaviour byte for byte.
    fsyncDirectory?: (fd: number) => void;
    // Observation/injection only: the manager performs the write itself after the hook returns.
    journalHook?: (name: string, value: unknown) => void;
}

const patchIdPattern = /^patch-[0-9a-f]{16}$/;
const hashPattern = /^sha256:[0-9a-f]{64}$/;
const textLimit = 64 * 1024;
const entryLimit = 4096;
const blobLimit = 8 * 1024 * 1024;
const totalBlobLimit = 64 * 1024 * 1024;
const retentionLimit = 7 * 24 * 60 * 60 * 1000;
const noFollow = constants.O_NOFOLLOW ?? 0;

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    }
    return value;
}

const deny = (code: CapabilityDenialCode, message: string, options?: ErrorOptions) => new CapabilityDenied(code, message, options);
// A mode change is refused only when it adds a group/world write bit that the original did not have, or when an added
// file already has one. An existing 0664 file that is modified keeps a mode it already had; refusing that would make
// every umask-002 workspace unusable. The decision is made in prepare(), which is where the change set is built.
const widensWrites = (change: { kind: PatchKind; beforeMode: number | null; afterMode: number | null }): boolean => {
    if (change.afterMode === null) return false;
    const added = change.kind === 'add' ? change.afterMode : change.afterMode & ~(change.beforeMode ?? 0);
    return (added & 0o022) !== 0;
};
const terminal = (state: PatchState) => state === 'applied' || state === 'retired' || state === 'superseded';
// The one table of allowed moves. A move that is not listed is an error, never a silent no-op: a terminal state that
// quietly ignored a transition is how a retired set could be revived again and again.
const transitions: Record<PatchState, readonly PatchState[]> = {
    proposed: ['approved', 'retired', 'superseded'],
    approved: ['applying', 'stopped', 'retired'],
    applying: ['applied', 'partial', 'stopped', 'retired'],
    partial: ['retired', 'superseded'],
    stopped: ['superseded', 'retired'],
    retired: [],
    applied: [],
    superseded: [],
};
// A refusal that re-planning cannot fix retires the set; everything else stopped it, and the remainder may still become
// a new proposal. The code decides, so the same failure is classified once wherever it surfaces.
const permanentFailure = (code: string): boolean => code === 'policy-ceiling' || code === 'patch-rejected';
// What the journal's phase means: what happened to the entries, and nothing about why the set stopped. 'aborted' is
// therefore always "nothing landed", so a stopped partial run is never later mistaken for one with no effects. It is
// computed once, from the judgement recovery or the apply reached, so no caller re-derives it from the slots.
const phaseFor = (applied: number, total: number): JournalPhase => applied === total ? 'applied' : applied ? 'partial' : 'aborted';
// The set state a finished journal stands for, read from the journal alone: the apply that wrote it and a recovery after
// a crash at any point therefore reach the same state for the same failure.
function settledState(journal: JournalDocument): 'applied' | 'partial' | 'stopped' | 'retired' {
    if (journal.phase === 'applied') return 'applied';
    if (journal.phase === 'partial') return 'partial';
    const failed = journal.entries.find(entry => entry.state === 'failed');
    return failed?.error !== undefined && permanentFailure(failed.error) ? 'retired' : 'stopped';
}
const targetTemporaryName = (set: PatchSet, entry: PatchEntry) => `.${basename(entry.path)}.hiraishi-${set.patchSetId}-${entry.index}.tmp`;
const setFilePattern = /^patch-[0-9a-f]{16}\.json$/;
const patchName = (patchSetId: string) => `${patchSetId}.json`;
const journalName = (patchSetId: string) => `${patchSetId}.journal.json`;
const blobName = (patchSetId: string, index: number, kind: 'before' | 'after') => `${patchSetId}-${index}.${kind}`;
export const patchLockName = (root: string) => `apply-${createHash('sha256').update(root).digest('hex').slice(0, 16)}.lock`;
const lockPattern = /^apply-[0-9a-f]{16}\.lock$/;
const positiveInteger = (value: number) => Number.isSafeInteger(value) && value > 0;

function decodeText(data: Buffer): { text: string; truncated: boolean } {
    const truncated = data.length > textLimit;
    return { text: (truncated ? data.subarray(0, textLimit) : data).toString('utf8'), truncated };
}

const lineCount = (text: string) => text.length ? text.split('\n').length : 0;

function previewOf(before: string, after: string): string {
    const left = before.split('\n');
    const right = after.split('\n');
    const limit = Math.max(left.length, right.length);
    for (let index = 0; index < limit; index++) {
        if (left[index] !== right[index]) return `${index + 1}: ${(right[index] ?? '').slice(0, 160)}`;
    }
    return '';
}

export function patchDigest(set: PatchSet): string {
    return sha256(Buffer.from(JSON.stringify({
        version: 1,
        patchSetId: set.patchSetId,
        copyId: set.copyId,
        root: set.root,
        owner: set.owner,
        rootDev: set.rootDev,
        rootIno: set.rootIno,
        policyVersion: set.policyVersion,
        taskId: set.taskId,
        createdAt: set.createdAt,
        expiresAt: set.expiresAt,
        entries: set.entries.map(entry => ({
            index: entry.index, path: entry.path, kind: entry.kind,
            beforeMode: entry.beforeMode, afterMode: entry.afterMode,
            beforeHash: entry.beforeHash, afterHash: entry.afterHash, beforeBytes: entry.beforeBytes, afterBytes: entry.afterBytes,
            parentDev: entry.parentDev, parentIno: entry.parentIno,
        })),
        selected: [...set.selected].sort((a, b) => a - b),
        ...(set.replannedFrom ? { replannedFrom: set.replannedFrom } : {}),
    })));
}

export class CapabilityPatchManager {
    readonly directory: string;
    readonly policy: CapabilityPolicy;
    private readonly state: PrivateDirectory;
    private readonly audit: CapabilityAudit;
    private readonly workspace: CapabilityWorkspace;
    private readonly clock: () => number;
    private readonly lockTimeoutMs: number;
    private readonly lockRetryMs: number;
    private readonly maxEntries: number;
    private readonly maxBlobBytes: number;
    private readonly maxTotalBytes: number;
    private readonly retentionMs: number;
    private readonly instance: string;
    private readonly fsyncDirectory: (fd: number) => void;
    private readonly journalHook?: (name: string, value: unknown) => void;
    private readonly applying = new Set<string>();
    private readonly inflight = new Set<Promise<unknown>>();
    private readonly queues = new Map<string, Promise<unknown>>();

    constructor(options: PatchOptions) {
        this.state = new PrivateDirectory(options.directory);
        this.directory = this.state.path;
        // Everything below can throw while the directory is already open; one scope owns it so a refused configuration
        // cannot leak a descriptor (the caller has no object to close).
        try {
            this.policy = normalizeCapabilityPolicy(options.policy);
            this.audit = options.audit;
            this.workspace = options.workspace;
            this.clock = options.clock ?? Date.now;
            this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
            this.lockRetryMs = options.lockRetryMs ?? 10;
            this.maxEntries = options.maxEntries ?? entryLimit;
            this.maxBlobBytes = options.maxBlobBytes ?? blobLimit;
            this.maxTotalBytes = options.maxTotalBytes ?? totalBlobLimit;
            this.retentionMs = options.retentionMs ?? retentionLimit;
            this.instance = options.instance ?? newInstanceId();
            if (!instanceIdPattern.test(this.instance)) throw new Error('Invalid patch owner instance');
            this.fsyncDirectory = options.fsyncDirectory ?? fsyncSync;
            this.journalHook = options.journalHook;
            if (!positiveInteger(this.lockTimeoutMs) || !positiveInteger(this.lockRetryMs) || !positiveInteger(this.maxEntries) ||
                !positiveInteger(this.maxBlobBytes) || !positiveInteger(this.maxTotalBytes) || !positiveInteger(this.retentionMs))
                throw new Error('Invalid patch limits');
        } catch (error) {
            this.state.close();
            throw error;
        }
    }

    close(): void { this.state.close(); }

    private now(): number {
        const value = this.clock();
        if (!Number.isSafeInteger(value) || value < 0) throw deny('patch-rejected', 'Capability clock is invalid');
        return value;
    }

    private assertFresh(set: PatchSet, now = this.now()): void {
        if (set.expiresAt <= now) throw deny('copy-expired', `Patch set expired: ${set.patchSetId}`);
    }

    // The roots that must not receive a new write grant: a copy and the original would move at the same time and the
    // write-back would report the other writer as an external change. This is the whole meaning of the lock. It is not
    // used to decide whether an apply may run: two sets on one root are serialized by the apply lock and by the
    // beforeHash check, and refusing an approved set because a later proposal exists would throw that approval away.
    lockedRoots(): string[] {
        const roots: string[] = [];
        const snapshot = this.snapshot();
        for (const value of snapshot.sets.values()) if (this.holdsResources(value, snapshot)) roots.push(value.root);
        // Two sets on one root are one lock: the caller only needs the set of roots that are held.
        return [...new Set(roots)];
    }

    // Every patch set is read once per question. The state directory is scanned on each reserve and authorize, so a
    // question that re-reads every set for every set (a successor scan per candidate) turns one entry into O(n^2) file
    // reads. The snapshot is taken once and both answers are computed from it.
    private snapshot(): { sets: Map<string, PatchSet>; successors: Set<string> } {
        const sets = new Map<string, PatchSet>();
        for (const patchSetId of this.setIds()) sets.set(patchSetId, this.storedSet(patchSetId));
        const successors = new Set<string>();
        for (const set of sets.values()) if (set.replannedFrom) successors.add(set.replannedFrom);
        return { sets, successors };
    }

    // The copies an unapplied patch set still needs. The workspace asks this for both garbage collection and release, so
    // the two cannot disagree, and patch metadata is interpreted only here.
    referencedCopyIds(): Set<string> {
        const ids = new Set<string>();
        const snapshot = this.snapshot();
        for (const set of snapshot.sets.values()) if (this.holdsResources(set, snapshot)) ids.add(set.copyId);
        return ids;
    }

    private setIds(): string[] {
        return this.state.list().filter(name => setFilePattern.test(name)).map(name => name.slice(0, -'.json'.length));
    }

    // Whether this process may end a set: its own, or one whose owner is proved gone. A live instance's set, or one whose
    // owner cannot be judged from here (another PID namespace or host), is its owner's alone.
    private mayEnd(set: PatchSet): boolean {
        return set.owner === this.instance || liveness(instanceOwner(set.owner)) === 'dead';
    }

    read(patchSetId: string): PatchSet {
        if (!patchIdPattern.test(patchSetId)) throw deny('patch-rejected', 'Invalid patch set id');
        return this.storedSet(patchSetId, 'patch-rejected');
    }

    // The single reader for patch metadata. Unreadable metadata is never treated as absent: it may describe a pending
    // write or a lock, so every caller refuses rather than guessing which root is free. The caller picks the code that
    // describes its own operation; the decision that unreadable is a refusal is made here, once.
    private storedSet(patchSetId: string, code: CapabilityDenialCode = 'journal-unavailable'): PatchSet {
        const stored = readStored(this.state, patchName(patchSetId), validatePatchSet);
        if (stored.state === 'ok') return stored.value;
        throw deny(code, `Patch metadata is unreadable: ${patchSetId}`, { cause: stored.state === 'unreadable' ? stored.error : undefined });
    }

    private readJournal(patchSetId: string, set?: PatchSet): JournalDocument | undefined {
        if (!this.state.exists(journalName(patchSetId))) return undefined;
        try { return validateJournal(JSON.parse(this.state.read(journalName(patchSetId))), set); }
        catch (error) {
            if (error instanceof CapabilityDenied) throw error;
            throw deny('journal-unavailable', `Patch journal is unreadable: ${patchSetId}`, { cause: error });
        }
    }

    private persist(set: PatchSet): void {
        writeJsonFile(this.state, patchName(set.patchSetId), validatePatchSet(set));
    }

    private persistJournal(journal: JournalDocument, set: PatchSet): void {
        const name = journalName(journal.patchSetId);
        const value = validateJournal(journal, set);
        // The hook sees a frozen deep copy: it can observe or throw, but mutating it changes neither the stored
        // document nor a later validation, because the manager persists the original validated object.
        if (this.journalHook) this.journalHook(name, deepFreeze(structuredClone(value)));
        writeJsonFile(this.state, name, value);
    }

    // The single place a patch set changes state, and therefore the single place that decides the order of the three
    // writes a change can need. The journal comes first because it is authoritative for the entries: a crash between
    // the writes is reconciled by recover(), never by a set that claims what its journal contradicts. The audit line
    // comes before the state becomes visible, so a state the log never saw (an approval in particular) never exists;
    // if persisting the set then fails, the compensated line says so instead of leaving the log claiming a change.
    // The move is made from the stored state the caller read, never over a change somebody else wrote in between (an apply
    // and a rejection racing for one set): the stored set must still be the one the caller holds.
    private transition(set: PatchSet, state: PatchState, update: Partial<PatchSet> = {}, audit?: AuditRecord): PatchSet {
        if (!transitions[set.state].includes(state))
            throw deny('patch-rejected', `Patch set cannot move from ${set.state} to ${state}: ${set.patchSetId}`);
        const stored = this.storedSet(set.patchSetId);
        if (stored.state !== set.state || stored.digest !== set.digest)
            throw deny('patch-rejected', `Patch set changed since it was read (${stored.state}): ${set.patchSetId}`);
        const next: PatchSet = { ...set, ...update, state };
        next.digest = patchDigest(next);
        if (audit) {
            try { this.audit.append(audit); }
            catch (error) { throw auditFailure(error); }
        }
        try { this.persist(next); }
        catch (error) {
            if (audit) {
                try { this.audit.append({ type: 'audit-failure', taskId: set.taskId, reason: `patch-transition-not-persisted: ${set.patchSetId} ${state}` }); }
                catch { /* the pending marker already records the failure */ }
            }
            throw error;
        }
        return next;
    }

    // A failure the caller is about to report must not be replaced by the failure of recording where the set stopped: the
    // first error explains what happened to the files, and the second says only that the bookkeeping could not follow.
    private transitionQuietly(set: PatchSet, state: PatchState, audit: AuditRecord, update: Partial<PatchSet> = {}): void {
        if (!transitions[set.state].includes(state)) return;
        try { this.transition(set, state, update, audit); } catch { /* the original error is the one the caller sees */ }
    }

    // What a patch set still holds: a root lock and a copy. A set that can still be applied keeps both; a terminal set
    // keeps them only while its remainder can still become a proposal. Both readers (the lock and the garbage
    // collector) ask this one question, so an expired or succeeded set releases its root and its copy together. The
    // answer comes from the set alone, never from a ledger: the end of a task is recorded by retiring its sets, which is
    // the same fact in every process that shares the directory.
    private holdsResources(set: PatchSet, snapshot: { sets: Map<string, PatchSet>; successors: Set<string> }): boolean {
        // An apply in flight keeps its root and its copy whatever the clock says: the files are being written right now,
        // so a deadline that passed after the set was approved must not hand the root to a new write grant.
        if (set.state === 'applying') return true;
        // Past its deadline a set can neither be applied nor replanned, whatever its state says, so it holds nothing.
        if (set.expiresAt <= this.now()) return false;
        if (set.state === 'proposed' || set.state === 'approved') return true;
        return this.canReplan(set, this.readJournal(set.patchSetId, set), snapshot.successors);
    }

    // The one predicate for "this set can still become a proposal": it stopped (not retired) with entries that have
    // not landed, nothing has succeeded it, and the data an apply would read is still there. replan() and the lock/GC
    // answer come from this single question. A successor is recorded before its predecessor is superseded, so a crash in
    // between still shows the predecessor as replanned.
    private canReplan(set: PatchSet, journal: JournalDocument | undefined, successors: Set<string>): boolean {
        if (set.state !== 'stopped' && set.state !== 'partial') return false;
        if (journal === undefined || journal.phase === 'applying') return false;
        if (journal.entries.every(entry => entry.state === 'applied')) return false;
        if (successors.has(set.patchSetId)) return false;
        try { this.workspace.readManifest(set.copyId); } catch { return false; }
        return true;
    }

    private readBlob(patchSetId: string, index: number, kind: 'before' | 'after'): Buffer | undefined {
        const name = blobName(patchSetId, index, kind);
        if (!this.state.exists(name)) return undefined;
        return this.state.readBuffer(name);
    }

    // Blobs are written through a temporary file so a crash cannot leave a half-written backup or payload that would
    // later be approved as if it were complete.
    private writeBlob(patchSetId: string, index: number, kind: 'before' | 'after', data: Buffer): void {
        if (data.length > this.maxBlobBytes) throw deny('copy-limit', `Patch content is too large: ${index}.${kind}`);
        const name = blobName(patchSetId, index, kind);
        const temporary = temporaryName();
        const fd = this.state.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        try {
            let offset = 0;
            while (offset < data.length) {
                const written = writeSync(fd, data, offset, data.length - offset);
                if (!written) throw new Error('Patch content write was incomplete');
                offset += written;
            }
            fsyncSync(fd);
        } finally { closeSync(fd); }
        try {
            this.state.rename(temporary, name);
            this.state.fsync();
        } catch (error) {
            try { this.state.unlink(temporary); } catch { /* best effort */ }
            throw deny('journal-unavailable', `Cannot persist patch content: ${(error as Error).message}`, { cause: error });
        }
    }

    async prepare(manifest: CopyManifest, taskId: string): Promise<PatchSet> {
        if (!isTaskId(taskId)) throw deny('patch-rejected', 'Invalid patch task id');
        // The stored manifest is authoritative: a caller-supplied document is only accepted when it is byte-identical
        // to what the workspace recorded, so a forged root or hash list cannot enter a patch set.
        const stored = this.workspace.readManifest(manifest?.copyId ?? '');
        const checked = validateManifest(manifest);
        if (checked.digest !== stored.digest || checked.copyId !== stored.copyId)
            throw deny('patch-rejected', 'Copy manifest does not match the stored manifest');
        if (stored.taskId !== taskId) throw deny('patch-rejected', 'Copy does not belong to the patch task');
        this.workspace.assertManifestLocation(stored);
        const now = this.now();
        if (stored.expiresAt <= now) throw deny('copy-expired', `Copy expired: ${stored.copyId}`);
        const patchSetId = `patch-${randomBytes(8).toString('hex')}`;
        const known = new Map(stored.entries.map(entry => [entry.path, entry]));
        const copyFiles = this.scanCopy(this.workspace.openCopyTree(stored.copyId));
        // The root is opened and proven against the manifest once, and every read below goes through that descriptor.
        const root: OpenedRoot = openVerifiedRoot(stored.sourceRoot, { dev: stored.sourceDev, ino: stored.sourceIno }, 'Copy source root');
        const changes: { path: string; kind: PatchKind; beforeMode: number | null; afterMode: number | null; before?: Buffer; after?: Buffer; parent: { dev: number; ino: number } }[] = [];
        try {
            for (const [path, entry] of known) {
                const before = this.readAt(root.fd, root.dev, stored.sourceRoot, path);
                const parent = this.parentIdentity(root.fd, root.dev, path);
                if (sha256(before) !== entry.hash) throw deny('patch-stale', `Original changed before the patch was prepared: ${path}`);
                const after = copyFiles.get(path);
                if (!after) { changes.push({ path, kind: 'delete', beforeMode: entry.mode, afterMode: null, before, parent }); continue; }
                if (after.hash === entry.hash && after.mode === entry.mode) continue;
                changes.push({ path, kind: 'modify', beforeMode: entry.mode, afterMode: after.mode, before, after: after.data, parent });
            }
            for (const [path, file] of copyFiles) {
                if (known.has(path)) continue;
                // An add creates a file, never a directory: a new directory would have to be created implicitly during
                // the apply, which the approval never showed.
                const parent = this.parentIdentity(root.fd, root.dev, path);
                changes.push({ path, kind: 'add', beforeMode: null, afterMode: file.mode, after: file.data, parent });
            }
        } finally { root.close(); }
        for (const change of changes) {
            if (widensWrites(change))
                throw deny('patch-rejected', `Patch entry adds group- or world-writable permissions: ${change.path}`);
            // The write rule is the same one every write grant is judged by: a target inside repository metadata or host
            // state is refused when the set is prepared, not only when the apply reaches it.
            const target = resolve(stored.sourceRoot, change.path);
            if (within(target, stored.sourceRoot) && writeDenialReason(target, this.policy))
                throw deny('policy-ceiling', `Patch target is refused by the session policy: ${change.path}`);
        }
        changes.sort((a, b) => compareBytes(a.path, b.path));
        if (changes.length > this.maxEntries) throw deny('copy-limit', `Too many changed files: ${changes.length}`);
        let total = 0;
        for (const change of changes) total += (change.before?.length ?? 0) + (change.after?.length ?? 0);
        if (total > this.maxTotalBytes) throw deny('copy-limit', `Patch content exceeds ${this.maxTotalBytes} bytes`);
        const entries: PatchEntry[] = changes.map((change, index) => ({
            index, path: change.path, kind: change.kind, beforeMode: change.beforeMode, afterMode: change.afterMode,
            beforeHash: change.before ? sha256(change.before) : null,
            afterHash: change.after ? sha256(change.after) : null,
            beforeBytes: change.before?.length ?? 0,
            afterBytes: change.after?.length ?? 0,
            parentDev: change.parent.dev,
            parentIno: change.parent.ino,
        }));
        const base: PatchSet = {
            version: 1, patchSetId, copyId: stored.copyId, root: stored.sourceRoot, owner: this.instance,
            rootDev: stored.sourceDev, rootIno: stored.sourceIno, policyVersion: stored.policyVersion,
            taskId, createdAt: now, expiresAt: stored.expiresAt, state: 'proposed', entries,
            selected: entries.map(entry => entry.index), digest: '',
        };
        const set: PatchSet = { ...base, digest: patchDigest(base) };
        try {
            for (const [index, change] of changes.entries()) {
                if (change.before) this.writeBlob(patchSetId, index, 'before', change.before);
                if (change.after) this.writeBlob(patchSetId, index, 'after', change.after);
            }
        } catch (error) {
            this.removeBlobs(patchSetId, changes.length);
            throw error;
        }
        this.persist(set);
        // Earlier proposals for the same copy can never be approved once a newer set exists; retiring them here is what
        // keeps two proposed sets from locking the same root against each other.
        this.supersedeProposed(value => value.copyId === stored.copyId, patchSetId);
        this.audit.append({ type: 'patch-prepare', taskId, digest: set.digest, state: set.state, paths: entries.slice(0, 16).map(entry => entry.path) });
        return set;
    }

    // One rule for retiring proposals, used by prepare (same copy) and approve (same root): a proposal of this process
    // that can never be approved must not keep locking its root. Another instance's proposal is its own to decide.
    private supersedeProposed(match: (set: PatchSet) => boolean, keep: string): void {
        for (const patchSetId of this.setIds()) {
            if (patchSetId === keep) continue;
            const value = this.storedSet(patchSetId);
            if (value.state !== 'proposed' || value.owner !== this.instance || !match(value)) continue;
            this.transition(value, 'superseded');
        }
    }

    // Only existing parents are accepted: the apply path must not create directories that the approval did not list.
    // The parent's identity is recorded here so the apply can prove it is still the same directory.
    private parentIdentity(rootFd: number, rootDev: number, path: string): { dev: number; ino: number } {
        const parentFd = openParentAt(rootFd, relativeDir(path), rootDev, 'patch-rejected', `Patch target requires an existing plain parent directory: ${path}`);
        try {
            const stats = fstatSync(parentFd);
            return { dev: stats.dev, ino: stats.ino };
        } finally { if (parentFd !== rootFd) closeSync(parentFd); }
    }

    // The copy is walked from a descriptor, and every entry is opened with O_NOFOLLOW after an lstat: replacing a file
    // with a symlink between readdir and open cannot redirect the read outside the copy.
    private scanCopy(rootFd: number): Map<string, { data: Buffer; mode: number; hash: string }> {
        const files = new Map<string, { data: Buffer; mode: number; hash: string }>();
        const rootDev = fstatSync(rootFd).dev;
        let total = 0;
        const walk = (relative: string, dirFd: number) => {
            for (const name of readdirSync(`/proc/self/fd/${dirFd}`)) {
                // The same segment rule as a copy request or a manifest: control/format characters and .git are refused
                // so an approval view cannot be spoofed and a later git command cannot execute a written file.
                validateSegment(name, 'patch-rejected', 'Copy entry');
                const childPath = relative ? `${relative}/${name}` : name;
                const stats = lstatSync(`/proc/self/fd/${dirFd}/${name}`);
                if (stats.isSymbolicLink()) throw deny('patch-rejected', `Refusing to follow a symlink in the copy: ${childPath}`);
                if (stats.isDirectory()) {
                    const childFd = openDirectory(`/proc/self/fd/${dirFd}/${name}`);
                    if (fstatSync(childFd).dev !== rootDev) { closeSync(childFd); throw deny('patch-rejected', 'Copy crosses a mount boundary'); }
                    try { walk(childPath, childFd); } finally { closeSync(childFd); }
                    continue;
                }
                if (!stats.isFile()) throw deny('patch-rejected', `Copy entry is not a regular file: ${childPath}`);
                const fd = openFileAt(dirFd, name, 'patch-rejected', 'Copy entry');
                try {
                    const opened = fstatSync(fd);
                    if (opened.dev !== rootDev) throw deny('patch-rejected', 'Copy crosses a mount boundary');
                    if (opened.nlink > 1) throw deny('patch-rejected', `Copy entry has multiple hard links: ${childPath}`);
                    if (files.size >= this.maxEntries) throw deny('copy-limit', `Copy has more files than ${this.maxEntries}`);
                    if (childPath.length > 4096) throw deny('copy-limit', `Copy path is too long: ${childPath.slice(0, 64)}`);
                    const { data, hash } = hashFd(fd, this.maxBlobBytes);
                    total += data.length;
                    if (total > this.maxTotalBytes) throw deny('copy-limit', `Copy content exceeds ${this.maxTotalBytes} bytes`);
                    files.set(childPath, { data, mode: Number(opened.mode) & 0o777, hash });
                } finally { closeSync(fd); }
            }
        };
        try { walk('', rootFd); } finally { closeSync(rootFd); }
        return files;
    }

    private readAt(rootFd: number, rootDev: number, root: string, path: string): Buffer {
        const absolute = resolve(root, path);
        if (!within(absolute, root) || absolute === root) throw deny('patch-rejected', `Patch path escapes its root: ${path}`);
        const parentFd = openParentAt(rootFd, relativeDir(path), rootDev, 'patch-stale', 'Patch target parent');
        try {
            const fd = openFileAt(parentFd, basename(absolute), 'patch-stale', `Original is not a plain file: ${path}`);
            try { return hashFd(fd, this.maxBlobBytes).data; } finally { closeSync(fd); }
        } finally { if (parentFd !== rootFd) closeSync(parentFd); }
    }

    private removeBlobs(patchSetId: string, count: number): void {
        for (let index = 0; index < count; index++) {
            for (const kind of ['before', 'after'] as const) {
                try { this.state.unlink(blobName(patchSetId, index, kind)); } catch { /* blob may not exist */ }
            }
        }
    }

    render(set: PatchSet): PatchSummary[] {
        const checked = validatePatchSet(set);
        return checked.selected.map(index => {
            const entry = checked.entries[index]!;
            const before = decodeText(this.readBlob(checked.patchSetId, index, 'before') ?? Buffer.alloc(0));
            const after = decodeText(this.readBlob(checked.patchSetId, index, 'after') ?? Buffer.alloc(0));
            return {
                index, path: entry.path, kind: entry.kind, beforeMode: entry.beforeMode, afterMode: entry.afterMode,
                beforeLines: lineCount(before.text), afterLines: lineCount(after.text),
                preview: previewOf(before.text, after.text), truncated: before.truncated || after.truncated,
            };
        });
    }

    renderEntry(set: PatchSet, index: number): { before: string; after: string; truncated: boolean } {
        const checked = validatePatchSet(set);
        if (!checked.entries[index] || checked.entries[index]!.index !== index) throw deny('patch-rejected', `Unknown patch entry: ${index}`);
        const before = decodeText(this.readBlob(checked.patchSetId, index, 'before') ?? Buffer.alloc(0));
        const after = decodeText(this.readBlob(checked.patchSetId, index, 'after') ?? Buffer.alloc(0));
        return { before: before.text, after: after.text, truncated: before.truncated || after.truncated };
    }

    private rebuild(current: PatchSet, chosen: PatchEntry[], state: PatchState): PatchSet {
        const patchSetId = `patch-${randomBytes(8).toString('hex')}`;
        const reindexed = chosen.map((entry, index) => ({ ...entry, index }));
        // The successor names its predecessor. The successor is persisted first, so the record of "this set was
        // replaced" exists before the predecessor is retired: a crash leaves a proposal that can still be applied.
        const base: PatchSet = { ...current, patchSetId, replannedFrom: current.patchSetId, entries: reindexed, selected: reindexed.map(entry => entry.index), state, digest: '' };
        const next: PatchSet = { ...base, digest: patchDigest(base) };
        for (const [index, entry] of chosen.entries()) {
            const before = this.readBlob(current.patchSetId, entry.index, 'before');
            const after = this.readBlob(current.patchSetId, entry.index, 'after');
            if (before) this.writeBlob(patchSetId, index, 'before', before);
            if (after) this.writeBlob(patchSetId, index, 'after', after);
        }
        this.persist(next);
        return next;
    }

    // Selecting a subset rebuilds the approval target: a new id, a new digest and its own blobs, so an approval can
    // never be reused for a different set of files.
    async select(set: PatchSet, paths: string[]): Promise<PatchSet> {
        const requested = validatePatchSet(set);
        // The caller's object only names the set: the stored state decides whether it can still be selected.
        const current = this.read(requested.patchSetId);
        if (current.digest !== requested.digest)
            throw deny('patch-rejected', 'Patch set changed since it was read');
        if (current.state !== 'proposed') throw deny('patch-rejected', `Patch set is not proposed: ${current.state}`);
        if (!Array.isArray(paths) || !paths.length) throw deny('patch-rejected', 'Select at least one patch entry');
        const wanted = new Set(paths);
        const chosen = current.entries.filter(entry => wanted.has(entry.path));
        if (chosen.length !== wanted.size) throw deny('patch-rejected', 'Selection names an unknown patch entry');
        const next = this.rebuild(current, chosen, 'proposed');
        this.transition(current, 'superseded');
        return next;
    }

    // After a partial apply the remainder is offered as a fresh proposal; the approval that produced the partial run
    // is never reusable, and nothing is applied without a new approval.
    async replan(patchSetId: string): Promise<PatchSet> {
        const current = this.read(patchSetId);
        const journal = this.readJournal(patchSetId, current);
        this.assertFresh(current);
        // The same predicate the lock and the garbage collector use: the remainder is offerable exactly when those two
        // keep the root and the copy.
        if (!this.canReplan(current, journal, this.snapshot().successors))
            throw deny('patch-rejected', `Patch set cannot be replanned: ${patchSetId}`);
        const applied = new Set(journal!.entries.filter(entry => entry.state === 'applied').map(entry => entry.index));
        const pending = current.entries.filter(entry => !applied.has(entry.index));
        const next = this.rebuild(current, pending, 'proposed');
        this.transition(current, 'superseded');
        return next;
    }

    // The approval is bound to the data that was frozen: it is re-read, its digest recomputed, and every blob checked
    // before the state moves to approved. Nothing in this path reads the copy again.
    async approve(set: PatchSet): Promise<PatchSet> {
        const requested = validatePatchSet(set);
        const current = this.read(requested.patchSetId);
        if (current.digest !== requested.digest || patchDigest(current) !== current.digest)
            throw deny('patch-rejected', 'Patch set digest does not match the stored data');
        if (current.state !== 'proposed') throw deny('patch-rejected', `Patch set is not proposed: ${current.state}`);
        this.assertFresh(current);
        if (!current.selected.length) throw deny('patch-rejected', 'Patch set has no selected entries');
        for (const entry of current.entries) {
            if (entry.beforeHash !== null && entry.beforeHash === entry.afterHash && entry.beforeMode === entry.afterMode)
                throw deny('patch-rejected', `Patch entry is a no-op: ${entry.path}`);
            const before = this.readBlob(current.patchSetId, entry.index, 'before');
            const after = this.readBlob(current.patchSetId, entry.index, 'after');
            if (!before && entry.beforeHash !== null) throw deny('patch-rejected', `Patch backup is missing: ${entry.path}`);
            if (!after && entry.afterHash !== null) throw deny('patch-rejected', `Patch content is missing: ${entry.path}`);
            if (before && sha256(before) !== entry.beforeHash) throw deny('patch-rejected', `Patch backup is corrupt: ${entry.path}`);
            if (after && sha256(after) !== entry.afterHash) throw deny('patch-rejected', `Patch content is corrupt: ${entry.path}`);
        }
        // The approval is persisted first. Superseding the competing proposals before it would retire them even when the
        // approval itself then fails, leaving no approvable proposal for the root.
        const approved = this.transition(current, 'approved', {}, {
            type: 'patch-approve', taskId: current.taskId, digest: current.digest, state: 'approved',
            paths: current.entries.slice(0, 16).map(entry => entry.path),
        });
        // A proposal still waiting on this root can no longer be approved now that this set is, so it is retired here.
        this.supersedeProposed(value => value.root === current.root, current.patchSetId);
        return approved;
    }

    private withRootQueue<T>(root: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.queues.get(root) ?? Promise.resolve();
        const run = previous.then(operation, operation);
        const tracked = run.catch(() => undefined);
        this.queues.set(root, tracked);
        void tracked.finally(() => { if (this.queues.get(root) === tracked) this.queues.delete(root); });
        return run;
    }

    // A patch applies to files through their parent directories, so a lock on the target root alone cannot serialize
    // /work with /work/sub. Every ancestor is locked too, in a stable order. The names depend on the root alone: two
    // processes with different write ceilings must still meet on the same lock.
    private lockNames(root: string): string[] {
        const names = new Set<string>([patchLockName(root)]);
        for (let current = root, parent = dirname(root); parent !== current && parent !== '/'; current = parent, parent = dirname(parent))
            names.add(patchLockName(parent));
        return [...names].sort();
    }

    private async acquireLock(name: string, root: string): Promise<{ name: string; token: string }> {
        const deadline = Date.now() + this.lockTimeoutMs;
        const token = randomBytes(8).toString('hex');
        const payload = JSON.stringify({ ...ownIdentity(), root, token, at: Date.now() });
        for (;;) {
            const temporary = temporaryName();
            let fd: number | undefined;
            try {
                fd = this.state.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
                writeSync(fd, payload);
                fsyncSync(fd);
                closeSync(fd);
                fd = undefined;
                // link(2) publishes the complete payload atomically: a reader never sees a half-written or empty lock.
                this.state.link(temporary, name);
                this.state.unlink(temporary);
                return { name, token };
            } catch (error) {
                if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
                try { this.state.unlink(temporary); } catch { /* not created */ }
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                    throw deny('journal-unavailable', `Cannot lock the patch target: ${(error as Error).message}`, { cause: error });
                if (Date.now() >= deadline)
                    throw deny('patch-locked', `Patch lock is held by ${this.lockOwner(name)}. Remove ${join(this.directory, name)} only after confirming that its owner is gone.`);
                await new Promise(resolvePromise => setTimeout(resolvePromise, this.lockRetryMs));
            }
        }
    }

    private releaseLock(lock: { name: string; token: string }): void {
        // Only the lock this call created is removed: the token proves the file was not replaced in the meantime.
        try {
            const current = JSON.parse(this.state.read(lock.name)) as { token?: unknown };
            if (current.token === lock.token) this.state.unlink(lock.name);
        } catch { /* a vanished or replaced lock is left for recover() */ }
    }

    private async withApplyLock<T>(root: string, operation: (name: string) => Promise<T>): Promise<T> {
        const names = this.lockNames(root);
        const acquired: { name: string; token: string }[] = [];
        try {
            for (const name of names) acquired.push(await this.acquireLock(name, root));
            return await operation(patchLockName(root));
        } finally {
            for (const lock of [...acquired].reverse()) this.releaseLock(lock);
        }
    }

    private lockOwner(name: string): string {
        try { return String((JSON.parse(this.state.read(name)) as { pid?: unknown }).pid ?? 'unknown'); }
        catch { return 'unknown'; }
    }

    async apply(approval: { patchSetId: string; digest: string }, options: ApplyOptions = {}): Promise<ApplyReport> {
        if (!approval || typeof approval.patchSetId !== 'string' || typeof approval.digest !== 'string')
            throw deny('patch-rejected', 'Invalid patch approval');
        const stored = this.read(approval.patchSetId);
        if (stored.digest !== approval.digest || patchDigest(stored) !== stored.digest)
            throw deny('patch-rejected', 'Patch approval digest does not match the stored data');
        if (stored.state !== 'approved') throw deny('patch-rejected', `Patch set is not approved: ${stored.state}`);
        if (!isTaskId(stored.taskId)) throw deny('patch-rejected', 'Patch set has no owning task');
        this.assertFresh(stored);
        if (this.applying.has(stored.patchSetId)) throw deny('patch-locked', `Patch set is already being applied: ${stored.patchSetId}`);
        if (this.readJournal(stored.patchSetId, stored))
            throw deny('patch-rejected', `Patch set has a journal; run recoverPatches() before applying: ${stored.patchSetId}`);
        this.applying.add(stored.patchSetId);
        const run = this.withRootQueue(stored.root, () => this.withApplyLock(stored.root, () => this.applyLocked(stored, options)));
        const tracked = run.catch(() => undefined);
        this.inflight.add(tracked);
        try {
            return await run;
        } finally {
            this.applying.delete(stored.patchSetId);
            void tracked.finally(() => this.inflight.delete(tracked));
        }
    }

    // Used by the runtime after aborting a task's patch sets: the abort is queued behind any apply for the same root,
    // and this waits until those queues have drained so the caller never returns while a write is still in flight.
    async drain(): Promise<void> {
        while (this.inflight.size) await Promise.allSettled([...this.inflight]);
    }

    private async applyLocked(set: PatchSet, options: ApplyOptions): Promise<ApplyReport> {
        const current = this.read(set.patchSetId);
        if (current.state !== 'approved' || current.digest !== set.digest || patchDigest(current) !== current.digest)
            throw deny('patch-rejected', `Patch set changed while it waited for the lock: ${set.patchSetId}`);
        this.assertFresh(current);
        if (options.assertRunnable) await options.assertRunnable();
        let manifest: CopyManifest;
        let openedRoot: OpenedRoot | undefined;
        try {
            manifest = this.workspace.readManifest(current.copyId);
            if (manifest.copyId !== current.copyId || manifest.taskId !== current.taskId || manifest.sourceRoot !== current.root ||
                manifest.sourceDev !== current.rootDev || manifest.sourceIno !== current.rootIno ||
                manifest.policyVersion !== current.policyVersion || manifest.expiresAt !== current.expiresAt)
                throw deny('patch-rejected', `Patch set does not match its copy manifest: ${current.patchSetId}`);
            // One descriptor is opened for both the source verification and the whole apply. Its identity comes from the
            // set, not from a manifest whose copy may already have been released.
            openedRoot = openVerifiedRoot(current.root, { dev: current.rootDev, ino: current.rootIno }, 'Patch root');
            this.workspace.verifySource(manifest, current.selected.map(index => current.entries[index]!.path), openedRoot);
        } catch (error) {
            if (openedRoot !== undefined) { try { openedRoot.close(); } catch { /* not opened */ } }
            // The original error is what the caller must see: an unreadable journal must not replace it.
            const code = error instanceof CapabilityDenied ? error.code : 'patch-stale';
            this.transitionQuietly(current, permanentFailure(code) ? 'retired' : 'stopped', {
                type: 'patch-apply', taskId: current.taskId, digest: current.digest, state: 'aborted', reason: code,
            });
            throw error;
        }
        const rootFd = openedRoot.fd;
        const rootDev = openedRoot.dev;
        try {
            // The audit must be writable before the first file changes; otherwise the change would be invisible to the log.
            try {
                this.audit.append({
                    type: 'patch-apply', taskId: current.taskId, digest: current.digest, state: 'applying',
                    paths: current.selected.map(index => current.entries[index]!.path).slice(0, 16),
                });
            } catch (error) {
                this.transitionQuietly(current, 'stopped', {
                    type: 'patch-apply', taskId: current.taskId, digest: current.digest, state: 'aborted', reason: 'audit-unavailable',
                });
                throw auditFailure(error);
            }
            const running = this.transition(current, 'applying');
            const journal: JournalDocument = {
                version: 1, patchSetId: running.patchSetId, digest: running.digest, root: running.root, taskId: running.taskId,
                phase: 'applying', auditPending: true, startedAt: this.now(),
                entries: running.selected.map(index => {
                    const entry = running.entries[index]!;
                    return { index, path: entry.path, kind: entry.kind, state: 'pending' as const };
                }),
            };
            this.persistJournal(journal, running);
            const applied: number[] = [];
            const failed: ApplyReport['failed'] = [];
            for (const slot of journal.entries) {
                const entry = running.entries[slot.index]!;
                try {
                    this.applyEntry(running, entry, rootFd, rootDev);
                    applied.push(entry.index);
                } catch (error) {
                    // A journal write that fails after the rename leaves the slot as staged; recover() reconciles it by
                    // hash instead of this call pretending the entry failed.
                    if (error instanceof CapabilityDenied && error.code === 'journal-unavailable') throw error;
                    const code = error instanceof CapabilityDenied ? error.code : 'journal-unavailable';
                    failed.push({ index: entry.index, code, message: (error as Error).message });
                    this.markEntry(running, entry.index, 'failed', code);
                    break;
                }
            }
            // The per-entry states live in the persisted journal; the local copy is only a starting point, so the final
            // update reloads it instead of overwriting the states written by markEntry().
            const finalJournal = this.readJournal(running.patchSetId, running) ?? journal;
            finalJournal.phase = phaseFor(applied.length, finalJournal.entries.length);
            finalJournal.finishedAt = this.now();
            finalJournal.auditPending = true;
            this.persistJournal(finalJournal, running);
            const state = settledState(finalJournal);
            // The outcome is already durable in the journal. transition() writes the audit line before the set state, so
            // a missing line cannot be reported as success; auditPending stays set and recover() re-sends it.
            const settled = this.transition(running, state, {}, {
                type: 'patch-apply', taskId: running.taskId, digest: running.digest, state: finalJournal.phase,
                ...(failed.length ? { reason: failed[0]!.code } : {}),
                paths: running.selected.map(index => running.entries[index]!.path).slice(0, 16),
            });
            finalJournal.auditPending = false;
            this.persistJournal(finalJournal, settled);
            return { patchSetId: settled.patchSetId, state, applied, failed };
        } finally { openedRoot.close(); }
    }

    private markEntry(set: PatchSet, index: number, state: JournalEntryState, error?: string): void {
        const journal = this.readJournal(set.patchSetId, set);
        if (!journal) throw deny('journal-unavailable', `Patch journal disappeared: ${set.patchSetId}`);
        const slot = journal.entries.find(entry => entry.index === index);
        if (!slot) throw deny('journal-unavailable', `Patch journal lost an entry: ${index}`);
        slot.state = state;
        if (error) slot.error = error;
        else delete slot.error;
        this.persistJournal(journal, set);
    }

    // Every entry is checked against the policy this manager was constructed with, which is the session policy for the
    // whole runtime; the apply lock, the approved policy version and the beforeHash check are what detect a change that
    // happened since approval. A refusal stops the remaining entries and keeps the partial state visible.
    private applyEntry(set: PatchSet, entry: PatchEntry, rootFd: number, rootDev: number): void {
        const target = resolve(set.root, entry.path);
        if (!within(target, set.root) || target === set.root) throw deny('patch-rejected', `Patch path escapes its root: ${entry.path}`);
        const denial = writeDenialReason(target, this.policy);
        if (denial) throw deny('policy-ceiling', `Patch target is refused by the session policy: ${entry.path}`);
        if (!writeCeilingRoots(this.policy).some(root => within(target, root)))
            throw deny('policy-ceiling', `Patch target is outside the session write ceiling: ${entry.path}`);
        const parentFd = openParentAt(rootFd, relativeDir(entry.path), rootDev, 'patch-stale', `Patch target parent: ${entry.path}`);
        const name = basename(target);
        try {
            // The parent must still be the directory the approval saw. A rename can put a different tree at the same
            // name (a .git hooks directory behind a normal-looking path), and no path string would show it.
            const parentStats = fstatSync(parentFd);
            if (parentStats.dev !== entry.parentDev || parentStats.ino !== entry.parentIno)
                throw deny('patch-stale', `Patch target parent was replaced after the approval: ${entry.path}`);
            if (entry.kind === 'add') {
                if (this.existsAt(parentFd, name)) throw deny('patch-stale', `Patch target already exists: ${entry.path}`);
            } else {
                const current = this.readTarget(parentFd, name, entry);
                if (sha256(current) !== entry.beforeHash) throw deny('patch-stale', `Original changed after the approval: ${entry.path}`);
            }
            if (entry.kind === 'delete') {
                this.markEntry(set, entry.index, 'staged');
                try { unlinkSync(`/proc/self/fd/${parentFd}/${name}`); }
                catch (error) { throw new CapabilityDenied('journal-unavailable', `Delete result is unknown: ${(error as Error).message}`, { cause: error }); }
                // Past this point the original may be gone: every failure is reported as an unknown result, so the
                // call never claims the entry failed while the file may already be removed.
                try { this.fsyncDirectory(parentFd); } catch (error) { throw new CapabilityDenied('journal-unavailable', `Delete fsync failed: ${(error as Error).message}`, { cause: error }); }
                try { this.markEntry(set, entry.index, 'applied'); } catch (error) { throw new CapabilityDenied('journal-unavailable', `Journal write failed after delete: ${(error as Error).message}`, { cause: error }); }
                return;
            }
            const after = this.readBlob(set.patchSetId, entry.index, 'after');
            if (!after || sha256(after) !== entry.afterHash) throw deny('patch-rejected', `Patch content is missing or corrupt: ${entry.path}`);
            if (entry.afterMode === null) throw deny('patch-rejected', `Patch entry has no target mode: ${entry.path}`);
            const temporary = targetTemporaryName(set, entry);
            let created = false;
            try {
                let fd: number;
                // A name that is already taken was put there by somebody else since the approval: the target directory is
                // no longer the one that was approved.
                try { fd = openSync(`/proc/self/fd/${parentFd}/${temporary}`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600); }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw deny('patch-stale', `Patch temporary already exists: ${entry.path}`, { cause: error });
                    throw error;
                }
                created = true;
                try {
                    let offset = 0;
                    while (offset < after.length) {
                        const written = writeSync(fd, after, offset, after.length - offset);
                        if (!written) throw new Error('Patch write was incomplete');
                        offset += written;
                    }
                    // The mode must be part of what fsync makes durable, otherwise a crash can apply the bytes alone.
                    fchmodSync(fd, entry.afterMode);
                    fsyncSync(fd);
                } finally { closeSync(fd); }
                this.markEntry(set, entry.index, 'staged');
                try {
                    if (entry.kind === 'add') {
                        // link(2) fails with EEXIST instead of replacing a file that appeared after the ENOENT check, so an
                        // add can never overwrite a concurrent writer.
                        try { linkSync(`/proc/self/fd/${parentFd}/${temporary}`, `/proc/self/fd/${parentFd}/${name}`); }
                        catch (error) {
                            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
                                throw deny('patch-stale', `Patch target appeared after the approval: ${entry.path}`);
                            throw new CapabilityDenied('journal-unavailable', `Add result is unknown: ${(error as Error).message}`, { cause: error });
                        }
                        unlinkSync(`/proc/self/fd/${parentFd}/${temporary}`);
                    } else {
                        renameSync(`/proc/self/fd/${parentFd}/${temporary}`, `/proc/self/fd/${parentFd}/${name}`);
                    }
                } catch (error) {
                    if (error instanceof CapabilityDenied) throw error;
                    throw new CapabilityDenied('journal-unavailable', `Rename result is unknown: ${(error as Error).message}`, { cause: error });
                }
                try { this.fsyncDirectory(parentFd); } catch (error) { throw new CapabilityDenied('journal-unavailable', `Directory fsync failed: ${(error as Error).message}`, { cause: error }); }
                try { this.markEntry(set, entry.index, 'applied'); }
                catch (error) { throw new CapabilityDenied('journal-unavailable', `Journal write failed after rename: ${(error as Error).message}`, { cause: error }); }
            } catch (error) {
                // Only the file this call created is removed: a pre-existing name (O_EXCL refused it) belongs to
                // somebody else and must stay untouched.
                if (created) { try { unlinkSync(`/proc/self/fd/${parentFd}/${temporary}`); } catch { /* renamed or linked */ } }
                throw error;
            }
        } finally { if (parentFd !== rootFd) closeSync(parentFd); }
    }

    private existsAt(parentFd: number, name: string): boolean {
        try { lstatSync(`/proc/self/fd/${parentFd}/${name}`); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    }

    private readTarget(parentFd: number, name: string, entry: PatchEntry): Buffer {
        const fd = openFileAt(parentFd, name, 'patch-stale', `Patch target: ${entry.path}`);
        try {
            const stats = fstatSync(fd);
            if (stats.nlink > 1) throw deny('patch-stale', `Patch target has multiple hard links: ${entry.path}`);
            if (entry.beforeMode === null || (Number(stats.mode) & 0o777) !== entry.beforeMode)
                throw deny('patch-stale', `Patch target mode changed: ${entry.path}`);
            return hashFd(fd, this.maxBlobBytes).data;
        } finally { closeSync(fd); }
    }

    async abortForTask(taskId: string): Promise<string[]> {
        if (!isTaskId(taskId)) throw deny('patch-rejected', 'Invalid task id');
        return this.abortWhere(value => value.owner === this.instance && value.taskId === taskId, 'task-end');
    }

    // A policy change belongs to this instance's ledger, so it ends this instance's sets and nobody else's.
    async abortOwned(reason: string): Promise<string[]> {
        return this.abortWhere(value => value.owner === this.instance, reason);
    }

    // Run once at startup. A set left by an earlier gate of this process belongs to a task the ledger has just closed,
    // and a set whose owner is proved gone belongs to a ledger nobody runs any more: neither can be applied or replanned,
    // so they are retired instead of holding their roots.
    async abortAbandoned(): Promise<string[]> {
        return this.abortWhere(value => this.mayEnd(value), 'owner-ended');
    }

    // Aborts are queued per root so they cannot overtake a running apply; the caller then drains to observe the result.
    private async abortWhere(predicate: (set: PatchSet) => boolean, reason: string): Promise<string[]> {
        const aborted: string[] = [];
        for (const patchSetId of this.setIds()) {
            // The root is read before queueing so an unreadable set is refused exactly as lockedRoots() refuses it.
            const root = this.storedSet(patchSetId).root;
            const abortedId = await this.withRootQueue(root, async () => {
                const value = this.storedSet(patchSetId);
                if (terminal(value.state) || !predicate(value)) return undefined;
                // A task end, a policy change and a rejection decide that the set will not go on: it is retired, not
                // stopped, so it can never be revived into a proposal for a task nobody is running.
                this.transition(value, 'retired', {}, {
                    type: 'patch-abort', taskId: value.taskId, digest: value.digest, state: 'retired', reason,
                    paths: value.entries.slice(0, 16).map(entry => entry.path),
                });
                return value.patchSetId;
            });
            if (abortedId) aborted.push(abortedId);
        }
        return aborted;
    }

    // An explicit rejection retires a proposal or approval without applying it. It waits behind an apply of the same
    // root (in this process and, through the apply lock, in others), so it never decides about a set mid-apply.
    async reject(patchSetId: string, reason = 'rejected'): Promise<PatchSet> {
        const root = this.read(patchSetId).root;
        return this.withRootQueue(root, () => this.withApplyLock(root, async () => {
            const current = this.read(patchSetId);
            if (terminal(current.state)) throw deny('patch-rejected', `Patch set is already terminal: ${current.state}`);
            if (current.state === 'applying') throw deny('patch-rejected', 'Patch set is applying; recover() it first');
            return this.transition(current, 'retired', {}, {
                type: 'patch-abort', taskId: current.taskId, digest: current.digest, state: 'retired', reason,
            });
        }));
    }

    // Recovery reconciles the journal with the filesystem and never re-applies an entry. It acts only on the sets this
    // process may end (its own, or a proved-dead owner's): a live instance's journal and its locks are that instance's.
    // Each root is locked while its journal is rewritten, and only a lock whose holder is proved gone is removed.
    async recover(now = this.now()): Promise<PatchRecovery[]> {
        const results: PatchRecovery[] = [];
        const removedLocks: string[] = [];
        for (const name of this.state.list()) {
            if (!lockPattern.test(name)) continue;
            let holder: ProcessIdentity | undefined;
            // A payload that cannot be read is not proof of anything, so the lock stays for a human and the set below is
            // refused by patch-locked.
            try { holder = JSON.parse(this.state.read(name)) as ProcessIdentity; }
            catch { continue; }
            if (liveness(holder) !== 'dead') continue;
            try { this.state.unlink(name); removedLocks.push(name); } catch { /* already gone */ }
        }
        for (const patchSetId of this.setIds()) {
            // Recovery stops on unreadable metadata instead of skipping it: a patch set it cannot read might still
            // hold a lock or a pending write, so pretending it is absent would fail open.
            const set = this.storedSet(patchSetId);
            if (!this.mayEnd(set)) continue;
            const journal = this.readJournal(patchSetId, set);
            if (journal && journal.phase !== 'applying') {
                // The journal is authoritative for the outcome; a set that still says applying after the journal was
                // finalised is corrected here. A terminal set keeps its state: reviving a retired set would lock its root
                // again.
                const settled = settledState(journal);
                if (!terminal(set.state) && set.state !== settled) this.transition(set, settled);
                if (journal.auditPending) this.flushAudit(journal, set);
                this.removeJournalTemps(set, journal);
                continue;
            }
            if (!journal && set.state !== 'applying') continue;
            let recovery: PatchRecovery | undefined;
            try {
                recovery = await this.withRootQueue(set.root, () => this.withApplyLock(set.root, async () => this.reconcileLocked(patchSetId, now, removedLocks)));
            } catch (error) {
                // A lock that is still held belongs to a process that is not proved gone: its apply is not ours to judge.
                if (error instanceof CapabilityDenied && error.code === 'patch-locked') continue;
                throw error;
            }
            if (recovery) results.push(recovery);
        }
        this.removeOrphanBlobs();
        return results;
    }

    // Everything is read again under the lock: what was seen before it was taken may have been finished since.
    private reconcileLocked(patchSetId: string, now: number, removedLocks: string[]): PatchRecovery | undefined {
        const set = this.storedSet(patchSetId);
        const journal = this.readJournal(patchSetId, set);
        if (!journal) {
            // The apply stopped between marking the set applying and writing its journal, so nothing was written.
            if (set.state === 'applying') this.transition(set, 'stopped', {}, {
                type: 'patch-abort', taskId: set.taskId, digest: set.digest, state: 'aborted', reason: 'journal-missing',
            });
            return undefined;
        }
        if (journal.phase !== 'applying') return undefined;
        return this.reconcileApplying(set, journal, now, removedLocks);
    }

    private reconcileApplying(set: PatchSet, journal: JournalDocument, now: number, removedLocks: string[]): PatchRecovery {
        const applied: number[] = [];
        const pending: number[] = [];
        const removedTemps: string[] = [];
        // Recovery reads and removes files only below the root this set approved. The identity is the set's own, not the
        // copy manifest's: a copy may be released while its journal is still being recovered, and a manifest that is
        // gone must not turn "applied" into "pending".
        let root: OpenedRoot | undefined;
        try { root = openVerifiedRoot(set.root, { dev: set.rootDev, ino: set.rootIno }, 'Patch root'); }
        catch { root = undefined; }
        // A slot whose result cannot be read is neither landed nor pending: the journal keeps what it recorded (staged)
        // and the phase stays applying, so a later pass or a human sees the unknown outcome instead of a guess. A root
        // that is simply gone is different: nothing below it can have landed, so every slot is decided as pending.
        let undecided = false;
        if (root === undefined) {
            let present = true;
            try { lstatSync(set.root); } catch { present = false; }
            if (present) undecided = true;
            else for (const slot of journal.entries) pending.push(slot.index);
        }
        if (root !== undefined) {
            try {
                for (const slot of journal.entries) {
                    const entry = set.entries[slot.index]!;
                    try {
                        const parentFd = openParentAt(root.fd, relativeDir(entry.path), root.dev, 'patch-stale', `Patch target parent: ${entry.path}`);
                        try {
                            const temporary = targetTemporaryName(set, entry);
                            if (this.tempMatches(parentFd, temporary, entry)) {
                                unlinkSync(`/proc/self/fd/${parentFd}/${temporary}`);
                                removedTemps.push(temporary);
                            }
                            if (slot.state === 'applied' || this.reachedTarget(parentFd, entry, slot.state, set)) applied.push(entry.index);
                            else pending.push(entry.index);
                        } finally { if (parentFd !== root.fd) closeSync(parentFd); }
                    } catch (error) {
                        // A missing parent or a stale target proves the entry did not land; anything else leaves the slot
                        // as it was and keeps the whole journal undecided.
                        if (error instanceof CapabilityDenied && error.code === 'patch-stale') { pending.push(entry.index); continue; }
                        undecided = true;
                    }
                }
            } finally { root.close(); }
        }
        if (undecided) return { patchSetId: set.patchSetId, state: 'applying', applied, pending, removedTemps, removedLocks };
        journal.phase = phaseFor(applied.length, journal.entries.length);
        journal.finishedAt = now;
        // Every slot recovery judged is written back with that judgement: the journal is the one truth about what landed,
        // so a slot that reached its target cannot stay 'staged' and be offered by replan() later.
        for (const slot of journal.entries) {
            if (applied.includes(slot.index)) slot.state = 'applied';
            else if (slot.state !== 'failed') slot.state = 'pending';
        }
        journal.auditPending = true;
        this.persistJournal(journal, set);
        const state = settledState(journal);
        if (!terminal(set.state) && set.state !== state) this.transition(set, state);
        this.flushAudit(journal, set, `${applied.length} applied, ${pending.length} pending`);
        return { patchSetId: set.patchSetId, state, applied, pending, removedTemps, removedLocks };
    }

    // Once a journal is terminal nothing retries its temporaries, so recovery removes any whose content matches the
    // approved payload.
    private removeJournalTemps(set: PatchSet, journal: JournalDocument): void {
        let root: OpenedRoot;
        try { root = openVerifiedRoot(set.root, { dev: set.rootDev, ino: set.rootIno }, 'Patch root'); }
        catch { return; }
        try {
            for (const slot of journal.entries) {
                const entry = set.entries[slot.index]!;
                try {
                    const parentFd = openParentAt(root.fd, relativeDir(entry.path), root.dev, 'patch-stale', `Patch target parent: ${entry.path}`);
                    try {
                        const temporary = targetTemporaryName(set, entry);
                        if (this.tempMatches(parentFd, temporary, entry)) unlinkSync(`/proc/self/fd/${parentFd}/${temporary}`);
                    } finally { if (parentFd !== root.fd) closeSync(parentFd); }
                } catch { /* the target tree is gone, so nothing is left to remove */ }
            }
        } finally { root.close(); }
    }

    private tempMatches(parentFd: number, name: string, entry: PatchEntry): boolean {
        if (!this.existsAt(parentFd, name)) return false;
        try {
            const fd = openFileAt(parentFd, name, 'patch-stale', 'Patch temporary');
            try { return sha256(hashFd(fd, this.maxBlobBytes).data) === entry.afterHash; } finally { closeSync(fd); }
        } catch { return false; }
    }

    // Applied means both the content and the mode reached the approved value; a mode-only change would otherwise be
    // reported as applied when only its bytes match. A delete counts only from `staged` with its backup recorded.
    private reachedTarget(parentFd: number, entry: PatchEntry, slotState: JournalEntryState, set: PatchSet): boolean {
        // A removed target is only a landed delete when the journal had already staged it together with its backup;
        // anything else (a replaced target, a symlink) is not evidence that the entry landed.
        if (!this.existsAt(parentFd, basename(entry.path)))
            return entry.kind === 'delete' && slotState === 'staged' && entry.beforeHash !== null &&
                this.readBlob(set.patchSetId, entry.index, 'before') !== undefined;
        try {
            const fd = openFileAt(parentFd, basename(entry.path), 'patch-stale', `Patch target: ${entry.path}`);
            try {
                const stats = fstatSync(fd);
                if (entry.afterHash === null || entry.afterMode === null) return false;
                if ((Number(stats.mode) & 0o777) !== entry.afterMode) return false;
                return sha256(hashFd(fd, this.maxBlobBytes).data) === entry.afterHash;
            } finally { closeSync(fd); }
        } catch { return false; }
    }

    private flushAudit(journal: JournalDocument, set: PatchSet, reason?: string): void {
        try {
            this.audit.append({
                type: 'patch-recover', taskId: set.taskId, digest: set.digest, state: journal.phase,
                ...(reason ? { reason } : {}),
                paths: set.selected.map(index => set.entries[index]!.path).slice(0, 16),
            });
            journal.auditPending = false;
            this.persistJournal(journal, set);
        } catch (error) {
            throw auditFailure(error);
        }
    }

    // A terminal set is kept for its retention so a human can still read what it did, and its blobs are kept with it.
    // After that both are removed here: nothing else in the process ever deletes patch state, and each set can hold up to
    // 64 MiB of before/after content.
    async collectGarbage(now = this.now()): Promise<{ sets: string[]; blobs: number }> {
        const removed: string[] = [];
        let blobs = 0;
        const blobNames = this.state.list().filter(name => /^patch-[0-9a-f]{16}-\d+\.(before|after)$/.test(name));
        for (const patchSetId of this.setIds()) {
            const set = this.storedSet(patchSetId);
            // Only states that can never change again are candidates; a stopped or partial set may still be replanned,
            // and a set in flight is not garbage.
            if (set.state !== 'applied' && set.state !== 'retired' && set.state !== 'superseded') continue;
            if (set.expiresAt + this.retentionMs > now) continue;
            try { this.state.unlink(journalName(patchSetId)); } catch { /* no journal */ }
            const prefix = `${patchSetId}-`;
            for (const blob of blobNames) {
                if (!blob.startsWith(prefix)) continue;
                try { this.state.unlink(blob); blobs += 1; } catch { /* already gone */ }
            }
            try { this.state.unlink(patchName(patchSetId)); removed.push(patchSetId); } catch { /* already gone */ }
        }
        this.removeOrphanBlobs();
        if (removed.length) this.audit.append({ type: 'patch-recover', reason: `collected: ${removed.length} sets, ${blobs} blobs` });
        return { sets: removed, blobs };
    }

    private removeOrphanBlobs(): void {
        const known = new Set(this.setIds());
        for (const name of this.state.list()) {
            const match = name.match(/^(patch-[0-9a-f]{16})-\d+\.(before|after)$/);
            if (!match || known.has(match[1]!)) continue;
            try { this.state.unlink(name); } catch { /* already gone */ }
        }
    }
}

const patchSetKeys = ['version', 'patchSetId', 'copyId', 'root', 'owner', 'rootDev', 'rootIno', 'policyVersion', 'taskId', 'createdAt', 'expiresAt', 'state', 'entries', 'selected', 'replannedFrom', 'digest'];
const patchEntryKeys = ['index', 'path', 'kind', 'beforeMode', 'afterMode', 'beforeHash', 'afterHash', 'beforeBytes', 'afterBytes', 'parentDev', 'parentIno'];

export function validatePatchSet(value: unknown): PatchSet {
    const record = ownRecord(value);
    if (!record) throw deny('patch-rejected', 'Invalid patch set');
    const keys = Object.keys(record);
    if (keys.some(key => !patchSetKeys.includes(key)) || patchSetKeys.some(key => key !== 'replannedFrom' && !keys.includes(key)))
        throw deny('patch-rejected', 'Invalid patch set: unexpected fields');
    if (record.version !== 1 || typeof record.patchSetId !== 'string' || !patchIdPattern.test(record.patchSetId))
        throw deny('patch-rejected', 'Invalid patch set id');
    if (typeof record.copyId !== 'string' || typeof record.root !== 'string' || typeof record.taskId !== 'string' || !isTaskId(record.taskId) ||
        typeof record.owner !== 'string' || !instanceIdPattern.test(record.owner))
        throw deny('patch-rejected', 'Invalid patch set identity');
    for (const key of ['rootDev', 'rootIno'] as const)
        if (!Number.isSafeInteger(record[key]) || (record[key] as number) < 0)
            throw deny('patch-rejected', `Invalid patch set ${key}`);
    if (record.replannedFrom !== undefined && (typeof record.replannedFrom !== 'string' || !patchIdPattern.test(record.replannedFrom) || record.replannedFrom === record.patchSetId))
        throw deny('patch-rejected', 'Invalid patch set predecessor');
    if (!Number.isSafeInteger(record.policyVersion) || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) ||
        (record.expiresAt as number) <= (record.createdAt as number))
        throw deny('patch-rejected', 'Invalid patch set bounds');
    if (!['proposed', 'approved', 'applying', 'applied', 'partial', 'stopped', 'retired', 'superseded'].includes(String(record.state)))
        throw deny('patch-rejected', 'Invalid patch set state');
    if (!Array.isArray(record.entries) || (record.entries as unknown[]).length > entryLimit) throw deny('patch-rejected', 'Invalid patch entries');
    const entries: PatchEntry[] = [];
    for (const raw of record.entries as unknown[]) {
        const entry = ownRecord(raw);
        if (!entry) throw deny('patch-rejected', 'Invalid patch entry');
        const entryNames = Object.keys(entry);
        if (entryNames.some(key => !patchEntryKeys.includes(key)) || patchEntryKeys.some(key => !entryNames.includes(key)))
            throw deny('patch-rejected', 'Invalid patch entry fields');
        for (const key of ['parentDev', 'parentIno'] as const)
            if (!Number.isSafeInteger(entry[key]) || (entry[key] as number) < 0)
                throw deny('patch-rejected', `Invalid patch entry ${key}`);
        if (!Number.isSafeInteger(entry.index) || entry.index !== entries.length) throw deny('patch-rejected', 'Invalid patch entry index');
        validateRelativePath(entry.path, 'patch-rejected', 'Invalid patch entry path');
        if (!['add', 'modify', 'delete'].includes(String(entry.kind))) throw deny('patch-rejected', 'Invalid patch entry kind');
        for (const key of ['beforeMode', 'afterMode'] as const) {
            if (entry[key] !== null && (!Number.isSafeInteger(entry[key]) || (entry[key] as number) < 0 || (entry[key] as number) > 0o777))
                throw deny('patch-rejected', `Invalid patch entry ${key}`);
        }
        for (const key of ['beforeHash', 'afterHash'] as const)
            if (entry[key] !== null && (typeof entry[key] !== 'string' || !hashPattern.test(entry[key] as string)))
                throw deny('patch-rejected', `Invalid patch entry ${key}`);
        for (const key of ['beforeBytes', 'afterBytes'] as const)
            if (!Number.isSafeInteger(entry[key]) || (entry[key] as number) < 0) throw deny('patch-rejected', `Invalid patch entry ${key}`);
        if (entry.kind === 'add' && (entry.beforeHash !== null || entry.beforeBytes !== 0 || entry.beforeMode !== null)) throw deny('patch-rejected', 'Invalid added entry');
        if (entry.kind === 'delete' && (entry.afterHash !== null || entry.afterBytes !== 0 || entry.afterMode !== null)) throw deny('patch-rejected', 'Invalid deleted entry');
        if (entry.kind === 'modify' && (entry.beforeHash === null || entry.afterHash === null || entry.beforeMode === null || entry.afterMode === null))
            throw deny('patch-rejected', 'Invalid modified entry');
        entries.push(entry as unknown as PatchEntry);
    }
    for (let index = 1; index < entries.length; index++) {
        if (compareBytes(entries[index - 1]!.path, entries[index]!.path) >= 0) throw deny('patch-rejected', 'Patch entries must be sorted and unique');
    }
    const selected = record.selected;
    if (!Array.isArray(selected) || selected.length > entries.length
        || (selected as unknown[]).some((value: unknown) => !Number.isSafeInteger(value) || (value as number) < 0 || (value as number) >= entries.length))
        throw deny('patch-rejected', 'Invalid patch selection');
    const set = { ...record, entries } as unknown as PatchSet;
    if (typeof record.digest !== 'string' || record.digest !== patchDigest(set))
        throw deny('patch-rejected', 'Patch set digest does not match its contents');
    return set;
}

const journalKeys = ['version', 'patchSetId', 'digest', 'root', 'taskId', 'phase', 'auditPending', 'startedAt', 'finishedAt', 'entries'];
const journalEntryKeys = ['index', 'path', 'kind', 'state', 'error'];
const journalEntryRequired = ['index', 'path', 'kind', 'state'];

export function validateJournal(value: unknown, set?: PatchSet): JournalDocument {
    const record = ownRecord(value);
    if (!record) throw deny('journal-unavailable', 'Invalid patch journal');
    if (Object.keys(record).some(key => !journalKeys.includes(key)))
        throw deny('journal-unavailable', 'Invalid patch journal: unexpected fields');
    if (record.version !== 1 || typeof record.patchSetId !== 'string' || !patchIdPattern.test(record.patchSetId) ||
        typeof record.digest !== 'string' || typeof record.root !== 'string' || typeof record.taskId !== 'string' ||
        !['applying', 'applied', 'partial', 'aborted'].includes(String(record.phase)) || !Array.isArray(record.entries) ||
        typeof record.auditPending !== 'boolean')
        throw deny('journal-unavailable', 'Invalid patch journal');
    const entries: JournalDocument['entries'] = [];
    for (const raw of record.entries as unknown[]) {
        const entry = ownRecord(raw);
        if (!entry) throw deny('journal-unavailable', 'Invalid journal entry');
        const entryNames = Object.keys(entry);
        if (entryNames.some(key => !journalEntryKeys.includes(key)) || journalEntryRequired.some(key => !entryNames.includes(key)))
            throw deny('journal-unavailable', 'Invalid journal entry');
        if (!Number.isSafeInteger(entry.index) || !['add', 'modify', 'delete'].includes(String(entry.kind)) ||
            !['pending', 'staged', 'applied', 'failed'].includes(String(entry.state)))
            throw deny('journal-unavailable', 'Invalid journal entry');
        const path = validateRelativePath(entry.path, 'journal-unavailable', 'Invalid journal entry path');
        entries.push({
            index: entry.index as number, path, kind: entry.kind as PatchKind,
            state: entry.state as JournalEntryState, ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
        });
    }
    for (let index = 1; index < entries.length; index++) {
        if ((entries[index]!.index as number) <= (entries[index - 1]!.index as number))
            throw deny('journal-unavailable', 'Patch journal entries must be unique and ordered');
    }
    const journal: JournalDocument = {
        version: 1, patchSetId: record.patchSetId, digest: record.digest, root: record.root, taskId: record.taskId,
        phase: record.phase as JournalPhase, auditPending: record.auditPending as boolean,
        ...(Number.isSafeInteger(record.startedAt) ? { startedAt: record.startedAt as number } : {}),
        ...(Number.isSafeInteger(record.finishedAt) ? { finishedAt: record.finishedAt as number } : {}),
        entries,
    };
    if (set) {
        if (journal.patchSetId !== set.patchSetId || journal.digest !== set.digest || journal.root !== set.root || journal.taskId !== set.taskId)
            throw deny('journal-unavailable', 'Patch journal does not match its patch set');
        const expected = set.selected.length;
        if (journal.entries.length !== expected)
            throw deny('journal-unavailable', 'Patch journal does not cover the selected entries');
        for (const [position, slot] of journal.entries.entries()) {
            const entry = set.entries[slot.index];
            if (!entry || entry.index !== slot.index || entry.path !== slot.path || entry.kind !== slot.kind)
                throw deny('journal-unavailable', 'Patch journal entry does not match its patch set');
            if (position !== 0 && slot.index <= journal.entries[position - 1]!.index)
                throw deny('journal-unavailable', 'Patch journal entries must be ordered');
        }
        for (const index of set.selected) {
            if (!journal.entries.some(slot => slot.index === index))
                throw deny('journal-unavailable', 'Patch journal is missing a selected entry');
        }
    }
    return journal;
}
