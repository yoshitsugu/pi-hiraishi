import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

export interface ProcStat { pid: number; groupId: number; startTicks: number }

// /proc/<pid>/stat wraps the command name in parentheses, so the numeric fields start after the last ')'. Parsing it in
// one place keeps the field offsets consistent between the ledger, the executor and the workspace.
function parseStat(text: string): ProcStat | undefined {
    const open = text.indexOf('(');
    const end = text.lastIndexOf(')');
    if (open < 0 || end < open) return undefined;
    const pid = Number(text.slice(0, open).trim());
    const fields = text.slice(end + 2).trim().split(/\s+/);
    const groupId = Number(fields[2]);
    const startTicks = Number(fields[19]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    if (!Number.isSafeInteger(groupId) || groupId < 0) return undefined;
    if (!Number.isSafeInteger(startTicks) || startTicks < 0) return undefined;
    return { pid, groupId, startTicks };
}

export function processStat(pid: number): ProcStat {
    const value = parseStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    if (!value) throw new Error(`Invalid process stat for ${pid}`);
    return value;
}

export function processStartTicks(pid: number): number {
    return processStat(pid).startTicks;
}

// A /proc that cannot be listed is an error, never an empty group: an empty group would be reported as already cleaned
// up, and the process would be forgotten. Processes that disappear while they are read are skipped instead.
export function processGroupStartTimes(groupId: number): number[] {
    const members: number[] = [];
    for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        let stat: ProcStat | undefined;
        try { stat = parseStat(readFileSync(`/proc/${entry}/stat`, 'utf8')); }
        catch { continue; }
        if (stat && stat.groupId === groupId) members.push(stat.startTicks);
    }
    return members;
}

// A pid names a process only inside the PID namespace it was issued in, during the kernel boot that issued it, and its
// start time is only comparable inside one time namespace (boot-time offsets shift it). A state directory can be shared
// beyond that (a container bind-mounting the host's stateDir, an NFS home), and there a pid the reader cannot see, or a
// start time that reads differently, is not a process that is gone. The scope is the hash of the boot id and the PID
// and time namespaces; a record from another scope, or one taken where the scope could not be established, never proves
// anything about liveness. The host name is not part of it: the boot id already tells kernels apart, and a renamed host
// or a container with its own UTS namespace would otherwise make its own processes unjudgeable.
export interface ProcessIdentity { pid: number; startTicks?: number; scope?: string }

let cachedScope: string | null | undefined;
export function processScope(): string | undefined {
    if (cachedScope === undefined) cachedScope = readScope() ?? null;
    return cachedScope ?? undefined;
}

function readScope(): string | undefined {
    try {
        // A /proc mounted for another PID namespace answers for other pids than process.pid; nothing read from it could
        // be tied to this process's view.
        if (readlinkSync('/proc/self') !== String(process.pid)) return undefined;
        const namespace = readlinkSync('/proc/self/ns/pid');
        const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
        if (!namespace || !boot) return undefined;
        return createHash('sha256').update(`${boot}\n${namespace}\n${timeNamespace()}`).digest('hex').slice(0, 16);
    } catch { return undefined; }
}

// A kernel without time namespaces has one clock for every process, which is a scope of its own.
function timeNamespace(): string {
    try { return readlinkSync('/proc/self/ns/time'); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'time:none';
        throw error;
    }
}

let cachedIdentity: ProcessIdentity | undefined;
export function ownIdentity(): ProcessIdentity {
    if (cachedIdentity) return cachedIdentity;
    let startTicks: number | undefined;
    try { startTicks = processStartTicks(process.pid); }
    catch { startTicks = undefined; }
    const scope = processScope();
    cachedIdentity = Object.freeze({ pid: process.pid, ...(startTicks !== undefined ? { startTicks } : {}), ...(scope !== undefined ? { scope } : {}) });
    return cachedIdentity;
}

// The one liveness predicate for a recorded process. "dead" is the only answer that proves the process recorded in a
// file is gone: in this scope, the pid does not exist, or it exists with another start time. Everything else -- another
// scope, a pid without a recorded start time, an unreadable /proc entry -- is "unknown": the recorded process may still
// be running, and no caller may treat that as permission to reclaim its files.
export type Liveness = 'alive' | 'dead' | 'unknown';
export function liveness(identity: ProcessIdentity | undefined): Liveness {
    if (!identity || typeof identity.pid !== 'number' || !Number.isSafeInteger(identity.pid) || identity.pid <= 0) return 'unknown';
    const scope = processScope();
    if (scope === undefined || identity.scope !== scope) return 'unknown';
    let stat: ProcStat;
    try { stat = processStat(identity.pid); }
    catch (error) {
        // ESRCH and ENOENT prove the pid is not running; anything else (EPERM, EACCES, an unreadable /proc) could be a
        // live process this one may not inspect.
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ESRCH' || code === 'ENOENT' ? 'dead' : 'unknown';
    }
    if (identity.startTicks === undefined || !Number.isSafeInteger(identity.startTicks) || identity.startTicks < 0) return 'unknown';
    return stat.startTicks === identity.startTicks ? 'alive' : 'dead';
}

// The spelling of an identity inside a file name: `<pid>-<startTicks|x>-<scope|x>`. Instance directories and temporary
// files carry it, so whoever finds the name can judge its writer without reading anything that writer may have left
// half-written.
const identityToken = /^([0-9]+)-([0-9]+|x)-([0-9a-f]{16}|x)$/;
export function identityName(identity: ProcessIdentity): string {
    return `${identity.pid}-${identity.startTicks ?? 'x'}-${identity.scope ?? 'x'}`;
}
export function parseIdentityName(value: string): ProcessIdentity | undefined {
    const match = identityToken.exec(value);
    if (!match) return undefined;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
    return {
        pid,
        ...(match[2] !== 'x' ? { startTicks: Number(match[2]) } : {}),
        ...(match[3] !== 'x' ? { scope: match[3] } : {}),
    };
}

// The instance id names one process's state: its identity and a random suffix, fixed once per process. Only that process
// can produce the name, and the name alone says whose state it is.
export const instanceIdPattern = /^[0-9]+-(?:[0-9]+|x)-(?:[0-9a-f]{16}|x)-[0-9a-f]{8}$/;
export function newInstanceId(identity: ProcessIdentity = ownIdentity()): string {
    return `${identityName(identity)}-${randomBytes(4).toString('hex')}`;
}
export function instanceOwner(instanceId: string): ProcessIdentity | undefined {
    if (!instanceIdPattern.test(instanceId)) return undefined;
    return parseIdentityName(instanceId.slice(0, instanceId.lastIndexOf('-')));
}
