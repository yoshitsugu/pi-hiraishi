import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { canonicalPath } from './policy.ts';

export const CAPABILITY_POLICY_VERSION = 1;
export const capabilityPathLimit = 4096;
export const capabilityPathCountLimit = 64;
export const capabilityUsesLimit = 1000;
export const capabilityTtlSecondsLimit = 86400;
export const capabilityRuntimeSecondsLimit = 3600;
const taskIdPattern = /^task-[0-9a-f]{16}$/;
const executionIdPattern = /^exec-[0-9a-f]{16}$/;
// A grant path is a literal path: "[slug]" and "*" name real directories, and a file name may legitimately contain a
// format or zero-width character that pi itself resolves and opens. Only control characters are refused, because they
// are the ones that cannot travel through a single audit line and a rendered command.
const controlCharacter = /[\p{Cc}]/u;

export type CapabilityDenialCode =
    | 'invalid-capability'
    | 'unsupported-capability'
    | 'unknown-task'
    | 'task-closed'
    | 'budget-uses'
    | 'budget-runtime'
    | 'expired'
    | 'digest-mismatch'
    | 'policy-version'
    | 'clock-regression'
    | 'ledger-unavailable'
    | 'ledger-corrupt'
    | 'ledger-locked'
    | 'ledger-owned'
    | 'ledger-recovered'
    | 'policy-ceiling'
    | 'invalid-transition'
    | 'profile-rejected'
    | 'path-changed'
    | 'sandbox-failed'
    | 'spawn-failed'
    | 'audit-unavailable'
    | 'cancelled'
    | 'copy-unavailable'
    | 'copy-limit'
    | 'copy-source-changed'
    | 'copy-expired'
    | 'patch-rejected'
    | 'patch-locked'
    | 'patch-stale'
    | 'journal-unavailable';

export class CapabilityDenied extends Error {
    readonly code: CapabilityDenialCode;
    constructor(code: CapabilityDenialCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.code = code;
        this.name = 'CapabilityDenied';
    }
}

export const isTaskId = (value: unknown): value is string => typeof value === 'string' && taskIdPattern.test(value);
export const isExecutionId = (value: unknown): value is string => typeof value === 'string' && executionIdPattern.test(value);

export interface NormalizedCapability {
    policyVersion: number;
    fs: { read: string[]; write: string[] };
    net: 'none';
    secret: readonly [];
    runtime: { cwd: string; ttlSeconds: number; uses: number; maxRuntimeSeconds: number };
    digest: string;
}

interface CapabilityCore {
    policyVersion: number;
    fs: { read: string[]; write: string[] };
    net: 'none';
    secret: readonly [];
    runtime: NormalizedCapability['runtime'];
}

const deny = (code: CapabilityDenialCode, message: string, options?: ErrorOptions) => new CapabilityDenied(code, message, options);

// The single place that proves a path still resolves to itself. Every module that stores a canonical path and later
// re-checks it (grants, profile paths, authorization) uses this, so they cannot disagree about what "unchanged" means.
export function assertCanonicalPath(path: string, code: CapabilityDenialCode, label: string): void {
    let current: string;
    try { current = realpathSync(path); }
    catch (error) { throw deny(code, `${label} disappeared: ${path}`, { cause: error }); }
    if (current !== path) throw deny(code, `${label} changed: ${path}`);
}

// Objects that cross this module's boundary are copied once, into a null-prototype record, so an inherited property can
// never be read as if the caller had supplied it. Every nested lookup then sees own properties only.
export function ownRecord(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const copy: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value)) copy[key] = (value as Record<string, unknown>)[key];
    return copy;
}

export function capabilityDigest(core: CapabilityCore | NormalizedCapability): string {
    const value = {
        policyVersion: core.policyVersion,
        fs: { read: [...core.fs.read], write: [...core.fs.write] },
        net: core.net,
        secret: [...core.secret],
        runtime: {
            cwd: core.runtime.cwd,
            ttlSeconds: core.runtime.ttlSeconds,
            uses: core.runtime.uses,
            maxRuntimeSeconds: core.runtime.maxRuntimeSeconds,
        },
    };
    return 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// The identity of a ticket is exactly the access it grants: the filesystem roots, net, secret and cwd. Lifetime, its own
// use budget and the policy version are not part of it, so neither a longer ttl nor a policy change can reset the
// counter, and the per-task limit recorded for this access keeps applying. The task budget still bounds the total.
// A different access is a different ticket; that boundary is the access set itself, not the requesting tool.
export function capabilityUseKey(capability: NormalizedCapability): string {
    return 'sha256:' + createHash('sha256').update(JSON.stringify({
        fs: { read: [...capability.fs.read], write: [...capability.fs.write] },
        net: capability.net,
        secret: [...capability.secret],
        cwd: capability.runtime.cwd,
    })).digest('hex');
}

const isInteger = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

const digestPattern = /^sha256:[0-9a-f]{64}$/;
// Stored paths are checked without touching the filesystem: the grant may name a directory that has since been
// removed, but its spelling must still be exactly what canonicalPath() produced.
const storedPath = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= capabilityPathLimit && isAbsolute(value) && value !== '/' &&
    !controlCharacter.test(value) && resolve(value) === value;
const storedPathList = (value: unknown, label: string): string[] => {
    if (!Array.isArray(value) || value.length > capabilityPathCountLimit) throw deny('invalid-capability', `Invalid ${label}: expected at most ${capabilityPathCountLimit} paths`);
    for (let index = 0; index < value.length; index++) {
        const path = value[index];
        if (!storedPath(path)) throw deny('invalid-capability', `Invalid ${label}: not a canonical literal absolute path`);
        if (index > 0 && !(value[index - 1] < path)) throw deny('invalid-capability', `Invalid ${label}: paths must be unique and sorted`);
    }
    return [...value];
};

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
    const unknown = Object.keys(value).filter(key => !allowed.includes(key));
    if (unknown.length) throw deny('invalid-capability', `Invalid ${label}: unknown field ${unknown.join(', ')}`);
}

// A canonical path is resolved once and then required to exist. A path that does not exist is refused rather than
// widened to its nearest existing parent, because widening hands out more access than the request named.
function capabilityPath(value: unknown, label: string, kind: 'read' | 'write'): string {
    if (typeof value !== 'string' || !value.length || value.length > capabilityPathLimit || !isAbsolute(value) || controlCharacter.test(value))
        throw deny('invalid-capability', `Invalid ${label}: use an absolute path`);
    let canonical: string;
    try { canonical = canonicalPath(value); }
    catch (error) { throw deny('invalid-capability', `Invalid ${label}: cannot resolve ${value}`, { cause: error }); }
    if (canonical === '/') throw deny('invalid-capability', `Invalid ${label}: the filesystem root is too broad`);
    let stats;
    try { stats = statSync(canonical); }
    catch (error) { throw deny('invalid-capability', `Invalid ${label}: path does not exist: ${value}`, { cause: error }); }
    if (kind === 'write' && !stats.isDirectory()) throw deny('invalid-capability', `Invalid ${label}: a write grant must be an existing directory: ${value}`);
    if (kind === 'read' && !stats.isFile() && !stats.isDirectory())
        throw deny('invalid-capability', `Invalid ${label}: a read grant must be an existing file or directory: ${value}`);
    return canonical;
}

function pathList(value: unknown, label: string, kind: 'read' | 'write'): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > capabilityPathCountLimit)
        throw deny('invalid-capability', `Invalid ${label}: expected at most ${capabilityPathCountLimit} paths`);
    const paths = value.map(entry => capabilityPath(entry, label, kind));
    return [...new Set(paths)].sort();
}

function runtimeBounds(value: unknown): NormalizedCapability['runtime'] {
    const bounds = ownRecord(value);
    if (!bounds) throw deny('invalid-capability', 'Invalid runtime: expected an object');
    unknownKeys(bounds, ['cwd', 'ttlSeconds', 'uses', 'maxRuntimeSeconds'], 'runtime');
    if (typeof bounds.cwd !== 'string' || !isAbsolute(bounds.cwd) || bounds.cwd.length > capabilityPathLimit || controlCharacter.test(bounds.cwd))
        throw deny('invalid-capability', 'Invalid runtime.cwd: use an absolute path');
    let cwd: string;
    try { cwd = canonicalPath(bounds.cwd); }
    catch (error) { throw deny('invalid-capability', `Invalid runtime.cwd: cannot resolve ${bounds.cwd}`, { cause: error }); }
    if (cwd === '/') throw deny('invalid-capability', 'Invalid runtime.cwd: the filesystem root is too broad');
    let directory = false;
    try { directory = statSync(cwd).isDirectory(); } catch { directory = false; }
    if (!directory) throw deny('invalid-capability', `Invalid runtime.cwd: not an existing directory: ${bounds.cwd}`);
    if (!isInteger(bounds.ttlSeconds, 1, capabilityTtlSecondsLimit))
        throw deny('invalid-capability', `Invalid runtime.ttlSeconds: use 1-${capabilityTtlSecondsLimit}`);
    if (!isInteger(bounds.uses, 1, capabilityUsesLimit))
        throw deny('invalid-capability', `Invalid runtime.uses: use 1-${capabilityUsesLimit}`);
    if (!isInteger(bounds.maxRuntimeSeconds, 1, capabilityRuntimeSecondsLimit))
        throw deny('invalid-capability', `Invalid runtime.maxRuntimeSeconds: use 1-${capabilityRuntimeSecondsLimit}`);
    if (bounds.maxRuntimeSeconds > bounds.ttlSeconds)
        throw deny('invalid-capability', 'Invalid runtime: maxRuntimeSeconds cannot exceed ttlSeconds');
    return { cwd, ttlSeconds: bounds.ttlSeconds, uses: bounds.uses, maxRuntimeSeconds: bounds.maxRuntimeSeconds };
}

// Normalization is the single place that decides what a capability may contain. Every path is canonical and sorted,
// so the same request always produces the same digest, and a caller cannot smuggle extra access through spelling.
export function validateNormalizedCapability(value: unknown, expectedPolicyVersion?: number): NormalizedCapability {
    const record = ownRecord(value);
    if (!record) throw deny('invalid-capability', 'Invalid normalized capability: expected an object');
    const keys = Object.keys(record);
    const allowed = ['policyVersion', 'fs', 'net', 'secret', 'runtime', 'digest'];
    if (keys.length !== allowed.length || allowed.some(key => !keys.includes(key)))
        throw deny('invalid-capability', 'Invalid normalized capability: unexpected fields');
    if (!isInteger(record.policyVersion, 1, Number.MAX_SAFE_INTEGER)) throw deny('policy-version', 'Invalid capability policy version');
    if (expectedPolicyVersion !== undefined && record.policyVersion !== expectedPolicyVersion)
        throw deny('policy-version', `Capability policy version ${record.policyVersion} is not current (${expectedPolicyVersion})`);
    const storedFs = ownRecord(record.fs);
    if (!storedFs) throw deny('invalid-capability', 'Invalid normalized fs');
    const storedFsKeys = Object.keys(storedFs);
    if (storedFsKeys.length !== 2 || !storedFsKeys.includes('read') || !storedFsKeys.includes('write'))
        throw deny('invalid-capability', 'Invalid normalized fs: expected read and write');
    const fs = { read: storedPathList(storedFs.read, 'fs.read'), write: storedPathList(storedFs.write, 'fs.write') };
    if (record.net !== 'none') throw deny('unsupported-capability', 'Unsupported normalized capability: net must be "none"');
    if (!Array.isArray(record.secret) || record.secret.length) throw deny('unsupported-capability', 'Unsupported normalized capability: secret grants are not available');
    const runtime = ownRecord(record.runtime);
    if (!runtime) throw deny('invalid-capability', 'Invalid normalized runtime');
    const runtimeKeys = Object.keys(runtime);
    if (runtimeKeys.length !== 4 || !['cwd', 'ttlSeconds', 'uses', 'maxRuntimeSeconds'].every(key => runtimeKeys.includes(key)))
        throw deny('invalid-capability', 'Invalid normalized runtime: expected cwd, ttlSeconds, uses and maxRuntimeSeconds');
    const cwd = runtime.cwd;
    const ttlSeconds = runtime.ttlSeconds;
    const uses = runtime.uses;
    const maxRuntimeSeconds = runtime.maxRuntimeSeconds;
    if (!storedPath(cwd)) throw deny('invalid-capability', 'Invalid normalized runtime.cwd: not a canonical absolute path');
    if (!isInteger(ttlSeconds, 1, capabilityTtlSecondsLimit)) throw deny('invalid-capability', `Invalid runtime.ttlSeconds: use 1-${capabilityTtlSecondsLimit}`);
    if (!isInteger(uses, 1, capabilityUsesLimit)) throw deny('invalid-capability', `Invalid runtime.uses: use 1-${capabilityUsesLimit}`);
    if (!isInteger(maxRuntimeSeconds, 1, capabilityRuntimeSecondsLimit)) throw deny('invalid-capability', `Invalid runtime.maxRuntimeSeconds: use 1-${capabilityRuntimeSecondsLimit}`);
    if (maxRuntimeSeconds > ttlSeconds) throw deny('invalid-capability', 'Invalid runtime: maxRuntimeSeconds cannot exceed ttlSeconds');
    if (typeof record.digest !== 'string' || !digestPattern.test(record.digest)) throw deny('digest-mismatch', 'Invalid normalized capability digest');
    const core: CapabilityCore = {
        policyVersion: record.policyVersion as number,
        fs,
        net: 'none',
        secret: Object.freeze([]) as readonly [],
        runtime: {
            cwd,
            ttlSeconds,
            uses,
            maxRuntimeSeconds,
        },
    };
    if (capabilityDigest(core) !== record.digest) throw deny('digest-mismatch', 'Capability digest does not match its contents');
    return { ...core, digest: record.digest };
}

export function normalizeCapability(value: unknown, policyVersion = CAPABILITY_POLICY_VERSION): NormalizedCapability {
    if (!isInteger(policyVersion, 1, Number.MAX_SAFE_INTEGER)) throw deny('policy-version', 'Invalid capability policy version');
    const record = ownRecord(value);
    if (!record) throw deny('invalid-capability', 'Invalid capability: expected an object');
    unknownKeys(record, ['fs', 'net', 'secret', 'runtime'], 'capability');

    const requestedFs = record.fs === undefined ? undefined : ownRecord(record.fs);
    let fs: { read: string[]; write: string[] } = { read: [], write: [] };
    if (requestedFs !== undefined) {
        unknownKeys(requestedFs, ['read', 'write'], 'fs');
        fs = {
            read: pathList(requestedFs.read, 'fs.read', 'read'),
            write: pathList(requestedFs.write, 'fs.write', 'write'),
        };
    }

    const net = record.net;
    if (net !== undefined && net !== 'none')
        throw deny('unsupported-capability', 'Unsupported capability: net must be "none" in P2');
    const secret = record.secret;
    if (secret !== undefined && (!Array.isArray(secret) || secret.length))
        throw deny('unsupported-capability', 'Unsupported capability: secret grants are not available in P2');
    if (record.runtime === undefined) throw deny('invalid-capability', 'Invalid capability: runtime is required');
    const runtime = runtimeBounds(record.runtime);

    const core: CapabilityCore = { policyVersion, fs, net: 'none', secret: Object.freeze([]) as readonly [], runtime };
    return validateNormalizedCapability({ ...core, digest: capabilityDigest(core) }, policyVersion);
}
