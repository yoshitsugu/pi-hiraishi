import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { CapabilityDenied, type CapabilityDenialCode } from './capability.ts';
import { identityName, liveness, ownIdentity, parseIdentityName } from './capability-proc.ts';

const noFollow = constants.O_NOFOLLOW ?? 0;
const directoryFlag = constants.O_DIRECTORY ?? 0;
const owner = () => typeof process.getuid === 'function' ? process.getuid() : undefined;

function checkDirectory(stats: ReturnType<typeof fstatSync>, path: string): void {
    if (!stats.isDirectory()) throw new Error(`Capability state path is not a directory: ${path}`);
    if (owner() !== undefined && stats.uid !== owner()) throw new Error(`Capability state directory must be owned by the current user: ${path}`);
    if ((Number(stats.mode) & 0o777) !== 0o700) throw new Error(`Capability state directory must have mode 0700: ${path}`);
}

function checkFile(stats: ReturnType<typeof fstatSync>, path: string): void {
    if (!stats.isFile()) throw new Error(`Capability state path is not a regular file: ${path}`);
    if (owner() !== undefined && stats.uid !== owner()) throw new Error(`Capability state file must be owned by the current user: ${path}`);
}

// mkdir with a fixed mode is subject to umask only in the direction of removing permissions, and every existing
// directory is checked rather than chmodded: a directory the host does not own must fail closed.
export function preparePrivateDirectory(path: string): string {
    if (typeof path !== 'string' || !isAbsolute(path) || path === '/' || path.length > 4096 || /[\x00-\x1f\x7f]/.test(path))
        throw new Error('Invalid capability state directory: use an absolute path');
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const fd = openSync(path, constants.O_RDONLY | directoryFlag | noFollow);
    try { checkDirectory(fstatSync(fd), path); }
    finally { closeSync(fd); }
    return path;
}

// Every ledger and audit file is reached through an open directory descriptor (/proc/self/fd/<n>/<name>), so a
// renamed or symlinked parent cannot redirect the open, and O_NOFOLLOW refuses a final symlink.
// A temporary carries its writer's identity in its name, so a later opener can tell a dead writer's leftover from a file
// another live process (in this scope or another one sharing the directory) is about to rename.
const temporaryPattern = /^\.tmp-(.+)-[0-9a-f]{12}$/;

export class PrivateDirectory {
    readonly path: string;
    private readonly fd: number;
    private closed = false;

    constructor(path: string) {
        this.path = preparePrivateDirectory(path);
        this.fd = openSync(this.path, constants.O_RDONLY | directoryFlag | noFollow);
        try { checkDirectory(fstatSync(this.fd), this.path); }
        catch (error) { closeSync(this.fd); throw error; }
        this.reclaimTemporaries();
    }

    // A crash inside atomicWrite() leaves its temporary behind, because nothing in the process can remove it afterwards.
    // Only temporaries whose writer is proved gone are removed.
    private reclaimTemporaries(): void {
        let names: string[];
        try { names = readdirSync(`/proc/self/fd/${this.fd}`); }
        catch { return; }
        for (const name of names) {
            const writer = temporaryPattern.exec(name)?.[1];
            if (writer === undefined || liveness(parseIdentityName(writer)) !== 'dead') continue;
            try { unlinkSync(`/proc/self/fd/${this.fd}/${name}`); } catch { /* already gone */ }
        }
    }

    private resolve(name: string): string {
        if (this.closed) throw new Error(`Capability state directory is closed: ${this.path}`);
        if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(name) || name === '.' || name === '..')
            throw new Error(`Invalid capability state file name: ${name}`);
        return `/proc/self/fd/${this.fd}/${name}`;
    }

    open(name: string, flags: number, mode = 0o600): number {
        const path = this.resolve(name);
        const fd = openSync(path, flags | noFollow, mode);
        try {
            const stats = fstatSync(fd);
            checkFile(stats, path);
            fchmodSync(fd, mode);
            return fd;
        } catch (error) { closeSync(fd); throw error; }
    }

    read(name: string): string {
        const fd = this.open(name, constants.O_RDONLY);
        try { return readFileSync(fd, 'utf8'); }
        finally { closeSync(fd); }
    }

    readBuffer(name: string): Buffer {
        const fd = this.open(name, constants.O_RDONLY);
        try { return readFileSync(fd); }
        finally { closeSync(fd); }
    }

    exists(name: string): boolean {
        try { lstatSync(this.resolve(name)); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    }

    // Used to prove that a name still refers to the file this process created before removing it.
    identity(name: string): { dev: number; ino: number } | undefined {
        try { const stats = lstatSync(this.resolve(name)); return { dev: stats.dev, ino: stats.ino }; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    }

    list(): string[] {
        if (this.closed) throw new Error(`Capability state directory is closed: ${this.path}`);
        return readdirSync(`/proc/self/fd/${this.fd}`).sort();
    }

    rename(from: string, to: string): void {
        renameSync(this.resolve(from), this.resolve(to));
    }

    // Publishing by link(2) is atomic: the destination appears only when its full content is already on disk.
    link(from: string, to: string): void {
        linkSync(this.resolve(from), this.resolve(to));
    }

    unlink(name: string): void {
        unlinkSync(this.resolve(name));
    }

    fsync(): void {
        fsyncSync(this.fd);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        closeSync(this.fd);
    }
}

function writeAll(fd: number, data: Buffer): void {
    let offset = 0;
    while (offset < data.length) {
        const written = writeSync(fd, data, offset, data.length - offset);
        if (!written) throw new Error('Capability state write was incomplete');
        offset += written;
    }
}

// The one spelling of a temporary file in a state directory. Whoever writes one through another path (a blob, a lock's
// payload) uses it too, so a crashed writer's leftovers are reclaimed by the same rule when the directory is opened again.
export const temporaryName = (): string => `.tmp-${identityName(ownIdentity())}-${randomBytes(6).toString('hex')}`;

// Every whole-document write in this package goes through here: a temporary file is written and fsynced, renamed over
// the name, and the directory is fsynced. A crash therefore leaves either the old or the new document, never a mix. A
// failure inside this process removes its temporary; one left by a killed process is reclaimed when the directory is
// opened again.
export function atomicWrite(directory: PrivateDirectory, name: string, data: Buffer | string, code: CapabilityDenialCode, label: string): void {
    const temporary = temporaryName();
    let renamed = false;
    try {
        const fd = directory.open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        try { writeAll(fd, Buffer.isBuffer(data) ? data : Buffer.from(data)); fsyncSync(fd); }
        finally { closeSync(fd); }
        directory.rename(temporary, name);
        renamed = true;
    } catch (error) {
        if (!renamed) { try { directory.unlink(temporary); } catch { /* the temporary may never have been created */ } }
        throw new CapabilityDenied(code, `${label}: ${(error as Error).message}`, { cause: error });
    }
    // The rename is the visible step; a failing directory fsync only means the rename may not survive a power loss. It
    // is not reported as a failed write, because the caller's document is already in place.
    try { directory.fsync(); } catch { /* durability is best effort after the rename */ }
}

export function writeJsonFile(directory: PrivateDirectory, name: string, value: unknown): void {
    atomicWrite(directory, name, JSON.stringify(value), 'journal-unavailable', 'Cannot persist capability state');
}

export type StoredResult<T> = { state: 'missing' } | { state: 'unreadable'; error: unknown } | { state: 'ok'; value: T };

// Reading stored metadata is shared so every caller can be held to one rule: unreadable metadata is never treated as
// absent. The caller decides what that means, but it must decide it once for its own kind of document.
export function readStored<T>(directory: PrivateDirectory, name: string, parse: (value: unknown) => T): StoredResult<T> {
    let text: string;
    try { text = directory.read(name); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
        return { state: 'unreadable', error };
    }
    try { return { state: 'ok', value: parse(JSON.parse(text)) }; }
    catch (error) { return { state: 'unreadable', error }; }
}
