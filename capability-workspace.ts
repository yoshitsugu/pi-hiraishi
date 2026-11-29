import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { CapabilityDenied, ownRecord, isTaskId, type CapabilityDenialCode } from './capability.ts';
import { auditFailure, type CapabilityAudit } from './capability-audit.ts';
import { normalizeCapabilityPolicy, writeDenialReason, type CapabilityPolicy } from './capability-profile.ts';
import { PrivateDirectory, readStored, writeJsonFile, type StoredResult } from './capability-state.ts';
import { instanceIdPattern, instanceOwner, liveness, newInstanceId } from './capability-proc.ts';
import { canonicalPath, gitMetadataSegment, within } from './policy.ts';

export interface CopyLimits { maxFiles: number; maxFileBytes: number; maxTotalBytes: number }
export interface CopyEntry { path: string; hash: string; mode: number; bytes: number; dev: number; ino: number }
export interface CopyManifest {
    version: 1;
    copyId: string;
    taskId: string;
    // The instance that created the tree; its id names the process. A copy outlives the run that made it, and a later
    // process may only collect it once that owner is proved gone -- or when it is its own copy.
    instance: string;
    sourceRoot: string;
    sourceDev: number;
    sourceIno: number;
    copyRoot: string;
    policyVersion: number;
    createdAt: number;
    expiresAt: number;
    entries: CopyEntry[];
    digest: string;
}
export interface CopyRequest { sourceRoot: string; paths: string[]; ttlSeconds: number; taskId: string }
export interface WorkspaceOptions {
    directory: string;
    // The parent of every instance's manifest directory. Garbage collection reads the manifests of dead instances from
    // here; without it the workspace only ever sees its own copies.
    manifestsRoot?: string;
    instance?: string;
    policy: CapabilityPolicy;
    audit: CapabilityAudit;
    // The copies an unapplied patch set still needs. It is required: a workspace that silently answered "no references"
    // would release a tree an approved write-back still needs.
    references: () => Set<string>;
    clock?: () => number;
    limits?: CopyLimits;
    policyVersion?: number;
}

export const defaultCopyLimits: CopyLimits = { maxFiles: 2048, maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 };
const maxCopyLimits: CopyLimits = { maxFiles: 65536, maxFileBytes: 256 * 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 * 1024 };
const copyTtlSecondsLimit = 86400;
const partialTimeoutMs = 60_000;
const noFollow = constants.O_NOFOLLOW ?? 0;
const nonBlocking = constants.O_NONBLOCK ?? 0;
const directoryFlag = constants.O_DIRECTORY ?? 0;
const copyIdPattern = /^copy-[0-9a-f]{16}$/;
const hashPattern = /^sha256:[0-9a-f]{64}$/;
const manifestSuffix = '.manifest.json';

// One rule for a path that this package will copy, patch or write below: no control, format, bidi or zero-width
// character (an approval view must show the bytes that are written) and no .git component (a later git command would
// execute a written hook). File names such as "[slug]" stay valid.
const unprintable = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
export function validateSegment(segment: string, code: CapabilityDenialCode, subject: string): string {
    if (!segment.length || segment === '.' || segment === '..' || Buffer.byteLength(segment) > 255 || unprintable.test(segment))
        throw new CapabilityDenied(code, `${subject}: invalid path segment`);
    if (gitMetadataSegment(segment)) throw new CapabilityDenied(code, `${subject}: refusing a .git path`);
    return segment;
}

export function validateRelativePath(value: unknown, code: CapabilityDenialCode, subject: string): string {
    if (typeof value !== 'string' || !value.length || value.length > 4096 || value.includes('\\') || value.startsWith('/'))
        throw new CapabilityDenied(code, `${subject}: use a relative path`);
    return value.split('/').map(segment => validateSegment(segment, code, subject)).join('/');
}

export const compareBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
export const sha256 = (data: Buffer): string => 'sha256:' + createHash('sha256').update(data).digest('hex');

export const openDirectory = (path: string): number => openSync(path, constants.O_RDONLY | directoryFlag | noFollow);

export interface OpenedRoot { readonly fd: number; readonly dev: number; readonly ino: number; close(): void }

export function openedDirectory(fd: number): OpenedRoot {
    const stats = fstatSync(fd);
    let closed = false;
    return {
        fd, dev: stats.dev, ino: stats.ino,
        close: () => { if (closed) return; closed = true; closeSync(fd); },
    };
}

// An approved root is opened once and proven to be the directory the approval named: device and inode come from the
// stored metadata and the descriptor must still resolve to the approved spelling. prepare, verify, apply and recover
// all use this, so they cannot disagree about what "the root" is, and a swapped root cannot receive a write.
export function openVerifiedRoot(root: string, identity: { dev: number; ino: number }, subject = 'Approved root'): OpenedRoot {
    let fd: number;
    try { fd = openDirectory(root); }
    catch (error) { throw new CapabilityDenied('patch-stale', `${subject} is unavailable: ${root}`, { cause: error }); }
    try {
        const opened = openedDirectory(fd);
        if (opened.dev !== identity.dev || opened.ino !== identity.ino)
            throw new CapabilityDenied('patch-stale', `${subject} was replaced: ${root}`);
        const resolved = realpathSync(`/proc/self/fd/${fd}`);
        if (resolved !== root) throw new CapabilityDenied('patch-stale', `${subject} is no longer reached by its approved path: ${root}`);
        return opened;
    } catch (error) { closeSync(fd); throw error; }
}

// One walker for every path below a verified root, with the denial code chosen by the caller. Each segment is lstat'ed
// and opened with O_NOFOLLOW, so a symlink or a mount swapped in between two steps cannot redirect the walk.
export function openParentAt(rootFd: number, relative: string, expectedDev: number | undefined, code: CapabilityDenialCode, subject: string): number {
    let current = rootFd;
    let owned = false;
    for (const segment of relative.split('/')) {
        if (!segment) continue;
        const path = `/proc/self/fd/${current}/${segment}`;
        let stats;
        try { stats = lstatSync(path); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new CapabilityDenied(code, `${subject}: parent directory is missing: ${segment}`);
            throw new CapabilityDenied(code, `${subject}: cannot inspect the parent directory: ${segment}`, { cause: error });
        }
        if (stats.isSymbolicLink()) throw new CapabilityDenied(code, `${subject}: parent directory is a symlink: ${segment}`);
        if (!stats.isDirectory()) throw new CapabilityDenied(code, `${subject}: parent is not a plain directory: ${segment}`);
        let next: number;
        try { next = openSync(path, constants.O_RDONLY | directoryFlag | noFollow); }
        catch (error) { throw new CapabilityDenied(code, `${subject}: cannot open the parent directory: ${segment}`, { cause: error }); }
        if (owned) closeSync(current);
        current = next;
        owned = true;
        if (expectedDev !== undefined && fstatSync(current).dev !== expectedDev) {
            closeSync(current);
            throw new CapabilityDenied(code, `${subject}: path crosses a mount boundary`);
        }
    }
    return owned ? current : rootFd;
}

// The final component is opened only after an lstat proved it is a regular file: O_NOFOLLOW alone would still read a
// FIFO or a device, and an entry that is a symlink must never be followed. O_NONBLOCK closes the window between the
// lstat and the open: a name replaced by a FIFO in between is then opened without parking this (host) process on it,
// and the fstat check refuses it.
export function openFileAt(parentFd: number, name: string, code: CapabilityDenialCode, subject: string): number {
    const path = `/proc/self/fd/${parentFd}/${name}`;
    let stats;
    try { stats = lstatSync(path); }
    catch (error) { throw new CapabilityDenied(code, `${subject}: cannot inspect ${name}`, { cause: error }); }
    if (stats.isSymbolicLink()) throw new CapabilityDenied(code, `${subject}: refusing to follow a symlink: ${name}`);
    if (!stats.isFile()) throw new CapabilityDenied(code, `${subject}: entry is not a regular file: ${name}`);
    let child: number;
    try { child = openSync(path, constants.O_RDONLY | nonBlocking | noFollow); }
    catch (error) { throw new CapabilityDenied(code, `${subject}: cannot open ${name}`, { cause: error }); }
    try {
        if (!fstatSync(child).isFile()) throw new CapabilityDenied(code, `${subject}: entry is not a regular file: ${name}`);
        return child;
    } catch (error) { closeSync(child); throw error; }
}

export function hashFd(fd: number, limit = maxCopyLimits.maxFileBytes): { hash: string; bytes: number; data: Buffer } {
    const chunks: Buffer[] = [];
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    for (;;) {
        const read = readSync(fd, buffer, 0, buffer.length, null);
        if (!read) break;
        bytes += read;
        if (bytes > limit) throw new CapabilityDenied('copy-limit', `File exceeds ${limit} bytes`);
        chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    const data = Buffer.concat(chunks);
    return { hash: sha256(data), bytes: data.length, data };
}

const deny = (code: 'copy-unavailable' | 'copy-limit' | 'copy-source-changed' | 'copy-expired' | 'patch-stale' | 'journal-unavailable',
    message: string, options?: ErrorOptions) => new CapabilityDenied(code, message, options);

const relativePath = (value: unknown): string => validateRelativePath(value, 'copy-unavailable', 'Copy path');

const manifestName = (copyId: string) => `${copyId}${manifestSuffix}`;
export const relativeDir = (path: string): string => path.split('/').slice(0, -1).join('/');

export class CapabilityWorkspace {
    readonly directory: string;
    readonly policy: CapabilityPolicy;
    readonly copyWriteRoot: string | undefined;
    readonly instance: string;
    private readonly manifestsRoot: string;
    private readonly state: PrivateDirectory;
    private readonly audit: CapabilityAudit;
    private readonly clock: () => number;
    private readonly limits: CopyLimits;
    private readonly policyVersion: number;
    private readonly creating = new Set<string>();
    private copyRootFd: number | undefined;
    private copyRootIdentity: { dev: number; ino: number } | undefined;
    private instanceRootFd: number | undefined;
    private readonly references: () => Set<string>;

    constructor(options: WorkspaceOptions) {
        this.state = new PrivateDirectory(options.directory);
        this.directory = this.state.path;
        // Everything below can throw, and the directory is already open: one scope owns it so a refused configuration
        // never leaks a descriptor (the caller cannot close an object whose constructor failed).
        try {
            this.policy = normalizeCapabilityPolicy(options.policy);
            this.audit = options.audit;
            this.references = options.references;
            this.clock = options.clock ?? Date.now;
            this.limits = { ...defaultCopyLimits, ...(options.limits ?? {}) };
            this.copyWriteRoot = this.policy.copyWriteRoot;
            this.policyVersion = options.policyVersion ?? 1;
            this.manifestsRoot = options.manifestsRoot ?? this.directory;
            this.instance = options.instance ?? newInstanceId();
            if (!instanceIdPattern.test(this.instance)) throw deny('copy-unavailable', 'Invalid copy instance id');
            for (const key of ['maxFiles', 'maxFileBytes', 'maxTotalBytes'] as const) {
                const value = this.limits[key];
                if (!Number.isSafeInteger(value) || value < 1 || value > maxCopyLimits[key]) throw new Error(`Invalid copy limit ${key}`);
            }
            if (this.copyWriteRoot) {
                try { this.copyRootFd = openDirectory(this.copyWriteRoot); }
                catch (error) { throw deny('copy-unavailable', `copyWriteRoot is not a directory: ${this.copyWriteRoot}`, { cause: error }); }
                const stats = fstatSync(this.copyRootFd);
                if ((Number(stats.mode) & 0o777) !== 0o700) throw deny('copy-unavailable', 'copyWriteRoot must have mode 0700');
                if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw deny('copy-unavailable', 'copyWriteRoot must be owned by the current user');
                this.checkCopyRootParent();
                this.copyRootIdentity = { dev: stats.dev, ino: stats.ino };
            }
        } catch (error) {
            this.close();
            throw error;
        }
    }

    // The parent is opened and inspected instead of stat'ed by path: the owner, the mode and the resolved target all
    // matter, and a symlinked or replaced parent must not be usable to swap the copy root underneath a run.
    private checkCopyRootParent(): void {
        const root = this.copyWriteRoot!;
        const parent = dirname(root);
        let fd: number;
        try { fd = openDirectory(parent); }
        catch (error) { throw deny('copy-unavailable', `copyWriteRoot parent is not a directory: ${parent}`, { cause: error }); }
        try {
            const stats = fstatSync(fd);
            if (!stats.isDirectory()) throw deny('copy-unavailable', 'copyWriteRoot parent is not a directory');
            if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw deny('copy-unavailable', 'copyWriteRoot parent must be owned by the current user');
            if ((Number(stats.mode) & 0o022) !== 0) throw deny('copy-unavailable', 'copyWriteRoot must not live in a group- or world-writable directory');
            if (realpathSync(`/proc/self/fd/${fd}`) !== parent) throw deny('copy-unavailable', 'copyWriteRoot parent must not be reached through a symlink');
        } finally { closeSync(fd); }
    }

    // This instance's directories go with it when they are empty: a process that copied nothing, or whose copies were all
    // released, leaves nothing for a later collector.
    close(): void {
        if (this.instanceRootFd !== undefined) {
            try { closeSync(this.instanceRootFd); } catch { /* already closed */ }
            this.instanceRootFd = undefined;
            if (this.copyRootFd !== undefined) { try { rmdirSync(`/proc/self/fd/${this.copyRootFd}/${this.instance}`); } catch { /* not empty */ } }
        }
        if (this.copyRootFd !== undefined) { try { closeSync(this.copyRootFd); } catch { /* already closed */ } this.copyRootFd = undefined; }
        this.state.close();
        if (basename(this.directory) === this.instance) { try { rmdirSync(this.directory); } catch { /* not empty */ } }
    }

    private now(): number {
        const value = this.clock();
        if (!Number.isSafeInteger(value) || value < 0) throw deny('copy-unavailable', 'Capability clock is invalid');
        return value;
    }

    private requireCopyRoot(): string {
        const root = this.copyWriteRoot;
        if (!root) throw deny('copy-unavailable', 'No copyWriteRoot is configured, so there is no dedicated copy boundary');
        return root;
    }

    // The descriptor was opened once, but the name must still point at the same directory: a copy root that was renamed,
    // replaced or mounted over after construction cannot redirect the tree. The descriptor alone cannot show a swap,
    // because it always describes the directory it was opened on, so the path is checked with lstat.
    private copyRootDescriptor(): number {
        if (this.copyRootFd === undefined) throw deny('copy-unavailable', 'No copyWriteRoot is configured');
        const root = this.copyWriteRoot!;
        let stats;
        try { stats = lstatSync(root); }
        catch (error) { throw deny('copy-unavailable', 'copyWriteRoot disappeared since the runtime was started', { cause: error }); }
        if (!stats.isDirectory() || !this.copyRootIdentity ||
            stats.dev !== this.copyRootIdentity.dev || stats.ino !== this.copyRootIdentity.ino)
            throw deny('copy-unavailable', 'copyWriteRoot changed since the runtime was started');
        if (realpathSync(`/proc/self/fd/${this.copyRootFd}`) !== root)
            throw deny('copy-unavailable', 'copyWriteRoot is no longer reached by its configured path');
        return this.copyRootFd;
    }

    private resolveInside(root: string, path: string): string {
        const absolute = resolve(root, path);
        if (!within(absolute, root) || absolute === root) throw deny('copy-unavailable', `Copy path escapes its root: ${path}`);
        if (canonicalPath(dirname(absolute)) !== dirname(absolute)) throw deny('copy-unavailable', `Copy path has a symlinked parent: ${path}`);
        const reason = writeDenialReason(absolute, this.policy);
        if (reason) throw deny('copy-unavailable', `Copy path is denied by the session policy: ${path}`);
        return absolute;
    }

    // This instance's directory under the copy root: <copyWriteRoot>/<instance>. Every tree this process creates lives
    // there, so a later process can tell whose copy it is without reading any metadata, and a collection never has to
    // guess about a tree that belongs to a live run.
    private instanceRoot(): string {
        return join(this.copyWriteRoot!, this.instance);
    }

    // The directory is made by the first copy, never by a collection: a process that copies nothing leaves nothing.
    private instanceDescriptor(create: boolean): number | undefined {
        if (this.instanceRootFd !== undefined) return this.instanceRootFd;
        const copyRoot = this.copyRootDescriptor();
        const path = `/proc/self/fd/${copyRoot}/${this.instance}`;
        if (create) {
            try { mkdirSync(path, { mode: 0o700 }); fsyncSync(copyRoot); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw deny('copy-unavailable', `Cannot create the copy instance directory: ${(error as Error).message}`, { cause: error }); }
        } else if (!existsSync(path)) return undefined;
        let stats;
        try { stats = lstatSync(path); }
        catch (error) { throw deny('copy-unavailable', `Cannot inspect the copy instance directory: ${(error as Error).message}`, { cause: error }); }
        if (!stats.isDirectory() || stats.isSymbolicLink()) throw deny('copy-unavailable', 'Copy instance directory is not a plain directory');
        if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw deny('copy-unavailable', 'Copy instance directory must be owned by the current user');
        let fd: number;
        try { fd = openDirectory(path); }
        catch (error) { throw deny('copy-unavailable', `Cannot open the copy instance directory: ${(error as Error).message}`, { cause: error }); }
        try {
            if ((Number(fstatSync(fd).mode) & 0o777) !== 0o700) throw deny('copy-unavailable', 'Copy instance directory must have mode 0700');
            this.instanceRootFd = fd;
            return fd;
        } catch (error) { closeSync(fd); throw error; }
    }

    // A tree of another instance (a collection target) is opened by its own name and proven to be a plain directory.
    private openInstanceDirectory(instanceId: string): number {
        if (instanceId === this.instance) return this.instanceDescriptor(true)!;
        const copyRoot = this.copyRootDescriptor();
        let stats;
        try { stats = lstatSync(`/proc/self/fd/${copyRoot}/${instanceId}`); }
        catch (error) { throw deny('copy-unavailable', `Copy instance directory is missing: ${instanceId}`, { cause: error }); }
        if (!stats.isDirectory() || stats.isSymbolicLink()) throw deny('copy-unavailable', `Copy instance directory is not a plain directory: ${instanceId}`);
        try { return openDirectory(`/proc/self/fd/${copyRoot}/${instanceId}`); }
        catch (error) { throw deny('copy-unavailable', `Cannot open the copy instance directory: ${instanceId}`, { cause: error }); }
    }

    async create(request: CopyRequest): Promise<CopyManifest> {
        const copyWriteRoot = this.requireCopyRoot();
        const instanceFd = this.instanceDescriptor(true)!;
        if (!request || typeof request !== 'object') throw deny('copy-unavailable', 'Invalid copy request');
        if (!isTaskId(request.taskId)) throw deny('copy-unavailable', 'Invalid copy task id');
        let sourceRoot: string;
        try { sourceRoot = canonicalPath(String(request.sourceRoot)); }
        catch (error) { throw deny('copy-unavailable', `Copy source does not exist: ${request.sourceRoot}`, { cause: error }); }
        // The root is opened before any policy decision is made about it, and every later decision uses the descriptor
        // that will be read, so a symlink swapped in after the path checks cannot redirect the copy.
        let source: OpenedRoot;
        try {
            source = openedDirectory(openDirectory(sourceRoot));
        } catch (error) {
            throw error instanceof CapabilityDenied ? error : deny('copy-unavailable', `Copy source does not exist: ${request.sourceRoot}`, { cause: error });
        }
        const copyId = `copy-${randomBytes(8).toString('hex')}`;
        const copyRoot = join(this.instanceRoot(), copyId);
        const working = `${copyRoot}.partial`;
        let workingFd: number | undefined;
        let published = false;
        this.creating.add(copyId);
        // One scope owns everything this call creates: the source descriptor, the working tree and the manifest. Every exit closes the descriptors it opened and removes what it created by walking from the copy
        // root descriptor, never by an absolute path.
        try {
            let now: number;
            let paths: string[];
            try {
                const stats = fstatSync(source.fd);
                if (!stats.isDirectory()) throw deny('copy-unavailable', `Copy source is not a directory: ${sourceRoot}`);
                if (realpathSync(`/proc/self/fd/${source.fd}`) !== sourceRoot)
                    throw deny('copy-unavailable', `Copy source changed before it was opened: ${sourceRoot}`);
                if (within(copyWriteRoot, sourceRoot) || within(sourceRoot, copyWriteRoot))
                    throw deny('copy-unavailable', 'The copy root must not overlap the source root');
                if (!this.policy.readWrite.some(root => within(sourceRoot, root)))
                    throw deny('copy-unavailable', `Copy source is outside the session write ceiling: ${sourceRoot}`);
                if (!Number.isSafeInteger(request.ttlSeconds) || request.ttlSeconds < 1 || request.ttlSeconds > copyTtlSecondsLimit)
                    throw deny('copy-unavailable', `Invalid copy ttlSeconds: use 1-${copyTtlSecondsLimit}`);
                if (!Array.isArray(request.paths)) throw deny('copy-unavailable', 'Invalid copy paths');
                if (request.paths.length > this.limits.maxFiles) throw deny('copy-limit', `Too many copy paths: ${request.paths.length} > ${this.limits.maxFiles}`);
                paths = [...new Set(request.paths.map(relativePath))].sort(compareBytes);
                now = this.now();
            } catch (error) {
                throw error instanceof CapabilityDenied ? error : deny('copy-unavailable', `Cannot create the dedicated copy: ${(error as Error).message}`, { cause: error });
            }
            try { mkdirSync(`/proc/self/fd/${instanceFd}/${basename(working)}`, { mode: 0o700 }); }
            catch (error) { throw deny('copy-unavailable', `Cannot create the copy root: ${(error as Error).message}`, { cause: error }); }
            workingFd = openDirectory(`/proc/self/fd/${instanceFd}/${basename(working)}`);
            const entries: CopyEntry[] = [];
            const inodes = new Map<string, string>();
            let total = 0;
            for (const path of paths) {
                const absolute = this.resolveInside(sourceRoot, path);
                const parentFd = openParentAt(source.fd, relativeDir(path), source.dev, 'copy-unavailable', 'Copy source');
                try {
                    const fd = openFileAt(parentFd, basename(absolute), 'copy-unavailable', 'Copy source');
                    try {
                        const before = fstatSync(fd);
                        if (before.nlink > 1) throw deny('copy-unavailable', `Copy source has multiple hard links: ${path}`);
                        if (before.dev !== source.dev) throw deny('copy-unavailable', `Copy source crosses a mount boundary: ${path}`);
                        if ((Number(before.mode) & 0o7000) !== 0) throw deny('copy-unavailable', `Copy source has setuid/setgid/sticky bits: ${path}`);
                        if (before.size > this.limits.maxFileBytes) throw deny('copy-limit', `Copy source file is too large: ${path}`);
                        total += before.size;
                        if (total > this.limits.maxTotalBytes) throw deny('copy-limit', `Copy total size exceeds ${this.limits.maxTotalBytes} bytes`);
                        const { hash, bytes, data } = hashFd(fd, this.limits.maxFileBytes);
                        const after = fstatSync(fd);
                        if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
                            after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
                            throw deny('copy-source-changed', `Copy source changed while it was read: ${path}`);
                        const inode = `${before.dev}:${before.ino}`;
                        const duplicate = inodes.get(inode);
                        if (duplicate !== undefined) throw deny('copy-unavailable', `Copy source paths share one inode: ${duplicate} and ${path}`);
                        inodes.set(inode, path);
                        const mode = Number(before.mode) & 0o777;
                        this.writeCopyFile(workingFd, path, data, mode);
                        entries.push({ path, hash, mode, bytes, dev: before.dev, ino: before.ino });
                    } finally { closeSync(fd); }
                } finally { if (parentFd !== source.fd) closeSync(parentFd); }
            }
            const core: Omit<CopyManifest, 'digest'> = {
                version: 1, copyId, taskId: request.taskId, instance: this.instance, sourceRoot, sourceDev: source.dev, sourceIno: source.ino,
                copyRoot, policyVersion: this.policyVersion,
                createdAt: now, expiresAt: now + request.ttlSeconds * 1000, entries,
            };
            if (!Number.isSafeInteger(core.expiresAt)) throw deny('copy-unavailable', 'Copy expiry overflows');
            const manifest: CopyManifest = { ...core, digest: copyDigest(core) };
            renameSync(`/proc/self/fd/${instanceFd}/${basename(working)}`, `/proc/self/fd/${instanceFd}/${copyId}`);
            published = true;
            fsyncSync(instanceFd);
            writeJsonFile(this.state, manifestName(copyId), manifest);
            try { this.audit.append({ type: 'copy-create', taskId: request.taskId, reason: copyId, paths: entries.slice(0, 16).map(entry => entry.path) }); }
            catch (error) { throw auditFailure(error); }
            return manifest;
        } catch (error) {
            try { this.removeTreeAt(instanceFd, published ? copyId : basename(working)); } catch { /* best effort */ }
            try { this.state.unlink(manifestName(copyId)); } catch { /* metadata may not exist */ }
            throw error instanceof CapabilityDenied ? error
                : deny('copy-unavailable', `Cannot create the dedicated copy: ${(error as Error).message}`, { cause: error });
        } finally {
            if (workingFd !== undefined) { try { closeSync(workingFd); } catch { /* already closed */ } }
            source.close();
            this.creating.delete(copyId);
        }
    }

    // The copy tree is reached one segment at a time from the working directory descriptor, so no absolute path is
    // used to create, open or remove anything inside it.
    private openTreePath(rootFd: number, relative: string, create: boolean): { fd: number; name: string } {
        let current = rootFd;
        let owned = false;
        const segments = relative.split('/').filter(Boolean);
        const name = segments.pop();
        if (!name) throw deny('copy-unavailable', 'Invalid copy path');
        try {
            for (const segment of segments) {
                if (create) {
                    try {
                        mkdirSync(`/proc/self/fd/${current}/${segment}`, { mode: 0o700 });
                        // The new entry has to be on disk before anything below it is: a crash that loses the directory
                        // but keeps a file inside would make a later comparison see the original as unchanged.
                        fsyncSync(current);
                    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
                }
                const stats = lstatSync(`/proc/self/fd/${current}/${segment}`);
                if (stats.isSymbolicLink() || !stats.isDirectory()) throw deny('copy-unavailable', `Copy tree segment is not a directory: ${segment}`);
                const next = openSync(`/proc/self/fd/${current}/${segment}`, constants.O_RDONLY | directoryFlag | noFollow);
                if (owned) closeSync(current);
                current = next;
                owned = true;
            }
            return { fd: current, name };
        } catch (error) {
            if (owned) closeSync(current);
            throw error;
        }
    }

    private writeCopyFile(workingFd: number, path: string, data: Buffer, mode: number): void {
        const { fd: parentFd, name } = this.openTreePath(workingFd, path, true);
        try {
            const fd = openSync(`/proc/self/fd/${parentFd}/${name}`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
            try {
                let offset = 0;
                while (offset < data.length) {
                    const written = writeSync(fd, data, offset, data.length - offset);
                    if (!written) throw new Error('Capability copy write was incomplete');
                    offset += written;
                }
                fchmodSync(fd, mode);
                fsyncSync(fd);
            } finally { closeSync(fd); }
            // The new name has to be durable with its content, or a crash could leave a manifest describing a file the
            // tree does not have.
            fsyncSync(parentFd);
        } finally { if (parentFd !== workingFd) closeSync(parentFd); }
    }

    readManifest(copyId: string): CopyManifest {
        if (!copyIdPattern.test(copyId)) throw deny('copy-unavailable', 'Invalid copy id');
        const stored = this.storedManifest(copyId);
        if (stored.state === 'ok') return stored.value;
        if (stored.state === 'missing') throw deny('copy-unavailable', `Copy manifest does not exist: ${copyId}`);
        throw deny('copy-unavailable', `Copy manifest is unreadable: ${copyId}`, { cause: stored.error });
    }

    // The single reader for copy metadata. Unreadable metadata is never treated as absent: it grants no root, and the
    // caller that would delete a tree treats it as held instead.
    private storedManifest(copyId: string): StoredResult<CopyManifest> {
        return readStored(this.state, manifestName(copyId), value => {
            const manifest = validateManifest(value);
            if (manifest.copyId !== copyId) throw deny('copy-unavailable', 'Copy manifest id does not match its name');
            this.assertManifestLocation(manifest);
            return manifest;
        });
    }

    // A manifest only proves what it recorded; the tree must still be a direct child of an instance directory directly
    // under this runtime's copy root, otherwise a tampered metadata file could point an apply at an unrelated directory.
    assertManifestLocation(manifest: CopyManifest): void {
        const root = this.copyWriteRoot;
        if (!root) throw deny('copy-unavailable', 'No copyWriteRoot is configured');
        const instanceRoot = dirname(manifest.copyRoot);
        if (dirname(instanceRoot) !== root || basename(manifest.copyRoot) !== manifest.copyId || !instanceIdPattern.test(basename(instanceRoot)))
            throw deny('copy-unavailable', 'Copy manifest points outside the configured copy root');
        if (basename(instanceRoot) !== manifest.instance)
            throw deny('copy-unavailable', 'Copy manifest names a different instance than its tree');
    }

    copyRootsForTask(taskId: string): string[] {
        if (!isTaskId(taskId)) return [];
        const now = this.now();
        const roots: string[] = [];
        for (const name of this.state.list()) {
            if (!name.endsWith(manifestSuffix)) continue;
            const copyId = name.slice(0, -manifestSuffix.length);
            if (!copyIdPattern.test(copyId)) continue;
            const stored = this.storedManifest(copyId);
            if (stored.state !== 'ok') continue;
            const manifest = stored.value;
            if (manifest.taskId === taskId && manifest.expiresAt > now) roots.push(manifest.copyRoot);
        }
        return roots;
    }

    // Only the source is read here: the copy is never re-read after an approval, and a source that no longer matches
    // the manifest stops the apply instead of being merged. The root is opened and verified once by the caller when it
    // also needs the descriptor, so the apply cannot verify one root and write to another.
    verifySource(manifest: CopyManifest, onlyPaths?: readonly string[], opened?: OpenedRoot): void {
        const checked = validateManifest(manifest);
        this.assertManifestLocation(checked);
        const root = opened ?? openVerifiedRoot(checked.sourceRoot, { dev: checked.sourceDev, ino: checked.sourceIno }, 'Copy source root');
        try {
            const only = onlyPaths ? new Set(onlyPaths) : undefined;
            for (const entry of checked.entries) {
                if (only && !only.has(entry.path)) continue;
                const absolute = resolve(checked.sourceRoot, entry.path);
                if (!within(absolute, checked.sourceRoot)) throw deny('patch-stale', `Copy source path escapes its root: ${entry.path}`);
                const parentFd = openParentAt(root.fd, relativeDir(entry.path), root.dev, 'patch-stale', `Copy source changed since it was copied: ${entry.path}`);
                try {
                    // openFileAt already refuses with 'patch-stale'; a second classification here could only disagree.
                    const fd = openFileAt(parentFd, basename(absolute), 'patch-stale', `Copy source changed since it was copied: ${entry.path}`);
                    try {
                        const stats = fstatSync(fd);
                        const { hash, bytes } = hashFd(fd, this.limits.maxFileBytes);
                        if (stats.dev !== root.dev || stats.dev !== entry.dev || stats.ino !== entry.ino || bytes !== entry.bytes ||
                            (Number(stats.mode) & 0o777) !== entry.mode || hash !== entry.hash || stats.nlink > 1)
                            throw deny('patch-stale', `Copy source changed since it was copied: ${entry.path}`);
                    } finally { closeSync(fd); }
                } finally { if (parentFd !== root.fd) closeSync(parentFd); }
            }
        } finally { if (!opened) root.close(); }
    }

    async release(copyId: string, reason: string): Promise<void> {
        const manifest = this.readManifest(copyId);
        if (this.references().has(copyId))
            throw deny('copy-unavailable', `Copy is still referenced by an unapplied patch set: ${copyId}`);
        // The tree is removed from the directory its manifest names, which may belong to an instance that is gone: a
        // release asks only about the copy, not about who created it.
        const dirFd = this.openInstanceDirectory(manifest.instance);
        try {
            // The manifest stays while the tree is still there: dropping it would hide the leftover from garbage collection.
            this.removeTreeAt(dirFd, manifest.copyId);
        } finally { if (dirFd !== this.instanceRootFd) closeSync(dirFd); }
        try { this.state.unlink(manifestName(copyId)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        this.audit.append({ type: 'copy-release', taskId: manifest.taskId, reason, state: copyId });
    }

    // Removal walks the tree from the descriptor: rmdir/unlink never follow a symlink, and no absolute path is used.
    private removeTreeAt(dirFd: number, name: string): void {
        let stats;
        try { stats = lstatSync(`/proc/self/fd/${dirFd}/${name}`); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
            try { unlinkSync(`/proc/self/fd/${dirFd}/${name}`); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            return;
        }
        const child = openDirectory(`/proc/self/fd/${dirFd}/${name}`);
        try {
            for (const entry of readdirSync(`/proc/self/fd/${child}`)) this.removeTreeAt(child, entry);
        } finally { closeSync(child); }
        try { rmdirSync(`/proc/self/fd/${dirFd}/${name}`); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }

    // The patch module never builds an absolute copy path: it opens the tree by name from the instance directory the
    // manifest names. A tree that is missing or not a plain directory is a copy that cannot be used, not a raw ENOENT.
    openCopyTree(copyId: string): number {
        if (!copyIdPattern.test(copyId)) throw deny('copy-unavailable', 'Invalid copy id');
        const manifest = this.readManifest(copyId);
        const dirFd = this.openInstanceDirectory(manifest.instance);
        try {
            const stats = lstatSync(`/proc/self/fd/${dirFd}/${copyId}`);
            if (!stats.isDirectory() || stats.isSymbolicLink())
                throw deny('copy-unavailable', `Copy tree is not a plain directory: ${copyId}`);
            return openDirectory(`/proc/self/fd/${dirFd}/${copyId}`);
        } catch (error) {
            throw error instanceof CapabilityDenied ? error
                : deny('copy-unavailable', `Copy tree is unavailable: ${copyId}`, { cause: error });
        } finally { if (dirFd !== this.instanceRootFd) closeSync(dirFd); }
    }

    // Copies are collected per owner, and the owner is the instance whose directory holds them. This process collects
    // its own trees (expired, or without a manifest) and everything of an instance whose id names a process that is
    // proved gone; it never touches the directory of an owner that is alive or cannot be judged (another PID namespace
    // or host), because another run may still be editing it. A copy any unapplied patch set still references is held
    // whatever else says, and a manifest that cannot be read is held too: its tree may be the only copy of an approved
    // write-back. Only names this module produces are touched.
    async collectGarbage(now = this.now()): Promise<{ copies: string[]; orphans: string[]; skipped: string[] }> {
        const result = { copies: [] as string[], orphans: [] as string[], skipped: [] as string[] };
        if (!this.copyWriteRoot || this.copyRootFd === undefined) return result;
        const copyRoot = this.copyRootDescriptor();
        const referenced = this.references();
        const own = this.readManifests(this.state);
        const instanceFd = this.instanceDescriptor(false);
        for (const [copyId, manifest] of own) {
            if (manifest === 'unreadable' || this.creating.has(copyId)) { result.skipped.push(copyId); continue; }
            if (referenced.has(copyId) || manifest.expiresAt > now) continue;
            if (instanceFd !== undefined) {
                try { this.removeTreeAt(instanceFd, manifest.copyId); }
                catch { result.skipped.push(copyId); continue; }
            }
            try { this.state.unlink(manifestName(copyId)); } catch { /* already gone */ }
            result.copies.push(copyId);
        }
        // A tree of this instance without a manifest is an orphan. A partial tree that is not being created by this process
        // is the leftover of a creation that failed and could not clean up after itself.
        if (instanceFd !== undefined) {
            for (const name of readdirSync(`/proc/self/fd/${instanceFd}`)) {
                const copyId = name.endsWith('.partial') ? name.slice(0, -'.partial'.length) : name;
                if (!copyIdPattern.test(copyId) || own.has(copyId) || this.creating.has(copyId)) continue;
                if (name.endsWith('.partial')) {
                    try { if (now - lstatSync(`/proc/self/fd/${instanceFd}/${name}`).mtimeMs <= partialTimeoutMs) continue; }
                    catch { continue; }
                }
                try { this.removeTreeAt(instanceFd, name); }
                catch { result.skipped.push(copyId); continue; }
                result.orphans.push(copyId);
            }
        }
        const instances = new Set<string>();
        for (const root of [`/proc/self/fd/${copyRoot}`, this.manifestsRoot]) {
            try { for (const name of readdirSync(root)) instances.add(name); } catch { /* nothing there */ }
        }
        for (const instanceId of instances) {
            if (instanceId === this.instance || !instanceIdPattern.test(instanceId)) continue;
            if (liveness(instanceOwner(instanceId)) !== 'dead') continue;
            this.collectDeadInstance(instanceId, referenced, result);
        }
        if (result.copies.length || result.orphans.length)
            this.audit.append({ type: 'copy-gc', reason: `${result.copies.length} copies, ${result.orphans.length} orphans` });
        return result;
    }

    // Everything of a gone instance goes except what a patch set still references and what cannot be read, and its
    // directories go once they are empty.
    private collectDeadInstance(instanceId: string, referenced: Set<string>, result: { copies: string[]; orphans: string[]; skipped: string[] }): void {
        const manifestState = this.tryOpenManifestDirectory(instanceId);
        const manifests = manifestState ? this.readManifests(manifestState) : new Map<string, CopyManifest | 'unreadable'>();
        const held = new Set([...manifests].filter(([copyId, manifest]) => manifest === 'unreadable' || referenced.has(copyId)).map(([copyId]) => copyId));
        const fd = this.tryOpenInstance(instanceId);
        try {
            if (fd !== undefined) {
                for (const name of readdirSync(`/proc/self/fd/${fd}`)) {
                    const copyId = name.endsWith('.partial') ? name.slice(0, -'.partial'.length) : name;
                    if (!copyIdPattern.test(copyId)) continue;
                    if (held.has(copyId)) { result.skipped.push(copyId); continue; }
                    try { this.removeTreeAt(fd, name); }
                    catch { result.skipped.push(copyId); continue; }
                    (manifests.has(copyId) ? result.copies : result.orphans).push(copyId);
                }
            }
            if (manifestState) {
                for (const copyId of manifests.keys()) {
                    if (held.has(copyId)) continue;
                    try { manifestState.unlink(manifestName(copyId)); } catch { /* already gone */ }
                    if (!result.copies.includes(copyId)) result.copies.push(copyId);
                }
            }
        } finally {
            if (fd !== undefined) closeSync(fd);
            manifestState?.close();
        }
        try { rmdirSync(`/proc/self/fd/${this.copyRootDescriptor()}/${instanceId}`); } catch { /* not empty, or not there */ }
        try { rmdirSync(join(this.manifestsRoot, instanceId)); } catch { /* not empty, or not there */ }
    }

    private tryOpenInstance(instanceId: string): number | undefined {
        try { return this.openInstanceDirectory(instanceId); }
        catch { return undefined; }
    }

    private tryOpenManifestDirectory(instanceId: string): PrivateDirectory | undefined {
        // Opening is not creating: a collector that found an unknown tree name must not leave a manifest directory behind.
        const path = join(this.manifestsRoot, instanceId);
        if (!existsSync(path)) return undefined;
        try { return new PrivateDirectory(path); }
        catch { return undefined; }
    }

    private readManifests(state: PrivateDirectory): Map<string, CopyManifest | 'unreadable'> {
        const result = new Map<string, CopyManifest | 'unreadable'>();
        for (const name of state.list()) {
            if (!name.endsWith(manifestSuffix)) continue;
            const copyId = name.slice(0, -manifestSuffix.length);
            if (!copyIdPattern.test(copyId)) continue;
            const stored = readStored(state, name, value => {
                const manifest = validateManifest(value);
                if (manifest.copyId !== copyId) throw deny('copy-unavailable', 'Copy manifest id does not match its name');
                this.assertManifestLocation(manifest);
                return manifest;
            });
            result.set(copyId, stored.state === 'ok' ? stored.value : 'unreadable');
        }
        return result;
    }
}

const manifestKeys = ['version', 'copyId', 'taskId', 'instance', 'sourceRoot', 'sourceDev', 'sourceIno', 'copyRoot', 'policyVersion', 'createdAt', 'expiresAt', 'entries', 'digest'] as const;
const entryKeys = ['path', 'hash', 'mode', 'bytes', 'dev', 'ino'] as const;

export function validateManifest(value: unknown): CopyManifest {
    const record = ownRecord(value);
    if (!record) throw deny('copy-unavailable', 'Invalid copy manifest');
    const keys = Object.keys(record);
    if (keys.length !== manifestKeys.length || manifestKeys.some(key => !keys.includes(key)))
        throw deny('copy-unavailable', 'Invalid copy manifest: unexpected fields');
    if (record.version !== 1 || typeof record.copyId !== 'string' || !copyIdPattern.test(record.copyId) || typeof record.taskId !== 'string' || !isTaskId(record.taskId))
        throw deny('copy-unavailable', 'Invalid copy manifest identity');
    if (typeof record.instance !== 'string' || !instanceIdPattern.test(record.instance))
        throw deny('copy-unavailable', 'Invalid copy manifest owner');
    if (typeof record.sourceRoot !== 'string' || typeof record.copyRoot !== 'string' ||
        !record.sourceRoot.startsWith(sep) || !record.copyRoot.startsWith(sep) || record.copyRoot === sep || record.sourceRoot === sep)
        throw deny('copy-unavailable', 'Invalid copy manifest roots');
    for (const key of ['sourceDev', 'sourceIno'] as const)
        if (typeof record[key] !== 'number' || !Number.isSafeInteger(record[key]) || (record[key] as number) < 0)
            throw deny('copy-unavailable', `Invalid copy manifest ${key}`);
    if (!Number.isSafeInteger(record.policyVersion) || !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.expiresAt) ||
        (record.expiresAt as number) <= (record.createdAt as number))
        throw deny('copy-unavailable', 'Invalid copy manifest bounds');
    if (!Array.isArray(record.entries) || record.entries.length > maxCopyLimits.maxFiles)
        throw deny('copy-unavailable', 'Invalid copy manifest entries');
    const entries: CopyEntry[] = [];
    for (const raw of record.entries as unknown[]) {
        const entry = ownRecord(raw);
        if (!entry) throw deny('copy-unavailable', 'Invalid copy manifest entry');
        const entryFieldNames = Object.keys(entry);
        if (entryFieldNames.length !== entryKeys.length || entryKeys.some(key => !entryFieldNames.includes(key)))
            throw deny('copy-unavailable', 'Invalid copy manifest entry fields');
        validateRelativePath(entry.path, 'copy-unavailable', 'Invalid copy manifest entry path');
        if (typeof entry.hash !== 'string' || !hashPattern.test(entry.hash)) throw deny('copy-unavailable', 'Invalid copy manifest entry hash');
        for (const key of ['mode', 'bytes', 'dev', 'ino'] as const)
            if (typeof entry[key] !== 'number' || !Number.isSafeInteger(entry[key]) || (entry[key] as number) < 0)
                throw deny('copy-unavailable', `Invalid copy manifest entry ${key}`);
        if ((entry.mode as number) > 0o777) throw deny('copy-unavailable', 'Invalid copy manifest entry mode');
        if ((entry.bytes as number) > maxCopyLimits.maxFileBytes) throw deny('copy-unavailable', 'Invalid copy manifest entry size');
        entries.push({ ...entry, path: entry.path as string } as unknown as CopyEntry);
    }
    for (let index = 1; index < entries.length; index++) {
        if (compareBytes(entries[index - 1]!.path, entries[index]!.path) >= 0)
            throw deny('copy-unavailable', 'Copy manifest entries must be sorted and unique');
    }
    const manifest = { ...record, entries } as unknown as CopyManifest;
    if (typeof record.digest !== 'string' || record.digest !== copyDigest(manifest))
        throw deny('copy-unavailable', 'Copy manifest digest does not match its contents');
    return manifest;
}

export function copyDigest(core: Omit<CopyManifest, 'digest'> | CopyManifest): string {
    return sha256(Buffer.from(JSON.stringify({
        version: 1,
        copyId: core.copyId,
        taskId: core.taskId,
        instance: core.instance,
        sourceRoot: core.sourceRoot,
        sourceDev: core.sourceDev,
        sourceIno: core.sourceIno,
        copyRoot: core.copyRoot,
        policyVersion: core.policyVersion,
        createdAt: core.createdAt,
        expiresAt: core.expiresAt,
        entries: core.entries.map(entry => ({
            path: entry.path, hash: entry.hash, mode: entry.mode, bytes: entry.bytes, dev: entry.dev, ino: entry.ino,
        })),
    })));
}
