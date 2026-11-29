import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { assertCanonicalPath, ownRecord, isExecutionId, isTaskId, validateNormalizedCapability, CapabilityDenied, type CapabilityDenialCode, type NormalizedCapability } from './capability.ts';
import { canonicalPath, isGitMetadataPath, isNetworkMode, repositoryControlPaths, within, type NetworkMode } from './policy.ts';

export interface ProfilePath { readonly path: string; readonly literal: true }
export interface ExecutionProfile {
    readonly policyVersion: number;
    readonly digest: string;
    readonly taskId: string;
    readonly executionId: string;
    readonly cwd: string;
    readonly expiresAt: number;
    readonly maxRuntimeSeconds: number;
    readonly filesystem: {
        readonly allowRead: readonly ProfilePath[];
        readonly allowWrite: readonly ProfilePath[];
        readonly denyRead: readonly ProfilePath[];
        readonly denyWrite: readonly ProfilePath[];
    };
    readonly network: { readonly mode: 'none'; readonly allowedDomains: readonly []; readonly deniedDomains: readonly [] };
    readonly credentials: { readonly files: readonly { readonly path: string; readonly mode: 'deny' }[] };
}
export interface ExecutionProfileInput {
    capability: NormalizedCapability;
    taskId: string;
    executionId: string;
    expiresAt: number;
    systemReads: string[];
    protectedPaths: string[];
    denyRead?: string[];
}
export interface CapabilityPolicy {
    networkMode: NetworkMode;
    readOnly: string[];
    readWrite: string[];
    denyRead: string[];
    protectedPaths: string[];
    copyWriteRoot?: string;
}
export interface SandboxConfig {
    filesystem: { allowRead: ProfilePath[]; allowWrite: ProfilePath[]; denyRead: ProfilePath[]; denyWrite: ProfilePath[] };
    credentials: { files: { path: string; mode: 'deny' }[] };
    network: { allowedDomains: []; deniedDomains: [] };
}

const literal = (path: string): ProfilePath => Object.freeze({ path, literal: true as const });
const unique = (paths: readonly string[]) => [...new Set(paths)].sort();
const denied = (message: string) => new CapabilityDenied('profile-rejected', message);
const srtOwnedWrites = ['/tmp/claude', '/private/tmp/claude'];
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);

// The non-obvious part of every policy decision is which paths are host state: a deny that merely contains a grant
// still has to refuse it. Keeping that in one predicate is what stops the copy and patch modules from drifting away
// from the profile built for exec.
export function pathDenialReason(path: string, policy: CapabilityPolicy, lockedRoots?: () => readonly string[]): CapabilityDenialCode | undefined {
    if (policy.denyRead.some(deniedPath => overlaps(path, deniedPath))) return 'policy-ceiling';
    if (policy.protectedPaths.some(protectedPath => overlaps(path, protectedPath))) return 'policy-ceiling';
    if (lockedRoots && lockedRoots().some(root => overlaps(path, root))) return 'patch-locked';
    return undefined;
}

// Writing is judged by this predicate and nothing else: repository metadata first (policy.ts decides what that is), then
// the ordinary host state and locked-root check.
export function writeDenialReason(path: string, policy: CapabilityPolicy, lockedRoots?: () => readonly string[]): CapabilityDenialCode | undefined {
    if (isGitMetadataPath(path)) return 'policy-ceiling';
    return pathDenialReason(path, policy, lockedRoots);
}

// A write ceiling includes the dedicated copy root only when it was configured; reads never gain access from it.
export const readCeilingRoots = (policy: CapabilityPolicy): string[] => [...policy.readOnly, ...policy.readWrite];
export const writeCeilingRoots = (policy: CapabilityPolicy): string[] =>
    policy.copyWriteRoot ? [...policy.readWrite, policy.copyWriteRoot] : [...policy.readWrite];

function absolute(value: unknown, label: string): string {
    // A policy root is a literal path: "[slug]" or "*" name real directories and SRT treats them literally. Only
    // control characters are refused, so a real workspace is never refused for its spelling.
    if (typeof value !== 'string' || !value.length || value.length > 4096 || !isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value))
        throw denied(`Invalid ${label}: use a literal absolute path`);
    try { return canonicalPath(value); }
    catch (error) { throw denied(`Invalid ${label}: cannot resolve ${value}`); }
}

// The one re-check for the paths an entry executes with: the capability's cwd and grants, plus the host paths the run
// always receives (systemReads). buildExecutionProfile, authorize and the executor all call this, so no entry can be
// verified against a different set of paths than another, and a systemRead that was swapped between the build and the
// spawn is refused like any other path.
export function verifyCapabilityPaths(capability: NormalizedCapability, extraPaths: readonly string[] = []): void {
    assertCanonicalPath(capability.runtime.cwd, 'path-changed', 'Capability cwd');
    for (const path of capability.fs.read) assertCanonicalPath(path, 'path-changed', 'Capability path');
    for (const path of capability.fs.write) assertCanonicalPath(path, 'path-changed', 'Capability path');
    for (const path of extraPaths) assertCanonicalPath(path, 'path-changed', 'Execution path');
}

export function buildExecutionProfile(input: ExecutionProfileInput): ExecutionProfile {
    const capability = validateNormalizedCapability(input.capability);
    if (!isTaskId(input.taskId)) throw denied('Invalid task id');
    if (!isExecutionId(input.executionId)) throw denied('Invalid execution id');
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0) throw denied('Invalid capability expiry');

    const systemReads = unique(input.systemReads.map(path => absolute(path, 'systemReads')));
    for (const path of systemReads) {
        try { statSync(path); }
        catch { throw denied(`System read path does not exist: ${path}`); }
    }
    const protectedPaths = unique(input.protectedPaths.map(path => absolute(path, 'protectedPaths')));
    const extraDenies = unique((input.denyRead ?? []).map(path => absolute(path, 'denyRead')));

    // SRT re-exposes an allowRead path even when it sits under denyRead, so any overlap in either direction would
    // let the run read or modify host state. systemReads are held to the same rule.
    const hostState = unique([...protectedPaths, ...extraDenies]);
    const hostPolicy: CapabilityPolicy = {
        networkMode: 'off', readOnly: [], readWrite: [], denyRead: hostState, protectedPaths: [],
    };
    for (const path of [...systemReads, ...capability.fs.read, ...capability.fs.write, capability.runtime.cwd]) {
        if (pathDenialReason(path, hostPolicy)) throw denied(`Grant overlaps host state or denyRead: ${path}`);
    }

    verifyCapabilityPaths(capability, systemReads);

    // SRT re-exposes allowRead beneath a deny, so the root deny is the default and each grant is listed again.
    const denyRead = unique(['/', ...protectedPaths, ...extraDenies]);
    // A read-only root that contains an explicitly writable root must not deny that root as a side effect.
    const readDenies = capability.fs.read.filter(path => !capability.fs.write.some(write => within(write, path) || within(path, write)));
    const allowWrite = [...capability.fs.write];
    // A write root hands the whole tree to the run, including the git directories inside it. They are denied by the same
    // rule as the session sandbox's (policy.ts), so the two paths cannot disagree about repository metadata.
    const gitDenies = repositoryControlPaths(allowWrite);
    const denyWrite = unique([...protectedPaths, ...srtOwnedWrites, ...readDenies, ...gitDenies]);
    const allowRead = unique([...systemReads, ...capability.fs.read]);
    // denyWrite wins over allowWrite in SRT, so a write root that lands under a deny would silently lose its grant. A
    // repository-metadata deny is deliberately inside the write root, so it is the one exception.
    for (const write of allowWrite) {
        if (denyWrite.some(entry => !gitDenies.includes(entry) && overlaps(write, entry))) throw denied(`Write grant conflicts with denyWrite: ${write}`);
    }

    return Object.freeze({
        policyVersion: capability.policyVersion,
        digest: capability.digest,
        taskId: input.taskId,
        executionId: input.executionId,
        cwd: capability.runtime.cwd,
        expiresAt: input.expiresAt,
        maxRuntimeSeconds: capability.runtime.maxRuntimeSeconds,
        filesystem: Object.freeze({
            allowRead: Object.freeze(allowRead.map(literal)),
            allowWrite: Object.freeze(allowWrite.map(literal)),
            denyRead: Object.freeze(denyRead.map(literal)),
            denyWrite: Object.freeze(denyWrite.map(literal)),
        }),
        network: Object.freeze({ mode: 'none' as const, allowedDomains: Object.freeze([]) as readonly [], deniedDomains: Object.freeze([]) as readonly [] }),
        credentials: Object.freeze({ files: Object.freeze(protectedPaths.map(path => Object.freeze({ path, mode: 'deny' as const }))) }),
    });
}

function policyPaths(value: unknown, label: string): string[] {
    // The number of ceiling roots is not a capability limit: a session's roots are the bounded union of the configured
    // lists (each already capped at validation) and the fixed system roots. Only the per-capability grant list is capped.
    if (!Array.isArray(value)) throw denied(`Invalid policy ${label}: expected an array`);
    return unique(value.map(path => absolute(path, `policy ${label}`)));
}

// The host must supply the effective session ceiling and deny set. Defaults are deliberately absent: silently
// protecting only the ledger would let a capability read the session's credentials or configuration. copyWriteRoot is
// the one optional key and stays absent unless it was set.
export function normalizeCapabilityPolicy(policy: CapabilityPolicy): CapabilityPolicy {
    const record = ownRecord(policy);
    if (!record) throw denied('Missing capability policy');
    const required = ['networkMode', 'readOnly', 'readWrite', 'denyRead', 'protectedPaths'];
    const optional = ['copyWriteRoot'];
    const keys = Object.keys(record);
    for (const key of required) if (!keys.includes(key)) throw denied(`Invalid capability policy fields: ${key} is required`);
    for (const key of keys) if (!required.includes(key) && !optional.includes(key)) throw denied('Invalid capability policy fields');
    if (!isNetworkMode(record.networkMode)) throw denied('Invalid capability policy network mode');
    const readOnly = policyPaths(record.readOnly, 'readOnly');
    const readWrite = policyPaths(record.readWrite, 'readWrite');
    const denyRead = policyPaths(record.denyRead, 'denyRead');
    const protectedPaths = policyPaths(record.protectedPaths, 'protectedPaths');
    let copyWriteRoot: string | undefined;
    if (record.copyWriteRoot !== undefined) {
        // The symlink check has to happen on the spelling the caller supplied: canonicalPath() already resolved it, so
        // comparing afterwards would always succeed.
        let requested: string;
        try { requested = realpathSync(resolve(record.copyWriteRoot as string)); }
        catch { throw denied(`Invalid copyWriteRoot: not an existing directory: ${String(record.copyWriteRoot)}`); }
        if (requested !== resolve(record.copyWriteRoot as string)) throw denied(`Invalid copyWriteRoot: must not be reached through a symlink: ${String(record.copyWriteRoot)}`);
        copyWriteRoot = absolute(record.copyWriteRoot, 'copyWriteRoot');
        let copyWriteStats;
        try { copyWriteStats = statSync(copyWriteRoot); }
        catch { throw denied(`Invalid copyWriteRoot: not an existing directory: ${String(record.copyWriteRoot)}`); }
        if (!copyWriteStats.isDirectory()) throw denied(`Invalid copyWriteRoot: not a directory: ${String(record.copyWriteRoot)}`);
        if (typeof process.getuid === 'function' && copyWriteStats.uid !== process.getuid()) throw denied(`Invalid copyWriteRoot: must be owned by the current user: ${copyWriteRoot}`);
        if ((Number(copyWriteStats.mode) & 0o777) !== 0o700) throw denied(`Invalid copyWriteRoot: must have mode 0700: ${copyWriteRoot}`);
        for (const [label, roots] of [['readOnly', readOnly], ['readWrite', readWrite], ['denyRead', denyRead], ['protectedPaths', protectedPaths]] as const) {
            if (roots.some(root => overlaps(copyWriteRoot!, root))) throw denied(`Invalid copyWriteRoot: overlaps policy ${label}: ${copyWriteRoot}`);
        }
    }
    return Object.freeze({
        networkMode: record.networkMode,
        readOnly: Object.freeze(readOnly) as string[],
        readWrite: Object.freeze(readWrite) as string[],
        denyRead: Object.freeze(denyRead) as string[],
        protectedPaths: Object.freeze(protectedPaths) as string[],
        ...(copyWriteRoot ? { copyWriteRoot } : {}),
    });
}

// Rechecked before the reservation and again immediately before spawn. The capability must stay inside the session
// ceiling, and no grant (including cwd) may touch a denied or protected path in either direction. A root with an
// unapplied patch set is refused for writes, so a running capability cannot modify what a later apply will overwrite.
export interface CopyGrantScope { taskId: string; roots: () => readonly string[] }

// The dedicated copy root is writable only through an existing copy that belongs to the same task: a grant that
// names copyWriteRoot itself, or another task's copy, would let one run overwrite another run's pending write-back.
// lockedRoots applies to write grants only; reads and cwd are not affected by a pending patch set.
export function assertCapabilityWithinPolicy(capability: NormalizedCapability, policy: CapabilityPolicy,
    lockedRoots?: () => readonly string[], copyScope?: CopyGrantScope): void {
    validateNormalizedCapability(capability);
    // P2 capabilities are always net:none, which is within every session ceiling.
    const readable = readCeilingRoots(policy);
    const writable = writeCeilingRoots(policy);
    const check = (path: string, label: string, write: boolean): void => {
        const reason = write ? writeDenialReason(path, policy, lockedRoots) : pathDenialReason(path, policy);
        if (!reason) return;
        if (reason === 'patch-locked') throw new CapabilityDenied('patch-locked', `${label} overlaps a root with an unapplied patch set: ${path}`);
        throw new CapabilityDenied('policy-ceiling', `${label} overlaps the session denyRead, host state or repository metadata: ${path}`);
    };
    for (const path of capability.fs.read) {
        check(path, 'Read grant', false);
        if (!readable.some(root => within(path, root))) throw new CapabilityDenied('policy-ceiling', `Read grant is outside the session ceiling: ${path}`);
    }
    for (const path of capability.fs.write) {
        check(path, 'Write grant', true);
        const copyRoot = policy.copyWriteRoot;
        if (copyRoot && (path === copyRoot || within(path, copyRoot))) {
            const owned = copyScope && copyScope.taskId.length > 0 ? copyScope.roots() : [];
            if (!owned.some(root => within(path, root) && path !== root))
                throw new CapabilityDenied('policy-ceiling', `Write grant is not a copy owned by this task: ${path}`);
            continue;
        }
        if (!writable.some(root => within(path, root))) throw new CapabilityDenied('policy-ceiling', `Write grant is outside the session ceiling: ${path}`);
    }
    check(capability.runtime.cwd, 'cwd', false);
    if (!readable.some(root => within(capability.runtime.cwd, root)))
        throw new CapabilityDenied('policy-ceiling', `cwd is outside the session ceiling: ${capability.runtime.cwd}`);
}

export function toSandboxConfig(profile: ExecutionProfile): SandboxConfig {
    return {
        filesystem: {
            allowRead: [...profile.filesystem.allowRead],
            allowWrite: [...profile.filesystem.allowWrite],
            denyRead: [...profile.filesystem.denyRead],
            denyWrite: [...profile.filesystem.denyWrite],
        },
        credentials: { files: profile.credentials.files.map(file => ({ path: file.path, mode: 'deny' as const })) },
        network: { allowedDomains: [], deniedDomains: [] },
    };
}
