import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { parseInstructionSet, type InstructionSet } from './instructions.ts';

export type NetworkMode = 'off' | 'allowlist' | 'http-get' | 'http-all';
/** pi's reasoning levels; the auditor's thinking is one of these and nothing else. */
export type AuditorThinking = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const auditorThinkingLevels: readonly AuditorThinking[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export interface AuditorConfig { provider?: string; id?: string; thinking?: AuditorThinking }
/** How often a refused definition may be asked for again within `minutes` before the user is told. */
export interface DefinitionRepeats { count: number; minutes: number }
export const DEFAULT_DEFINITION_REPEATS: DefinitionRepeats = { count: 3, minutes: 10 };
export type HostPlaceholder = '{name}' | '{cwd}' | '{task}' | '{grants}' | '{lines}' | '{timeout}' | '{hiraishi}';
export const hostPlaceholders: readonly HostPlaceholder[] = ['{name}', '{cwd}', '{task}', '{grants}', '{lines}', '{timeout}', '{hiraishi}'];
export interface HostOperation { name: string; argv: string[]; timeoutSeconds?: number }
/** A command that starts another child (starts names the operation) is never delegable, so it is never passed to a child. */
export type HostCommand = { name: string; path: string; env?: string[]; operations: HostOperation[] } &
  ({ starts?: undefined; delegable?: true } | { starts: string; delegable?: undefined });
/** The settings a configuration can express: what the configuration file sets, or what a caller builds with validateConfig. */
export interface FileConfig {
  networkMode: NetworkMode;
  maxNetworkMode: NetworkMode;
  /** Hosts the allowlist mode admits for GET and HEAD over HTTPS; empty by default. */
  networkAllow: string[];
  /** Hosts no mode admits; empty by default. */
  networkDeny: string[];
  readOnly: string[];
  readWrite: string[];
  maxReadOnly: string[];
  maxReadWrite: string[];
  denyRead: string[];
  /** Names the sandbox may never write below a writable root; .git and .pi by default. */
  protectedNames: string[];
  socatPath?: string;
  hostCommands?: HostCommand[];
  /** Who judges a get request: false means the user does. Model and thinking default to the session's. */
  auditor?: false | AuditorConfig;
  /** When the user is told that a refused definition keeps being asked for. */
  definitionRepeats?: DefinitionRepeats;
}
/**
 * What a session learns from the session that started it. The configuration file cannot set any of it: it arrives
 * through the grants a caller passes, or from the opener of an in-process child. A top-level session has none.
 */
export interface Inheritance {
  /** Destinations the parent's user refused. They yield to a grant and can be asked for again with a reason. */
  deniedHosts?: string[];
  /** Destinations the parent's user refused to send to; only GET and HEAD stay open. */
  deniedSendHosts?: string[];
  /** What the sandboxes of the sessions that started this one can write. */
  parentWriteRoots?: string[];
  parentCwd?: string;
  /**
   * Definitions (by sha256) refused in the session that started this one. Here they are not refused: the auditor
   * alone cannot admit them, and the user decides.
   */
  refusedDefinitions?: string[];
  /** The working directory is mounted read-only; a review subagent is opened with it. */
  readOnlyWorkspace?: true;
}
/** The settings a session runs with: its configuration file, and what the session that started it passed down. */
export type Config = FileConfig & Inheritance;

// Names the host's own tools read as control state: repository metadata for git, and pi's project directory.
export const defaultProtectedNames: readonly string[] = ['.git', '.pi'];
/** A setting the configuration may no longer carry; the message tells the operator what to do instead. */
export class ObsoleteSettingError extends Error {
  constructor(message: string) { super(message); this.name = 'ObsoleteSettingError'; }
}
export const isNetworkMode = (value: unknown): value is NetworkMode => ['off', 'allowlist', 'http-get', 'http-all'].includes(value as string);
export const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
export const expand = (path: string) => resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try { return realpathSync(absolute); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A missing or over-long path cannot exist, so resolve its existing parent instead.
    if ((code !== 'ENOENT' && code !== 'ENAMETOOLONG') || dirname(absolute) === absolute) throw error;
    return join(canonicalPath(dirname(absolute)), basename(absolute));
  }
}
const loadedFrom = new Map<string, Set<string>>();
/**
 * Whether a tool's source path names the extension file at `file`. Pi loads an extension by its real path but reports the
 * path it was given, which may be a link. A path that led here once keeps doing so, so an update that moves the link or
 * the file does not disown the tools of a running session.
 */
export function isLoadedFrom(source: string, file: string): boolean {
  if (source === file) return true;
  if (loadedFrom.get(file)?.has(source)) return true;
  try { if (realpathSync(source) !== file) return false; } catch { return false; }
  loadedFrom.set(file, (loadedFrom.get(file) ?? new Set()).add(source));
  return true;
}
/** The most destinations one configuration list may carry. The bridge and the parser use this same number. */
export const HOST_LIST_LIMIT = 64;
/**
 * The most destinations the auditor may admit in one session, and the most one quota request may add. Provisional, and
 * not settings: the session screen, the results and the documents read these two numbers.
 */
export const AUDITOR_HOST_LIMIT = 20;
export const QUOTA_STEP_LIMIT = 20;
/** The longest a network grant may be asked for. */
export const MAX_GRANT_MINUTES = 120;
/**
 * The most refusals a parent may carry to a child. The list travels inside one argv element, and Linux caps a single
 * argument at MAX_ARG_STRLEN (128 KiB): 400 host names of the longest legal length (253 characters) plus quoting stay
 * under 105 KiB, leaving room for the rest of {grants}. The bridge counts the refused and the send-refused destinations
 * together against it; the parser holds each list to it. Longer stops the child.
 */
export const INHERITED_LIST_LIMIT = 400;
/** The most refused definitions a parent may carry to a child: 100 hashes take under 7 KiB of the same argument. */
export const INHERITED_DEFINITION_LIMIT = 100;
const isLiteralAbsolute = (path: string) => path.length <= 4096 && !/[\x00-\x1f\x7f*?[\]{}]/.test(path);
export const isWorkspacePath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && isLiteralAbsolute(value);
// The workspace is both the child cwd and its default read/write root, so it must resolve inside the parent cwd.
export function validateWorkspace(value: unknown, root: string): string {
  if (!isWorkspacePath(value)) throw new Error('Invalid workspace: use a literal absolute path');
  const canonical = canonicalPath(value);
  let directory = false;
  try { directory = statSync(canonical).isDirectory(); } catch { directory = false; }
  if (!directory) throw new Error(`Invalid workspace: not an existing directory: ${value}`);
  if (!within(canonical, canonicalPath(root))) throw new Error(`Invalid workspace: ${value} is outside the parent working directory`);
  return canonical;
}
export const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
const literal = (path: string) => ({ path, literal: true as const });

export function parseJsonc(text: string): unknown {
  return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n\r]*/g, match => match.startsWith('/') ? ' ' : match));
}
// The startup mode a configuration implies when it names only a ceiling: the default mode, but never above the ceiling,
// so a configuration that lowers `maxNetworkMode` alone is not refused for contradicting a default it did not set.
const defaultNetworkMode = (ceiling: NetworkMode): NetworkMode =>
  networkRank('allowlist') <= networkRank(ceiling) ? 'allowlist' : ceiling;
export function validateConfig(value: unknown): FileConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Hiraishi configuration');
  const c = value as Record<string, unknown>;
  if ('allowCwdGitWrite' in c)
    throw new ObsoleteSettingError('The allowCwdGitWrite setting was removed: the sandbox cannot write .git or .pi, so changes to a repository go through a registered host command (hostCommands and hiraishi_host). Remove the setting from the Hiraishi configuration file.');
  const unknown = Object.keys(c).filter(k => !['networkMode', 'maxNetworkMode', 'network', 'readOnly', 'readWrite', 'maxReadOnly', 'maxReadWrite', 'denyRead', 'protectedNames', 'socatPath', 'hostCommands', 'auditor', 'definitionRepeats'].includes(k));
  if (unknown.length) throw new Error(`Invalid Hiraishi configuration: unknown setting ${unknown.join(', ')}`);
  if (c.networkMode !== undefined && !isNetworkMode(c.networkMode) || c.maxNetworkMode !== undefined && !isNetworkMode(c.maxNetworkMode))
    throw new Error('Invalid Hiraishi configuration: networkMode and maxNetworkMode take off, allowlist, http-get or http-all');
  const maxNetworkMode = (c.maxNetworkMode as NetworkMode) ?? 'http-all';
  const result: FileConfig = { networkMode: defaultNetworkMode(maxNetworkMode), maxNetworkMode, networkAllow: [], networkDeny: [], readOnly: [], readWrite: [], maxReadOnly: [], maxReadWrite: [], denyRead: [], protectedNames: [...defaultProtectedNames] };
  if (c.networkMode !== undefined) result.networkMode = c.networkMode as NetworkMode;
  if (c.network !== undefined) {
    const network = c.network;
    if (!network || typeof network !== 'object' || Array.isArray(network)) throw new Error('Invalid network: expected an object with allow and deny');
    const record = network as Record<string, unknown>;
    const extra = Object.keys(record).filter(key => key !== 'allow' && key !== 'deny');
    if (extra.length) throw new Error(`Invalid network: unknown setting ${extra.join(', ')}`);
    result.networkAllow = validateHostList(record.allow, 'network.allow');
    result.networkDeny = validateHostList(record.deny, 'network.deny');
  }
  if (c.protectedNames !== undefined) result.protectedNames = validateProtectedNames(c.protectedNames);
  if (c.auditor !== undefined) result.auditor = validateAuditor(c.auditor);
  if (c.definitionRepeats !== undefined) result.definitionRepeats = validateDefinitionRepeats(c.definitionRepeats);
  if (networkRank(result.networkMode) > networkRank(result.maxNetworkMode)) throw new Error('Invalid Hiraishi configuration: networkMode cannot exceed maxNetworkMode');
  for (const name of ['readOnly', 'readWrite', 'maxReadOnly', 'maxReadWrite', 'denyRead'] as const) {
    const values = c[name] ?? [];
    if (!Array.isArray(values) || values.length > 64 || values.some(p => typeof p !== 'string' || p.length > 4096 ||
        !p.length || !(isAbsolute(p) || p.startsWith('~/')) || /[\x00-\x1f\x7f*?[\]{}]/.test(p))) throw new Error(`Invalid ${name}: use literal absolute paths or ~/ paths`);
    result[name] = values.map(p => canonicalPath(expand(p)));
  }
  if (c.socatPath !== undefined) {
    if (typeof c.socatPath !== 'string' || !isAbsolute(c.socatPath) || /[\x00-\x1f\x7f]/.test(c.socatPath)) throw new Error('Invalid socatPath');
    result.socatPath = existsSync(c.socatPath) ? realpathSync(c.socatPath) : c.socatPath;
  }
  if (c.hostCommands !== undefined) result.hostCommands = validateHostCommands(c.hostCommands);
  return result;
}

const protectedNameLimit = 16;
function validateProtectedNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > protectedNameLimit) throw new Error(`Invalid protectedNames: expected an array of up to ${protectedNameLimit} names`);
  return [...new Set(value.map((name): string => {
    if (typeof name !== 'string' || !name.length || name.length > 128 || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name))
      throw new Error('Invalid protectedNames: each entry must be one file or directory name');
    return name;
  }))];
}

// The auditor is the judge of get requests. Its model and thinking are configuration only: a caller that could name
// the judge could choose who approves its own request.
function validateAuditor(value: unknown): false | AuditorConfig {
  if (value === false) return false;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid auditor: expected false or an object with model and thinking');
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter(key => key !== 'model' && key !== 'thinking');
  if (extra.length) throw new Error(`Invalid auditor: unknown setting ${extra.join(', ')}`);
  const config: AuditorConfig = {};
  if (record.model !== undefined) {
    const model = record.model;
    if (typeof model !== 'string' || /\s/.test(model)) throw new Error('Invalid auditor.model: use provider/model');
    const slash = model.indexOf('/');
    if (slash <= 0 || slash === model.length - 1) throw new Error('Invalid auditor.model: use provider/model');
    config.provider = model.slice(0, slash); config.id = model.slice(slash + 1);
  }
  if (record.thinking !== undefined) {
    if (!auditorThinkingLevels.includes(record.thinking as AuditorThinking)) throw new Error('Invalid auditor.thinking: use minimal, low, medium, high, xhigh or max');
    config.thinking = record.thinking as AuditorThinking;
  }
  return config;
}
function validateDefinitionRepeats(value: unknown): DefinitionRepeats {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid definitionRepeats: expected an object with count and minutes');
  const record = value as Record<string, unknown>;
  const extra = Object.keys(record).filter(key => key !== 'count' && key !== 'minutes');
  if (extra.length) throw new Error(`Invalid definitionRepeats: unknown setting ${extra.join(', ')}`);
  const { count = DEFAULT_DEFINITION_REPEATS.count, minutes = DEFAULT_DEFINITION_REPEATS.minutes } = record;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 100) throw new Error('Invalid definitionRepeats.count: use a whole number from 1 to 100');
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw new Error('Invalid definitionRepeats.minutes: use a number above 0 and at most 1440');
  return { count, minutes };
}
const hostName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const hostEnvName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const hostPlaceholderSet = new Set<string>(hostPlaceholders);
function validateHostCommands(value: unknown): HostCommand[] {
  if (!Array.isArray(value) || value.length > 16) throw new Error('Invalid hostCommands: expected an array of at most 16 commands');
  const seen = new Set<string>();
  return value.map((entry): HostCommand => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid hostCommands entry');
    const command = entry as Record<string, unknown>;
    if (Object.keys(command).some(key => !['name', 'path', 'starts', 'env', 'delegable', 'operations'].includes(key))) throw new Error('Invalid hostCommands entry');
    if (typeof command.name !== 'string' || !hostName.test(command.name)) throw new Error('Invalid hostCommands name: use 1-64 of a-z, 0-9, - or _');
    if (seen.has(command.name)) throw new Error(`Duplicate hostCommands name: ${command.name}`);
    seen.add(command.name);
    if (typeof command.path !== 'string' || !isAbsolute(command.path) || /[\x00-\x1f\x7f]/.test(command.path)) throw new Error('Invalid hostCommands path: use an absolute path');
    if (command.starts !== undefined && (typeof command.starts !== 'string' || !hostName.test(command.starts))) throw new Error('Invalid hostCommands starts');
    if (command.delegable !== undefined && typeof command.delegable !== 'boolean') throw new Error('Invalid hostCommands delegable: use a boolean');
    if (command.delegable === true && command.starts !== undefined) throw new Error(`hostCommands ${command.name} cannot be delegable and start another child`);
    if (command.env !== undefined && (!Array.isArray(command.env) || command.env.length > 32 || command.env.some(name => typeof name !== 'string' || !hostEnvName.test(name))))
      throw new Error('Invalid hostCommands env: use up to 32 environment variable names matching [A-Za-z_][A-Za-z0-9_]*');
    if (!Array.isArray(command.operations) || !command.operations.length || command.operations.length > 32) throw new Error('Invalid hostCommands operations: expected 1-32 entries');
    const names = new Set<string>();
    const operations = command.operations.map((item): HostOperation => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid hostCommands operation');
      const operation = item as Record<string, unknown>;
      if (Object.keys(operation).some(key => !['name', 'argv', 'timeoutSeconds'].includes(key))) throw new Error('Invalid hostCommands operation');
      if (typeof operation.name !== 'string' || !hostName.test(operation.name)) throw new Error('Invalid hostCommands operation name');
      if (names.has(operation.name)) throw new Error(`Duplicate hostCommands operation: ${operation.name}`);
      names.add(operation.name);
      if (!Array.isArray(operation.argv) || !operation.argv.length || operation.argv.length > 64 ||
          operation.argv.some(arg => typeof arg !== 'string' || !arg.length || arg.length > 4096 || /[\x00\x1f\x7f]/.test(arg))) throw new Error('Invalid hostCommands argv: expected 1-64 non-empty strings');
      for (const arg of operation.argv as string[]) {
        if (/[{}]/.test(arg) && !/^\{[a-z]+\}$/.test(arg)) throw new Error(`Invalid hostCommands argument: placeholders must fill the whole argument (${arg})`);
        const placeholders = arg.match(/\{[a-z]+\}/g) ?? [];
        if (placeholders.some(name => !hostPlaceholderSet.has(name))) throw new Error(`Invalid hostCommands placeholder in ${arg}`);
        if (command.delegable === true && placeholders.some(name => name === '{hiraishi}' || name === '{grants}'))
          throw new Error(`hostCommands ${command.name} is delegable and cannot use {hiraishi} or {grants}`);
      }
      if (command.starts === operation.name && !(operation.argv as string[]).includes('{grants}')) throw new Error('hostCommands starts must pass {grants} so the child cannot bypass the session ceiling');
      if ((operation.argv as string[]).includes('{hiraishi}') && !(operation.argv as string[]).includes('{grants}'))
        throw new Error('hostCommands operations that start {hiraishi} must pass {grants} so the child inherits the session ceiling');
      const timeoutSeconds = operation.timeoutSeconds;
      if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || (timeoutSeconds as number) < 1 || (timeoutSeconds as number) > 3600)) throw new Error('Invalid hostCommands timeoutSeconds');
      return { name: operation.name, argv: operation.argv as string[], ...(timeoutSeconds !== undefined ? { timeoutSeconds: timeoutSeconds as number } : {}) };
    });
    if (command.starts !== undefined && !names.has(command.starts as string)) throw new Error('hostCommands starts must name an operation');
    const role = command.starts !== undefined ? { starts: command.starts as string } : command.delegable === true ? { delegable: true as const } : {};
    return { name: command.name, path: command.path, ...role, ...(command.env !== undefined ? { env: [...new Set(command.env as string[])] } : {}), operations };
  });
}
export function loadConfig(path: string): FileConfig {
  try { return validateConfig(parseJsonc(readFileSync(path, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return validateConfig({}); throw error; }
}

export type Grants = Partial<Pick<FileConfig, 'networkMode' | 'maxNetworkMode' | 'readOnly' | 'readWrite' | 'denyRead'>> & {
  hostCommands?: string[];
  replace?: Partial<Pick<FileConfig, 'readOnly' | 'readWrite'>>;
  /** Canonical workspace the child must start in; the child verifies it itself. */
  expectedCwd?: string;
  /** Drop host commands for this session so a delegated child cannot delegate again. */
  noHostCommands?: boolean;
  /** Present when another session's host bridge started this one; see ParentSession. */
  parent?: ParentSession;
  /** Destinations the parent's user refused, carried by the bridge so the child can bounce a first request for them. */
  deniedHosts?: string[];
  /** Destinations the parent's user refused to send to; the child refuses sending to them as its parent does. */
  deniedSendHosts?: string[];
  /** What the top-level user typed, passed down by the bridge. A child records no instructions of its own. */
  instructions?: InstructionSet;
  /** Definitions the parent refused, by sha256; the child puts them to a user dialog, relayed to the parent for a worker. */
  refusedDefinitions?: string[];
};
// What a session started by another session's host bridge learns about the session that started it. It travels inside
// the {grants} JSON, which every operation that starts a child must pass and which the bridge always rewrites, so it
// reaches the child whatever shape the operator's template has (a wrapper script, env -S, positional arguments).
// Its presence alone says the session is a delegated child. The protected names come from this session, not from the
// configuration the child reads: a child that reads a different file must still keep what its parent protects.
// The write roots are every directory the sandboxes of the starting session (and of its own parents) can write: a host
// operation the child runs must not find its programs there, although the child itself cannot write them. The working
// directory is the one place the child may run a host operation: anywhere below it, that sandbox could have
// planted a repository the protected names do not cover. The route is written by the starting session's bridge alone: a
// parent a caller writes into {grants} is rebuilt and never reaches the child, so the socket and token in a child's
// grants are always the ones the bridge issued.
export interface ParentRoute { socket: string; token: string }
export interface ParentSession { protectedNames: string[]; writeRoots?: string[]; cwd?: string; route?: ParentRoute }
/**
 * The network a session has: the mode in force now, which a child may start with unasked, and the highest mode the
 * session may reach, which no dialog goes past. The two travel together so a check cannot take one for the other.
 * mode is never above max.
 */
export interface SessionNetwork { mode: NetworkMode; max: NetworkMode }
export interface Ceiling { network: SessionNetwork; readOnly: string[]; readWrite: string[] }
// Narrowest first: every ceiling check compares these ranks (off < allowlist < http-get < http-all).
const networkModes = ['off', 'allowlist', 'http-get', 'http-all'] as const;
export const networkRank = (mode: NetworkMode) => networkModes.indexOf(mode);
export const narrowerMode = (a: NetworkMode, b: NetworkMode): NetworkMode => networkRank(a) <= networkRank(b) ? a : b;
/** Whether a requested mode is above a limit: the session's current mode (the user decides) or its ceiling (refused). */
export const exceedsNetworkCeiling = (requested: NetworkMode | undefined, limit: NetworkMode): boolean =>
  requested !== undefined && networkRank(requested) > networkRank(limit);
/** The network a configuration starts a session with, for a check made before any session runs. Such a check reads
 * only max: grants may still change the mode a session starts with. */
export const configuredNetwork = (config: FileConfig): SessionNetwork => ({ mode: config.networkMode, max: config.maxNetworkMode });
const writeCeiling = (config: FileConfig, cwd: string | undefined) => [...config.readWrite, ...config.maxReadWrite, ...(cwd ? [cwd] : [])];
// The ceiling a session may use. A running session passes its own network, so the mode it has now travels with the
// ceiling and a caller compares a child against the right one.
export const ceilingOf = (config: FileConfig, cwd: string | undefined, network: SessionNetwork): Ceiling => ({
  network,
  readOnly: [...config.readOnly, ...config.maxReadOnly, ...config.maxReadWrite, ...(cwd ? [cwd] : [])],
  readWrite: writeCeiling(config, cwd),
});

/**
 * Every directory that a sandbox of this session, of a subagent it may start without asking, or of the sessions that
 * started it can write. What the host runs outside a sandbox must not be found there.
 */
export const sandboxReach = (config: Config, cwd: string): string[] =>
  [...new Set([...writeCeiling(config, cwd), ...(config.parentWriteRoots ?? [])])];
/**
 * The place through which an agent can decide what is at this path: the path itself or a link on the way to it, even when
 * the path ends outside the reach. undefined when there is none. Throws when the path cannot be followed.
 */
export function reachedAt(path: string, reach: readonly string[]): string | undefined {
  // sandboxPaths refuses a write grant on a system directory, so a reach of `/` does not cover one.
  const reached = (place: string) => reach.some(root => within(place, root)) && !systemWriteRoots.some(root => within(place, root));
  const parts = (text: string) => text.split(sep).filter(Boolean);
  let real: string = sep, links = 0;
  const rest = parts(resolve(path));
  while (rest.length) {
    const next = join(real, rest.shift()!);
    if (reached(next)) return next;
    if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) { real = next; continue; }
    if (++links > 40) throw new Error(`Too many links: ${path}`);
    const target = readlinkSync(next);
    rest.unshift(...parts(target));
    if (isAbsolute(target)) real = sep;
  }
  return undefined;
}
/**
 * The PATH entries the host may look programs up in, as real paths, so a link swapped later cannot lead a lookup
 * elsewhere. Dropped are relative entries and those in the reach (a virtualenv or node_modules/.bin in the project). An
 * entry that cannot be used at all, because it is unreadable or holds a colon, is in neither list.
 */
export function hostPath(entries: readonly string[], reach: readonly string[]): { kept: string[]; dropped: string[] } {
  const kept = new Set<string>(), dropped = new Set<string>();
  for (const entry of entries) {
    try {
      if (!isAbsolute(entry) || reachedAt(entry, reach) !== undefined) { dropped.add(entry); continue; }
      const path = canonicalPath(entry);
      if (!path.includes(':')) kept.add(path);
    } catch { /* not usable */ }
  }
  return { kept: [...kept], dropped: [...dropped] };
}
/** What to tell about the entries hostPath dropped, when a program was not found or may not have been. */
export const droppedPathNote = (dropped: readonly string[]): string => {
  if (!dropped.length) return '';
  const named = dropped.slice(0, 5).map(entry => JSON.stringify(entry)).join(', ') + (dropped.length > 5 ? ` and ${dropped.length - 5} more` : '');
  return `PATH was used without ${named}, because an agent can write there or the entry is relative. A program that is needed from there has to be installed outside the working directory, readWrite and maxReadWrite.`;
};
/** Why hostPath kept nothing, for a program that is then not started. */
export const noHostPath = (dropped: readonly string[]): string =>
  `${dropped.length ? `No usable PATH entry is left. ${droppedPathNote(dropped)}` : "pi's PATH has no usable entry."} The user can start pi with a PATH that has a directory no agent can write.`;
/** pi's own PATH. */
export const pathEntries = (): string[] => process.env.PATH ? process.env.PATH.split(':') : [];

const PARENT_WRITE_ROOTS = 256;
// A Unix socket path fits the 108 bytes of sun_path with its terminating null. The route server refuses to hand out a
// longer path (the child would reject it and could not start), and parseParent enforces the same limit.
export const ROUTE_SOCKET_BYTES = 107;
/** Whether a socket path is one the child's parseParent accepts: absolute, no control characters, at most
 * ROUTE_SOCKET_BYTES. The route server and parseParent both call this, so they cannot drift apart. */
export const validRouteSocket = (path: unknown): path is string =>
  typeof path === 'string' && path.startsWith('/') && !/[\p{Cc}]/u.test(path) && Buffer.byteLength(path, 'utf8') <= ROUTE_SOCKET_BYTES;
function parseParent(value: unknown): ParentSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid --hiraishi-grants: parent must be an object');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !['protectedNames', 'writeRoots', 'cwd', 'route'].includes(key)) || !('protectedNames' in record))
    throw new Error('Invalid --hiraishi-grants: parent takes the protectedNames, writeRoots, cwd and route of the session that started it');
  let protectedNames;
  try { protectedNames = validateProtectedNames(record.protectedNames); }
  catch (error) { throw new Error(`Invalid --hiraishi-grants: parent ${(error as Error).message}`); }
  const absolute = (path: unknown) => typeof path === 'string' && path.startsWith('/') && !/[\p{Cc}]/u.test(path);
  const parent: ParentSession = { protectedNames };
  if ('writeRoots' in record) {
    const writeRoots = pathList(record.writeRoots, 'parent.writeRoots');
    if (writeRoots.length > PARENT_WRITE_ROOTS || writeRoots.some(root => !absolute(root)))
      throw new Error(`Invalid --hiraishi-grants: parent.writeRoots must be at most ${PARENT_WRITE_ROOTS} absolute paths`);
    parent.writeRoots = [...new Set(writeRoots as string[])];
  }
  if ('cwd' in record) {
    if (!absolute(record.cwd)) throw new Error('Invalid --hiraishi-grants: parent.cwd must be an absolute path');
    parent.cwd = record.cwd as string;
  }
  if ('route' in record) {
    const route = record.route as Record<string, unknown> | null;
    if (!route || typeof route !== 'object' || Array.isArray(route) ||
        Object.keys(route).some(key => !['socket', 'token'].includes(key)) ||
        !validRouteSocket(route.socket) ||
        typeof route.token !== 'string' || !/^[0-9a-f]{64}$/.test(route.token))
      throw new Error(`Invalid --hiraishi-grants: parent.route must be { socket: an absolute path of at most ${ROUTE_SOCKET_BYTES} bytes, token: 64 lower-case hex characters }`);
    parent.route = { socket: route.socket, token: route.token };
  }
  return parent;
}

const pathList = (value: unknown, name: string) => {
  if (!Array.isArray(value)) throw new Error(`Invalid --hiraishi-grants: ${name} must be an array`);
  return value;
};

// Caller-supplied session grants (--hiraishi-grants). socatPath stays host-controlled.
/**
 * A session a caller started (a host command child) carries its grants on the command line. That is the one signal that
 * survives into the child process; the in-process children are made with `delegated` already set by their opener.
 */
export const startedByCaller = (rawGrants: unknown): boolean => typeof rawGrants === 'string' && rawGrants.trim() !== '';

export function parseGrants(json: string): Grants {
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { throw new Error('Invalid --hiraishi-grants: not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid --hiraishi-grants: expected a JSON object');
  const raw = value as Record<string, unknown>;
  if ('socatPath' in raw) throw new Error('Invalid --hiraishi-grants: socatPath cannot be set from the command line');
  if ('maxReadOnly' in raw || 'maxReadWrite' in raw) throw new Error('Invalid --hiraishi-grants: maxReadOnly and maxReadWrite are configuration-only ceilings');
  if ('network' in raw) throw new Error('Invalid --hiraishi-grants: the network allow and deny lists are configuration-only');
  if ('auditor' in raw) throw new Error('Invalid --hiraishi-grants: the auditor is configuration-only');
  if ('definitionRepeats' in raw) throw new Error('Invalid --hiraishi-grants: definitionRepeats is configuration-only');
  const { replace, cwd: expectedCwd, noHostCommands, hostCommands, parent, deniedHosts, deniedSendHosts, instructions, refusedDefinitions, ...rest } = raw;
  if (expectedCwd !== undefined && (typeof expectedCwd !== 'string' || !isAbsolute(expectedCwd))) throw new Error('Invalid --hiraishi-grants: cwd must be an absolute path');
  if (noHostCommands !== undefined && typeof noHostCommands !== 'boolean') throw new Error('Invalid --hiraishi-grants: noHostCommands must be a boolean');
  if (hostCommands !== undefined && (!Array.isArray(hostCommands) || hostCommands.length > 16 || hostCommands.some(name => typeof name !== 'string' || !hostName.test(name))))
    throw new Error('Invalid --hiraishi-grants: hostCommands must be an array of configured command names');
  if ('allowCwdGitWrite' in rest) throw new Error('Invalid --hiraishi-grants: allowCwdGitWrite was removed; the sandbox does not write .git or .pi');
  let carriedDenials: string[] | undefined;
  let carriedSendDenials: string[] | undefined;
  try {
    if (deniedHosts !== undefined) carriedDenials = validateHostList(deniedHosts, 'deniedHosts', INHERITED_LIST_LIMIT);
    if (deniedSendHosts !== undefined) carriedSendDenials = validateHostList(deniedSendHosts, 'deniedSendHosts', INHERITED_LIST_LIMIT);
  } catch (error) { throw new Error(`Invalid --hiraishi-grants: ${(error as Error).message}`); }
  for (const name of ['readOnly', 'readWrite', 'denyRead'] as const) if (name in rest) pathList(rest[name], name);
  const config = validateConfig(rest);
  const grants: Grants = {};
  if ('networkMode' in rest) grants.networkMode = config.networkMode;
  if ('maxNetworkMode' in rest) grants.maxNetworkMode = config.maxNetworkMode;
  if ('readOnly' in rest) grants.readOnly = config.readOnly;
  if ('readWrite' in rest) grants.readWrite = config.readWrite;
  if ('denyRead' in rest) grants.denyRead = config.denyRead;
  if (expectedCwd !== undefined) grants.expectedCwd = canonicalPath(expectedCwd);
  if (noHostCommands !== undefined) grants.noHostCommands = noHostCommands;
  if (parent !== undefined) grants.parent = parseParent(parent);
  if (hostCommands !== undefined) grants.hostCommands = [...new Set(hostCommands as string[])];
  // Only the grant path carries these: they are the destinations the parent's user refused, not a configuration key.
  if (carriedDenials !== undefined) grants.deniedHosts = carriedDenials;
  if (carriedSendDenials !== undefined) grants.deniedSendHosts = carriedSendDenials;
  if (refusedDefinitions !== undefined) {
    if (!Array.isArray(refusedDefinitions) || refusedDefinitions.length > INHERITED_DEFINITION_LIMIT || refusedDefinitions.some(hash => typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)))
      throw new Error(`Invalid --hiraishi-grants: refusedDefinitions must be at most ${INHERITED_DEFINITION_LIMIT} sha256 hashes in lower-case hex`);
    grants.refusedDefinitions = [...new Set(refusedDefinitions as string[])];
  }
  if (instructions !== undefined) grants.instructions = parseInstructionSet(instructions);
  if (grants.networkMode && grants.maxNetworkMode && networkRank(grants.networkMode) > networkRank(grants.maxNetworkMode))
    throw new Error('Invalid --hiraishi-grants: networkMode cannot exceed maxNetworkMode');
  if (replace !== undefined) {
    if (!replace || typeof replace !== 'object' || Array.isArray(replace)) throw new Error('Invalid --hiraishi-grants: replace must be an object');
    const exact = replace as Record<string, unknown>;
    if (Object.keys(exact).some(key => !['readOnly', 'readWrite'].includes(key))) throw new Error('Invalid --hiraishi-grants: replace accepts readOnly and readWrite');
    for (const name of ['readOnly', 'readWrite'] as const) {
      if (name in exact && name in rest) throw new Error(`Invalid --hiraishi-grants: use either ${name} or replace.${name}, not both`);
      if (name in exact) pathList(exact[name], `replace.${name}`);
    }
    const validated = validateConfig({ networkMode: 'off', ...exact });
    grants.replace = {
      ...('readOnly' in exact ? { readOnly: validated.readOnly } : {}),
      ...('readWrite' in exact ? { readWrite: validated.readWrite } : {}),
    };
  }
  return grants;
}

// Grants may narrow the session ceiling, add directories, or (via replace) drop baseline directories.
export function ceilingViolations(grants: Grants, ceiling: Ceiling): string[] {
  const violations: string[] = [];
  for (const key of ['networkMode', 'maxNetworkMode'] as const) {
    const value = grants[key];
    if (value && networkRank(value) > networkRank(ceiling.network.max))
      violations.push(`${key} ${value} exceeds the session ceiling ${ceiling.network.max}`);
  }
  for (const name of ['readOnly', 'readWrite'] as const) {
    // The roots stay as they were resolved when the session was configured: resolved again, a root that a sandbox swapped
    // for a link would carry the ceiling to wherever the link leads.
    const roots = ceiling[name];
    for (const path of [...(grants[name] ?? []), ...(grants.replace?.[name] ?? [])]) {
      if (!roots.some(root => within(canonicalPath(path), root)))
        violations.push(`${name} ${path} is outside the session ceiling`);
    }
  }
  return violations;
}

// A host command keep-list may only name configured commands, and never one that starts another child.
function selectHostCommands(baseline: FileConfig, grants: Grants): HostCommand[] | undefined {
  const requested = grants.hostCommands;
  if (requested !== undefined) {
    const configured = new Map((baseline.hostCommands ?? []).map(command => [command.name, command]));
    const names = [...new Set(requested)];
    for (const name of names) {
      const command = configured.get(name);
      if (!command) throw new Error(`Invalid --hiraishi-grants: unknown host command ${name}`);
      if (command.starts) throw new Error(`Invalid --hiraishi-grants: host command ${name} starts another child and cannot be delegated`);
    }
    return names.length ? names.map(name => configured.get(name)!) : undefined;
  }
  return grants.noHostCommands ? undefined : baseline.hostCommands;
}

// Unspecified fields inherit the baseline. Directory grants are additive unless replace names them explicitly;
// denyRead only ever grows. An explicit grant ceiling (maxNetworkMode, else networkMode) caps the session; a value
// above the configured maximum is only reached after the user approves it. Paths are canonicalized here so a later
// symlink swap is detectable at startup. The baseline is a configuration, not a session: everything a session inherits
// comes from the grants, and an inherited field on the baseline is ignored.
export function mergeGrants(baseline: FileConfig, grants: Grants): Config {
  const unique = (paths: string[]) => [...new Set(paths.map(canonicalPath))];
  const ceiling = grants.maxNetworkMode ?? grants.networkMode ?? baseline.maxNetworkMode;
  const start = grants.networkMode ?? baseline.networkMode;
  const hostCommands = selectHostCommands(baseline, grants);
  return {
    networkMode: networkRank(start) <= networkRank(ceiling) ? start : ceiling,
    maxNetworkMode: ceiling,
    // The destination lists carry over from the configuration alone: no grant may add a host.
    networkAllow: baseline.networkAllow,
    networkDeny: baseline.networkDeny,
    deniedHosts: grants.deniedHosts ?? [],
    deniedSendHosts: grants.deniedSendHosts ?? [],
    ...(grants.refusedDefinitions?.length ? { refusedDefinitions: grants.refusedDefinitions } : {}),
    readOnly: grants.replace?.readOnly !== undefined ? unique(grants.replace.readOnly) : unique([...baseline.readOnly, ...(grants.readOnly ?? [])]),
    readWrite: grants.replace?.readWrite !== undefined ? unique(grants.replace.readWrite) : unique([...baseline.readWrite, ...(grants.readWrite ?? [])]),
    // A host-launched child gets exactly the grants the parent passed, so its own configuration cannot widen them.
    maxReadOnly: grants.noHostCommands ? [] : unique(baseline.maxReadOnly),
    maxReadWrite: grants.noHostCommands ? [] : unique(baseline.maxReadWrite),
    denyRead: unique([...baseline.denyRead, ...(grants.denyRead ?? [])]),
    // A child keeps every name its parent protects and may only add its own configuration's names.
    protectedNames: grants.parent ? [...new Set([...grants.parent.protectedNames, ...baseline.protectedNames])] : baseline.protectedNames,
    ...(grants.parent?.writeRoots?.length ? { parentWriteRoots: grants.parent.writeRoots } : {}),
    ...(grants.parent?.cwd !== undefined ? { parentCwd: grants.parent.cwd } : {}),
    socatPath: baseline.socatPath,
    ...(baseline.auditor !== undefined ? { auditor: baseline.auditor } : {}),
    ...(baseline.definitionRepeats !== undefined ? { definitionRepeats: baseline.definitionRepeats } : {}),
    ...(hostCommands ? { hostCommands } : {}),
  };
}
// "Start with baseline" keeps every restriction the request asked for while dropping its additions.
export function restrictGrants(baseline: FileConfig, grants: Grants): Config {
  const ceiling = ceilingOf(baseline, undefined, configuredNetwork(baseline));
  const requested = grants.maxNetworkMode ?? grants.networkMode;
  const lowered = requested && networkRank(requested) < networkRank(baseline.maxNetworkMode) ? requested : baseline.maxNetworkMode;
  const replace = grants.replace && ceilingViolations({ replace: grants.replace }, ceiling).length === 0 ? grants.replace : undefined;
  return mergeGrants({ ...baseline, maxNetworkMode: lowered }, {
    ...(replace ? { replace } : {}),
    ...(grants.deniedHosts ? { deniedHosts: grants.deniedHosts } : {}),
    ...(grants.deniedSendHosts ? { deniedSendHosts: grants.deniedSendHosts } : {}),
    ...(grants.refusedDefinitions ? { refusedDefinitions: grants.refusedDefinitions } : {}),
    ...(grants.denyRead ? { denyRead: grants.denyRead } : {}),
    ...(grants.hostCommands ? { hostCommands: grants.hostCommands } : {}),
    ...(grants.noHostCommands ? { noHostCommands: true } : {}),
    ...(grants.parent ? { parent: grants.parent } : {}),
  });
}

const systemWriteRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/proc', '/sys', '/dev', '/run'];
const systemReadPaths = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/pki', '/etc/ld.so.cache', '/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf'];
export const privateAddressRanges = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '2001:db8::/32'];
// A list entry, and a destination the proxy reports, in the one spelling the network rules compare: lower case, no
// trailing dot, no port. undefined for anything that is not a public DNS name — a literal IP, localhost, a single label,
// or a value that carries a path, port or credentials. SRT's resolved-address guard exempts literal IPs and localhost,
// so this check cannot be left to SRT.
export function normalizeHost(host: unknown): string | undefined {
  // A wildcard is not a host name: the URL parser would take it and the entry would silently match nothing.
  if (typeof host !== 'string' || !host.length || /[*?\s]/.test(host)) return undefined;
  try {
    const url = new URL(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`);
    if (url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) return undefined;
    const normalized = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (normalized.length > 253 || normalized.startsWith('.') || isIP(normalized)) return undefined;
    if (normalized === 'localhost' || normalized.endsWith('.localhost') || !normalized.includes('.')) return undefined;
    if (normalized.split('.').some(label => !label || label.length > 63)) return undefined;
    return normalized;
  } catch { return undefined; }
}
function validateHostList(value: unknown, name: string, limit = HOST_LIST_LIMIT): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) throw new Error(`Invalid ${name}: expected an array of up to ${limit} hostnames`);
  return [...new Set(value.map(entry => {
    const host = normalizeHost(entry);
    if (!host) throw new Error(`Invalid ${name}: each entry must be one public DNS hostname (no scheme, port, IP address or wildcard)`);
    return host;
  }))];
}
export const NETWORK_DENIAL_GUIDANCE = 'When sandbox network access is denied, choose one: go on without the destination; add the host to network.allow in the configuration; ask hiraishi_request for the host (get for reads, which the auditor decides, or send for any method, which the user decides); or raise the session network mode (/hiraishi-network allowlist for the listed hosts, http-get for any public host with GET and HEAD, http-all for any host and method). The user changes the mode and the configuration; never change permissions yourself, and do not repeat the same request unchanged. Forms no mode opens stay refused whatever the mode: IP literals, localhost and single-label names, network.deny, a GET or HEAD with a body, CONNECT tunnels and upgrades. Do not ask for a mode change for those.';

// A child started by a caller may or may not carry hiraishi_request: a review subagent has no request tool, a work
// subagent and a host command child do. Both sentences are built from the two fragments below, so the guidance without a
// refusal and the closing of a refusal report cannot disagree about which route a child has.
const childHasRequest = 'If this session has hiraishi_request, ask it for the destination there: the auditor decides a get, and a send is a user\'s decision (a subagent returns it to the caller)';
const childNoRequest = 'return the blocked operation and the permission it needs to the caller';
export const SUBAGENT_NETWORK_DENIAL_GUIDANCE = `Network access was denied in a session that was started by a caller. ${childHasRequest} instead of repeating the command. Otherwise ${childNoRequest}. The mode and the configuration are the caller user's decisions. Forms no mode opens (IP literals, localhost and single-label names, network.deny, a body on GET or HEAD, CONNECT tunnels, upgrades) stay refused; do not request a mode change for them.`;
export const networkDenialGuidance = (delegated = false) => delegated ? SUBAGENT_NETWORK_DENIAL_GUIDANCE : NETWORK_DENIAL_GUIDANCE;

export type NetworkStage = 'connect' | 'request';
/** The refusals a child starts with: the parent's own and the ones this session's user made, without duplicates. */
export const inheritedRefusals = (configured: readonly string[], refused: readonly string[]): string[] => [...new Set([...configured, ...refused])];
/**
 * A destination a decision admitted for a while: `send` admits every method, `get` only GET and HEAD. Memory only. Who
 * decided the row is the host's own business and does not travel with it: the runner admits a grant, it does not judge it.
 */
export type NetworkGrant = { host: string; expiresAt: number; effect: 'get' | 'send' };
/** Why a destination was refused. The request tool asks the auditor only for `not-listed`. */
export type NetworkDenialCode = 'mode-off' | 'destination' | 'user-denied' | 'user-denied-send' | 'deny-list' | 'inherited' | 'expired' | 'port' | 'tunnel' | 'upgrade' | 'body' | 'method' | 'not-listed' | 'no-target';
/** One refusal as the result text needs it. This is the one definition of the shape; protocol.ts builds on it. */
export type NetworkRefusal = { code: NetworkDenialCode; target: string; count?: number };
/** What a refused destination means and what still opens it, per classification. One line per code, one place to edit. */
export const networkDenialActions: Record<NetworkDenialCode, string> = {
  'not-listed': 'not in the allow list. The host can be added to network.allow in the configuration, asked for with hiraishi_request where that tool is available, or admitted by raising the mode to http-get (GET and HEAD) or http-all (any method); the user raises the mode.',
  expired: 'the grant for it has expired. Ask hiraishi_request for the same effect again (get, or send for the methods that change the remote) where that tool is available; a get the auditor granted can be extended instead, with the marker 延長 <minutes> and a reason.',
  'deny-list': 'on network.deny. No mode and no grant opens it.',
  'user-denied': 'refused by the user in this session. Do not ask for it again in this session.',
  'user-denied-send': 'refused for sending by the user in this session; GET and HEAD to it are still admitted. Do not ask to send to it again, and do not repeat the method that was refused.',
  inherited: "refused by the user in the session that started this one. Ask hiraishi_request for it with a reason where that tool is available: the first request is bounced, and the user decides the reasoned one.",
  'mode-off': 'external network is off. Nothing passes until the user turns the mode on.',
  port: 'the allow list admits HTTPS on port 443 only. http-get and http-all admit any port; the user raises the mode.',
  method: 'this method is not admitted here (GET and HEAD only, on the allow list and http-get). Ask hiraishi_request for a send grant for this host, which the user decides, where that tool is available; or have the user raise the mode to http-all.',
  destination: 'not a public DNS hostname (IP literals, localhost and single-label names are never admitted). No mode opens it.',
  body: 'a GET or HEAD with a body is never admitted. No mode opens it.',
  tunnel: 'a CONNECT tunnel is never admitted. No mode opens it.',
  upgrade: 'an upgrade request is never admitted. No mode opens it.',
  'no-target': 'the proxy could not name the destination. No mode opens it.',
};
const REFUSAL_LINE_LIMIT = 8;
const refusalHeader = '[Hiraishi: network access was refused while this tool was running.]';
const refusalClosing = 'Do not repeat the same request unchanged: change what is asked for, or go on without it.';
const refusalChildClosing = ` ${childHasRequest}; otherwise ${childNoRequest}.`;
/**
 * The refusal text for one tool call: every destination with its reason and the one route that still reaches it, then the
 * refusals that belonged to no single running command. Both lists carry the same shape, so the runner's error path and
 * the tools build the same text.
 */
export function networkRefusalReport(attributed: readonly NetworkRefusal[], unattributed: readonly NetworkRefusal[] = [], delegated = false): string {
  const line = (entry: NetworkRefusal, unknown: boolean) =>
    `  ${unknown ? '[attribution unknown] ' : ''}${entry.target}: ${networkDenialActions[entry.code]}${entry.count !== undefined && entry.count > 1 ? ` (${entry.count} refusals)` : ''}`;
  // A loop that reaches many destinations must not push the command's own output out of the result: the destinations are
  // counted (one line each) and the list is capped, so the first few and the total are what the model reads.
  const lines = [...attributed.map(entry => line(entry, false)), ...unattributed.map(entry => line(entry, true))];
  const shown = lines.slice(0, REFUSAL_LINE_LIMIT);
  const more = lines.length - shown.length;
  return [refusalHeader, ...shown, ...(more ? [`  ...and ${more} more destination${more === 1 ? '' : 's'}.`] : []),
    delegated ? refusalClosing + refusalChildClosing : refusalClosing].join('\n');
}
/** Everything the network decision reads. The runner fills both call sites from the same session values. */
export interface NetworkQuery {
  mode: NetworkMode;
  stage: NetworkStage;
  /** Destination host as the proxy reports it (connect) or evaluated it (request). */
  host: unknown;
  port?: number;
  method?: string;
  /** A GET or HEAD that the client declared a body for; resolved by the caller from SRT's unshownBody. */
  hasBody?: boolean;
  upgraded?: boolean;
  /** Whether the request came through terminated TLS; the lists and grants admit HTTPS only. */
  tls?: boolean;
  allow: readonly string[];
  deny: readonly string[];
  /** Destinations the user refused in this session: refused like the deny list, in every mode. */
  deniedHosts?: readonly string[];
  /** Destinations the user refused to send to: only the methods other than GET and HEAD are closed. */
  deniedSend?: readonly string[];
  /** Destinations the parent's user refused: refused unless a grant for it is in force. */
  inherited?: readonly string[];
  /** Every grant row, expired ones included: admission is `expiresAt > now`, and the row is what says "expired". */
  grants?: readonly NetworkGrant[];
  now?: number;
  delegated?: boolean;
}
export type NetworkVerdict =
  | { allow: true; by: 'mode'; host: string }
  | { allow: true; by: 'grant'; host: string; effect: NetworkGrant['effect'] }
  | { allow: false; code: NetworkDenialCode; reason: string };
const denyVerdict = (code: NetworkDenialCode, cause: string, delegated?: boolean): NetworkVerdict => ({ allow: false, code, reason: `${cause} ${networkDenialGuidance(delegated)}` });

type ModeDecision = { allow: true } | { allow: false; code: 'port' | 'method' | 'not-listed'; cause: string };
const modeDecision = (query: NetworkQuery, host: string): ModeDecision => {
  const label = `Hiraishi network mode ${query.mode}`;
  if (query.stage === 'connect') {
    if (query.mode !== 'allowlist') return { allow: true };
    if (query.port !== 443) return { allow: false, code: 'port', cause: `${label}: the allow list admits HTTPS on port 443 only.` };
    return query.allow.includes(host) ? { allow: true } : { allow: false, code: 'not-listed', cause: `${label}: ${host} is not in the allow list.` };
  }
  const get = query.method === 'GET' || query.method === 'HEAD';
  if (query.mode === 'http-all') return { allow: true };
  if (query.mode === 'http-get') return get ? { allow: true } : { allow: false, code: 'method', cause: `${label}: ${query.method ?? 'this method'} is not allowed; only GET and HEAD are admitted.` };
  if (query.port !== 443 || !query.tls) return { allow: false, code: 'port', cause: `${label}: the allow list admits HTTPS on port 443 only.` };
  if (!get) return { allow: false, code: 'method', cause: `${label}: ${query.method ?? 'this method'} is not allowed; only GET and HEAD are admitted.` };
  return query.allow.includes(host) ? { allow: true } : { allow: false, code: 'not-listed', cause: `${label}: ${host} is not in the allow list.` };
};
/** The key of one grant row: a destination and an effect hold their own expiry. The session and the runner agree on it. */
export const grantKey = (host: string, effect: NetworkGrant['effect']): string => `${host}\t${effect}`;
/** Whether one grant would admit this request, whatever its expiry says: the effect and the shapes a grant covers. */
const grantAdmits = (query: NetworkQuery, grant: NetworkGrant): boolean => {
  if (query.port !== 443) return false;
  if (query.stage === 'connect') return true;
  if (query.tls !== true || query.upgraded === true) return false;
  // A send grant admits every method, so it admits a read-only request too. A get grant admits GET and HEAD only; a
  // body on those is refused before this function.
  const readOnly = (query.method === 'GET' || query.method === 'HEAD') && query.hasBody !== true;
  return readOnly || grant.effect === 'send';
};
/** The grant in force that admits this request, if one does. Rows of both effects are read; the effect is reported back. */
const grantFor = (query: NetworkQuery, host: string, now: number): NetworkGrant | undefined =>
  (query.grants ?? []).find(grant => grant.host === host && grant.expiresAt > now && grantAdmits(query, grant));
/** A row for this destination that has run out, but would have admitted the request: that is what "expired" means. */
const expiredFor = (query: NetworkQuery, host: string, now: number): boolean =>
  (query.grants ?? []).some(grant => grant.host === host && grant.expiresAt <= now && grantAdmits(query, grant));
/** Add or replace one row, keeping nothing from a malformed message. Returns the stored row, or undefined. */
export function storeGrant(rows: Map<string, NetworkGrant>, grant: unknown): NetworkGrant | undefined {
  const source = grant as Partial<NetworkGrant> | undefined;
  if (!source || typeof source.host !== 'string' || !Number.isFinite(source.expiresAt) || (source.effect !== 'get' && source.effect !== 'send')) return undefined;
  const row: NetworkGrant = { host: source.host, expiresAt: source.expiresAt!, effect: source.effect };
  rows.set(grantKey(row.host, row.effect), row);
  return row;
}

/**
 * The one place a destination is admitted. Both SRT hooks call it: the connection hook (a CONNECT target, where the
 * method is not known yet) and the request hook (after TLS termination, where the method and body are). The order is
 * the same for both: off, the shape of the destination, the deny list, the forms no grant opens, the mode and the
 * allow list, then a grant. A request the mode or the list admits does not use a grant, so `by` says which rule
 * admitted it and the usage record only counts what the grant actually opened.
 */
export function networkVerdict(query: NetworkQuery): NetworkVerdict {
  const label = `Hiraishi network mode ${query.mode}`;
  if (query.mode === 'off') return denyVerdict('mode-off', `${label}: external network is disabled.`, query.delegated);
  const host = normalizeHost(query.host);
  if (!host) return denyVerdict('destination', `${label}: a public DNS hostname is required; literal IPs, localhost and single-label names are not permitted.`, query.delegated);
  if ((query.deniedHosts ?? []).includes(host)) return denyVerdict('user-denied', `${label}: ${host} was refused by the user in this session.`, query.delegated);
  if (query.deny.includes(host)) return denyVerdict('deny-list', `${label}: ${host} is on the deny list.`, query.delegated);
  const readOnlyRequest = query.stage === 'request' && (query.method === 'GET' || query.method === 'HEAD') && query.hasBody !== true;
  if (query.stage === 'request') {
    if (query.method === 'CONNECT') return denyVerdict('tunnel', `${label}: a CONNECT tunnel is not allowed.`, query.delegated);
    if (query.upgraded) return denyVerdict('upgrade', `${label}: an upgrade request is not allowed.`, query.delegated);
    if (query.hasBody && (query.method === 'GET' || query.method === 'HEAD'))
      return denyVerdict('body', `${label}: a GET or HEAD request with a body is not allowed.`, query.delegated);
  }
  // A refusal to send closes only what it names: at the connection stage the method is not known yet, and the same
  // connection may carry a read, so only a request whose method is not a read is stopped here.
  if (query.stage === 'request' && !readOnlyRequest && (query.deniedSend ?? []).includes(host))
    return denyVerdict('user-denied-send', `${label}: sending to ${host} was refused by the user in this session.`, query.delegated);
  const now = query.now ?? Date.now();
  // A mode or an allow list cannot override an inherited refusal. Only an explicit grant in this session can.
  if ((query.inherited ?? []).includes(host)) {
    const inherited = grantFor(query, host, now);
    return inherited
      ? { allow: true, by: 'grant', host, effect: inherited.effect }
      : denyVerdict('inherited', `${label}: ${host} was refused by the user in the session that started this one; a grant for it is required.`, query.delegated);
  }
  const mode = modeDecision(query, host);
  if (mode.allow) return { allow: true, by: 'mode', host };
  const granted = grantFor(query, host, now);
  if (granted) return { allow: true, by: 'grant', host, effect: granted.effect };
  // A grant was made for this destination and has run out: the refusal says so, because asking again is what reaches
  // it. The rows are kept after their expiry for exactly this distinction; they admit nothing without `expiresAt > now`.
  // The route is only worth naming when a grant is what would have admitted the request — a port no grant covers and a
  // body on GET or HEAD are refused above or below this check.
  if (expiredFor(query, host, now)) return denyVerdict('expired', `${label}: the grant for ${host} has expired.`, query.delegated);
  return denyVerdict(mode.code, mode.cause, query.delegated);
}
/** The runner reads its grant list and reports the uses of one request through these; the policy builds the query. */
export interface NetworkHooks {
  grants?: () => readonly NetworkGrant[];
  /** Read on every request: the destinations the user refused during the session. */
  deniedHosts?: () => readonly string[];
  /** Read on every request: the destinations the user refused to send to. */
  deniedSendHosts?: () => readonly string[];
  onGrantUse?: (host: string, stage: NetworkStage) => void;
  /** Every refusal the request hook makes, classified: the runner records the classification and reports it to the tool. */
  onRefusal?: (code: NetworkDenialCode, target: string) => void;
}
/** The destination a refused request named, as far as the proxy reported it. */
const refusalTarget = (host: unknown): string => normalizeHost(host) ?? String(host ?? '').slice(0, 200);
/**
 * SRT calls the request hook with the parsed request and what the proxy knows about it (destination, scheme, an
 * unshown body). The rules need `info`: without it the destination is unknown and every request is refused, and the
 * refusal cannot say what it was for.
 */
export interface PolicyInput { cwd: string; configPath: string; runtimeRoot: string; srtRoot: string; temp: string; home: string; mode: NetworkMode; config: Config; agentDir?: string; delegated?: boolean; paths: SandboxPathSets }
export interface SandboxPathInput { cwd: string; config: Config; temp: string; home: string; agentDir?: string; srtRoot: string; runtimeRoot: string; configPath: string }
export type SandboxPathField = 'cwd' | 'config' | 'temp' | 'home' | 'agentDir' | 'srtRoot' | 'runtimeRoot' | 'configPath';
// A missing input must be refused here: realpathSync(undefined) resolves the literal name "undefined" against the
// process cwd, so an unset field used to surface as an ENOENT for a path nobody asked for and hide the session
// boundary and writable-ancestor checks that should have refused the session first.
export class SandboxPathError extends Error {
  readonly field: SandboxPathField;
  constructor(field: SandboxPathField) {
    super(`Sandbox paths require ${field}`);
    this.field = field;
    this.name = 'SandboxPathError';
  }
}
const requiredSandboxPathFields: readonly SandboxPathField[] = ['cwd', 'config', 'temp', 'home', 'srtRoot', 'runtimeRoot', 'configPath'];
function requireSandboxPathInput(input: SandboxPathInput): void {
  for (const field of requiredSandboxPathFields) {
    const value: unknown = input[field];
    const valid = field === 'config' ? !!value && typeof value === 'object' && !Array.isArray(value) : typeof value === 'string' && value.length > 0;
    if (!valid) throw new SandboxPathError(field);
  }
  if (input.agentDir !== undefined && (typeof input.agentDir !== 'string' || !input.agentDir)) throw new SandboxPathError('agentDir');
}
export interface SandboxPathSets {
    binds: { read: string[]; write: string[]; denyRead: string[]; denyWrite: string[]; credentials: string[] };
    readOnly: string[];
}

// The one spelling of where the SRT package lives, used by both the host and the runner.
const requireFromHere = createRequire(import.meta.url);
export const srtPackageRoot = dirname(dirname(requireFromHere.resolve('@anthropic-ai/sandbox-runtime')));
// Grants are canonicalized when validated, so a path that resolves elsewhere now was swapped after the fact.
function strictPath(path: string): string {
  const real = realpathSync(path);
  if (real !== path) throw new Error(`Grant path changed since it was validated; start a new session: ${path}`);
  return real;
}
// A repository's git directory and pi's project directory are control state for the host: git run outside the sandbox
// reads .git (config such as core.fsmonitor, hooks, filter drivers, and the commondir that redirects to another git
// directory), and pi reads .pi (extensions, settings, system prompt, MCP servers) when it starts. No list of dangerous
// names inside one is complete, so the entry itself is the unit that stays out of reach. The names are matched without
// regard to case: another spelling of the same name on a case-insensitive filesystem must not be writable either.
export const isProtectedName = (segment: string, names: readonly string[]): boolean =>
  names.some(name => name.toLowerCase() === segment.toLowerCase());
export const isProtectedPath = (path: string, names: readonly string[]): boolean =>
  path.split(sep).some(segment => isProtectedName(segment, names));

const protectedSearchDepth = 3;
// The protected paths of one session: the protected name under each writable root (kept out of reach whether or not it
// exists yet, so it cannot be created), and every entry with a protected name down to three levels below a root (the
// root itself is level 1). The walk does not follow symlinked directories and does not enter a protected entry. A
// directory the walk cannot see into is denied whole, because what it holds is not known and the sandbox, running as
// the same user, could give the permission back. A protected name that is a symlink refuses the configuration: denying
// where it points leaves the link itself in a writable directory, where the sandbox could replace it with an entry of
// its own. What exists further down, or appears after the sandbox is built, is not protected.
export function protectedPaths(writeRoots: readonly string[], names: readonly string[]): string[] {
  if (!names.length) return [];
  const writable = (path: string) => writeRoots.some(root => within(path, root));
  const denied = new Set<string>();
  for (const root of writeRoots) for (const name of names) denied.add(join(root, name));
  const unknown = (error: unknown, directory: string) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && writable(directory)) denied.add(directory);
  };
  const addEntry = (path: string) => {
    let stats;
    try { stats = lstatSync(path); } catch (error) { unknown(error, dirname(path)); return; }
    if (stats.isSymbolicLink()) throw new Error(`A writable directory holds a protected name that is a symlink, which the sandbox could replace: ${path}`);
    if (writable(path)) denied.add(path);
  };
  const visit = (directory: string, level: number) => {
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch (error) { unknown(error, directory); return; }
    for (const entry of entries) if (isProtectedName(entry.name, names)) addEntry(join(directory, entry.name));
    if (level >= protectedSearchDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !isProtectedName(entry.name, names)) visit(join(directory, entry.name), level + 1);
    }
  };
  for (const root of writeRoots) visit(root, 1);
  return [...denied].sort();
}
const agentDirectories = (agentDir: string | undefined) => [...new Set([agentDir ?? join(homedir(), '.pi/agent'), join(homedir(), '.pi/agent')].map(canonicalPath))];
/** Why a directory cannot be a read root, as the session start reports it. */
function readRootError(path: string, agentDirs: readonly string[]): string | undefined {
  if (!statSync(path).isDirectory()) return `readOnly must name directories: ${path}`;
  if (within(canonicalPath(homedir()), path)) return `Read grant exposes HOME or its ancestor: ${path}`;
  if (agentDirs.some(agent => within(agent, path))) return `Read grant exposes pi state; grant a specific skills directory instead: ${path}`;
  return undefined;
}
/** What stays hidden inside any read root: `denyRead`, pi's private files, the known credentials and the configuration. */
const hiddenPaths = (config: Config, agentDirs: readonly string[], configPath: string): string[] => {
  const hostHome = canonicalPath(homedir());
  return [...config.denyRead.map(canonicalPath), ...agentDirs.flatMap(dir => [join(dir, 'auth.json'), join(dir, 'models.json'), join(dir, 'sessions'), join(dir, 'hiraishi')]), join(hostHome, '.ssh'), join(hostHome, '.aws'), join(hostHome, '.gnupg'), join(hostHome, '.netrc'), canonicalPath(configPath), '/tmp/claude', '/private/tmp/claude'];
};
// SRT applies read-only binds after writable binds, so an ancestor read grant must not cover a writable root. Inside one
// there is nothing to open: it is readable already, and the sandbox could put a link there for SRT to follow.
function expandReadGrant(dir: string, writableRoots: readonly string[]): string[] {
  if (writableRoots.some(root => within(dir, root))) return [];
  const descendants = writableRoots.filter(root => within(root, dir));
  if (descendants.length === 0) return [dir];
  let children: string[];
  try { children = readdirSync(dir).sort(); }
  catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot inspect readOnly grant while preserving writable directories: ${dir}: ${detail}`, { cause: error });
  }
  return children.flatMap(name => {
    const child = join(dir, name);
    return descendants.some(root => within(root, child)) ? expandReadGrant(child, descendants) : [child];
  });
}
const readEntries = (paths: readonly string[], writable: readonly string[]): string[] =>
  [...new Set(paths.flatMap(path => expandReadGrant(path, writable)))];
/**
 * What SRT binds to open these directories, configured or granted. A directory around a writable root is opened entry by
 * entry. Links are left out: SRT binds what a link leads to, which can lie outside.
 */
export const readBinds = (paths: readonly string[], writable: readonly string[]): string[] => readEntries(paths, writable).filter(isRealPath);
// The bind sets SRT is given for a whole session, handed to the runner through the IPC init message, and what `readOnly`
// opens, which the host checks again for each command. The ceiling the approval dialog shows is computed separately by
// ceilingOf from the configuration and the session cwd.
export function sandboxPaths(input: SandboxPathInput): SandboxPathSets {
  requireSandboxPathInput(input);
  const { config, temp, home } = input;
  const cwd = strictPath(input.cwd);
  const hostHome = canonicalPath(homedir());
  const agentDirs = agentDirectories(input.agentDir);
  const sessionRoot = canonicalPath(dirname(temp));
  if (config.readOnlyWorkspace && config.readWrite.length) throw new Error('A read-only workspace takes no write grants');
  const userWrites = [...(config.readOnlyWorkspace ? [] : [cwd]), ...config.readWrite.map(strictPath)];
  const userReads = [...(config.readOnlyWorkspace ? [cwd] : []), ...config.readOnly.map(strictPath)];
  for (const path of [...userWrites, ...userReads]) {
    if (overlaps(path, sessionRoot)) throw new Error(`Grant overlaps private SRT session state: ${path}`);
  }
  for (const path of userReads) {
    const problem = readRootError(path, agentDirs);
    if (problem) throw new Error(problem);
  }
  for (const path of userWrites) {
    if (agentDirs.some(agent => overlaps(path, agent))) throw new Error(`Write grant exposes pi state: ${path}`);
    if (isProtectedPath(path, config.protectedNames)) throw new Error(`Write grant is inside a protected path: ${path}`);
  }
  const writes = [...userWrites, temp, home];
  for (const path of writes) {
    if (!statSync(path).isDirectory() || within(hostHome, path) || systemWriteRoots.some(p => within(p, path) || within(path, p)) || ['/tmp', '/private/tmp'].some(p => within(p, path))) throw new Error(`Writable directory is too broad: ${path}`);
    for (const protectedPath of [input.runtimeRoot, input.srtRoot, input.configPath, process.execPath, config.socatPath].filter((p): p is string => !!p)) {
      const target = canonicalPath(protectedPath);
      if (within(target, path)) throw new Error(`Install runtime and configuration outside writable directories: ${protectedPath}`);
    }
  }
  // A root inside another one needs no bind of its own, and the sandbox could put a link in its place for SRT to follow.
  const write = [...new Set(writes)].filter(path => !writes.some(root => root !== path && within(path, root)));
  const systemRoots = [...systemReadPaths, dirname(process.execPath), input.srtRoot, ...(config.socatPath ? [config.socatPath] : [])].filter(existsSync);
  const read = [...systemRoots, ...(config.readOnlyWorkspace ? [cwd] : []), ...write];
  const denyRead = hiddenPaths(config, agentDirs, input.configPath);
  const denyWrite = [...agentDirs, input.runtimeRoot, input.srtRoot, input.configPath, process.execPath, '/tmp/claude', '/private/tmp/claude',
    ...protectedPaths(userWrites, config.protectedNames)];
  return {
    binds: { read, write, denyRead, denyWrite, credentials: denyRead },
    readOnly: readBinds(config.readOnly, writes),
  };
}
/** A directory opened for reading while the session runs, by its real path. Memory only. */
export type ReadGrant = { path: string; expiresAt: number };
/** Why a directory is not opened for reading. Only `read-not-granted` is one the user may open. */
export type ReadDenialCode = 'read-path' | 'read-not-directory' | 'read-changed' | 'read-protected' | 'read-too-wide' | 'user-denied-read' | 'read-not-granted';
export const readDenialActions: Record<ReadDenialCode, string> = {
  'read-path': 'not a path this request takes. Name one directory by its absolute path or by ~/, without *, ?, [, ], { or }.',
  'read-not-directory': 'not a directory that exists and can be opened. For a file, ask for the directory that holds it.',
  'read-changed': 'no longer the directory that was asked for. Ask again if it is still needed.',
  'read-protected': "never opened for reading: HOME itself and what is above it, pi's own state, this session's private files, credentials, denyRead, /proc, /sys and /dev stay closed whoever asks. Do not ask for it again; if it only contains one of these, ask for a narrower directory.",
  'read-too-wide': 'too wide to open around a directory this session can write: it holds too many entries. Ask for a narrower directory.',
  'user-denied-read': 'refused by the user in this session, or it holds a directory the user refused. Do not ask for it, for a directory in it or for one around it again.',
  'read-not-granted': 'outside what this session may read.',
};
export type ReadVerdict =
  | { allow: true; by: 'readable'; expiresAt?: number }
  | { allow: true; by: 'path-ceiling' }
  | { allow: false; code: ReadDenialCode };
/** The real directory a request names, or why it names none. The rules, the dialog and the grant all use the real path. */
export function readTarget(asked: string): { path: string } | { code: ReadDenialCode } {
  if (!(isAbsolute(asked) || asked.startsWith('~/')) || !isLiteralAbsolute(expand(asked))) return { code: 'read-path' };
  try {
    const path = realpathSync(expand(asked));
    return !isLiteralAbsolute(path) ? { code: 'read-path' } : statSync(path).isDirectory() ? { path } : { code: 'read-not-directory' };
  } catch { return { code: 'read-not-directory' }; }
}
/** Everything the read rules look at. `path` is a real path that readTarget returned, now or some time ago. */
export interface ReadQuery {
  path: string;
  config: Config; cwd: string; configPath: string; agentDir?: string;
  /** Host files of this session that no sandbox may read: its log, its proxy's key, its HOME. */
  privatePaths: readonly string[];
  /** The write roots of the sandbox. */
  writable: readonly string[];
  /** What the configuration's `readOnly` opened when the sandbox started. */
  opened: readonly string[];
  grants: readonly ReadGrant[];
  /** Directories the user refused in this session. */
  denied: readonly string[];
  now: number;
}
// SRT mounts these itself, so a grant could open nothing there; through a host /proc another process's files would be in reach.
const kernelDirectories = ['/proc', '/sys', '/dev'];
/**
 * Whether a directory inside `readOnly` is, or holds, an entry that appeared beside a writable root since the sandbox
 * started. Such an entry is still closed, and a grant opens it. A directory that cannot be listed now may hold one.
 */
const holdsUnopened = ({ path, writable, opened }: ReadQuery): boolean => {
  try { return readBinds([path], writable).some(entry => !opened.some(root => within(entry, root))); } catch { return true; }
};
/**
 * The one place a directory is judged. Asking, answering a dialog, deciding a held request and starting a command all come
 * here, so a path that was swapped or hidden since the last time is refused again.
 */
export function readVerdict(query: ReadQuery): ReadVerdict {
  const { path, config } = query;
  const refuse = (code: ReadDenialCode): ReadVerdict => ({ allow: false, code });
  const target = readTarget(path);
  if ('code' in target) return refuse(target.code);
  if (target.path !== path) return refuse('read-changed');
  const agentDirs = agentDirectories(query.agentDir);
  if (readRootError(path, agentDirs) || kernelDirectories.some(root => within(path, root)) ||
      query.privatePaths.some(secret => overlaps(path, canonicalPath(secret))) ||
      hiddenPaths(config, agentDirs, query.configPath).some(hidden => within(path, hidden) || within(path, canonicalPath(hidden)))) return refuse('read-protected');
  if ([query.cwd, ...config.readWrite, ...systemReadPaths].some(root => within(path, root))) return { allow: true, by: 'readable' };
  const configured = config.readOnly.some(root => within(path, root));
  if (configured && !holdsUnopened(query)) return { allow: true, by: 'readable' };
  const inForce = query.grants.filter(grant => grant.expiresAt > query.now);
  const covering = inForce.filter(grant => within(path, grant.path));
  if (covering.length) return { allow: true, by: 'readable', expiresAt: Math.max(...covering.map(grant => grant.expiresAt)) };
  // The ceiling is compared as it was resolved when the session started: resolved again, a root swapped for a link would
  // carry the ceiling to wherever the link leads. The user is never asked inside it, so a refusal is about something
  // wider and does not take back what the configuration admits.
  const ceiling = configured || [...config.maxReadOnly, ...config.maxReadWrite].some(root => within(path, root));
  if (!ceiling && query.denied.some(root => overlaps(path, root))) return refuse('user-denied-read');
  if (!grantBinds([...inForce.map(grant => grant.path), path], query.writable)) return refuse('read-too-wide');
  return ceiling ? { allow: true, by: 'path-ceiling' } : refuse('read-not-granted');
}
/** The most binds the read grants of one command may take. SRT hands bubblewrap about 3,000 mounts at most. */
export const READ_BIND_LIMIT = 1000;
/** What these grants open, or undefined when that is too much or cannot be listed. */
function grantBinds(paths: readonly string[], writable: readonly string[]): string[] | undefined {
  try {
    const entries = readEntries(paths, writable);
    return entries.length <= READ_BIND_LIMIT ? entries.filter(isRealPath) : undefined;
  } catch { return undefined; }
}
/**
 * What the grants in force open for the command that starts now, and the ones that open nothing because the rules refuse
 * their path as it is now.
 */
export function openReads(query: Omit<ReadQuery, 'path'>): { binds: string[]; closed: { path: string; code: ReadDenialCode }[] } {
  const open: string[] = [], closed: { path: string; code: ReadDenialCode }[] = [];
  let binds: string[] = [];
  for (const { path } of query.grants.filter(grant => grant.expiresAt > query.now)) {
    const verdict = readVerdict({ ...query, path });
    const wider = verdict.allow ? grantBinds([...open, path], query.writable) : undefined;
    if (!wider) closed.push({ path, code: verdict.allow ? 'read-too-wide' : verdict.code });
    else { open.push(path); binds = wider; }
  }
  return { binds, closed };
}
export const isRealPath = (path: string): boolean => { try { return realpathSync(path) === path; } catch { return false; } };
// A tool that looks for its files from $HOME runs against the fresh home, so a grant inside the user's real home has to
// appear there at the same relative position. The link adds a name and not a permission: SRT still decides by the path
// the link resolves to, so a read-only grant stays read-only and deny lists keep masking the real paths.
export function linkHomeGrants(grants: readonly string[], home: string): void {
  const hostHome = canonicalPath(homedir());
  // A configuration may name the same path twice, or as both readOnly and readWrite; a second link would fail the
  // session that starts today.
  const inside = [...new Set(grants)].filter(grant => within(grant, hostHome) && grant !== hostHome);
  for (const grant of inside) {
    if (inside.some(other => other !== grant && within(grant, other))) continue;
    const link = join(home, relative(hostHome, grant));
    mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
    symlinkSync(grant, link);
  }
}
export function runtimePolicy(input: PolicyInput, hooks?: NetworkHooks): SandboxRuntimeConfig {
  requireSandboxPathInput(input);
  const { config, mode } = input;
  const cwd = strictPath(input.cwd);
  // The host builds the sets once and hands them to the runner, so the policy SRT receives and the write roots the
  // host already checked cannot disagree.
  const sets = input.paths;
  return {
    filesystem: { denyRead: [literal('/'), ...sets.binds.denyRead.map(literal)], allowRead: sets.binds.read.map(literal), allowWrite: sets.binds.write.map(literal),
      denyWrite: sets.binds.denyWrite.map(literal) },
    credentials: { files: sets.binds.credentials.map(path => ({ path, mode: 'deny' as const })) },
    network: {
      allowedDomains: [], deniedDomains: [], deniedResolvedAddresses: privateAddressRanges,
      allowAllUnixSockets: false, allowLocalBinding: false, refuseOpaqueTunnels: true, requireHostMatch: true,
      tlsTerminate: { excludeDomains: [] },
      filterRequest: async (request, info) => {
        // A GET or HEAD can declare a body, and SRT then builds the Request without it: the callback has to ask.
        const body = request.method === 'GET' || request.method === 'HEAD' ? await info?.unshownBody?.() : undefined;
        // The grant list is read on every request: it changes while the runner lives, and the request hook is the only
        // place that can refuse a new request on a connection that was already open.
        const verdict = networkVerdict({
          mode, stage: 'request', host: info?.target?.host, port: info?.target?.port, method: request.method,
          hasBody: body === true, upgraded: request.headers.has('upgrade'), tls: info?.scheme === 'https',
          allow: config.networkAllow, deny: config.networkDeny, grants: hooks?.grants?.() ?? [], deniedHosts: hooks?.deniedHosts?.() ?? [],
          deniedSend: hooks?.deniedSendHosts?.() ?? [], inherited: config.deniedHosts, now: Date.now(), delegated: input.delegated,
        });
        if (verdict.allow) {
          if (verdict.by === 'grant') hooks?.onGrantUse?.(verdict.host, 'request');
          return { action: 'allow' };
        }
        hooks?.onRefusal?.(verdict.code, refusalTarget(info?.target?.host));
        return { action: 'deny', reason: verdict.reason };
      },
    },
    ...(config.socatPath ? { socatPath: config.socatPath } : {}),
    git: { safeDirectories: [cwd] },
  };
}
