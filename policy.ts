import { newInstanceId } from './capability-proc.ts';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';

export type NetworkMode = 'off' | 'http-get' | 'http-all';
export type HostPlaceholder = '{name}' | '{cwd}' | '{task}' | '{grants}' | '{lines}' | '{timeout}' | '{hiraishi}';
export const hostPlaceholders: readonly HostPlaceholder[] = ['{name}', '{cwd}', '{task}', '{grants}', '{lines}', '{timeout}', '{hiraishi}'];
export interface HostOperation { name: string; argv: string[]; timeoutSeconds?: number }
export interface HostCommand { name: string; path: string; starts?: string; env?: string[]; delegable?: boolean; operations: HostOperation[] }
export interface AuthzLimits { copyFiles: number; copyBytes: number; maxAuthorizationsPerTask: number }
export interface AuthzConfig {
  enabled: boolean;
  // Absent while the section is disabled: an inert section must not invent a directory that the session then denies.
  stateDir?: string;
  auditPath?: string;
  copyWriteRoot?: string;
  limits: AuthzLimits;
}
export interface Config {
  networkMode: NetworkMode;
  maxNetworkMode: NetworkMode;
  readOnly: string[];
  readWrite: string[];
  maxReadOnly: string[];
  maxReadWrite: string[];
  denyRead: string[];
  socatPath?: string;
  hostCommands?: HostCommand[];
  authz?: AuthzConfig;
  // Present (and true) only when the operator opted in: the session working directory's own repository stays writable
  // so git can commit inside the sandbox. Every other repository stays read-only.
  allowCwdGitWrite?: true;
}
export const isNetworkMode = (value: unknown): value is NetworkMode => ['off', 'http-get', 'http-all'].includes(value as string);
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
const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
const literal = (path: string) => ({ path, literal: true as const });

export function parseJsonc(text: string): unknown {
  return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n\r]*/g, match => match.startsWith('/') ? ' ' : match));
}
export function validateConfig(value: unknown): Config {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Hiraishi configuration');
  const c = value as Record<string, unknown>;
  const unknown = Object.keys(c).filter(k => !['networkMode', 'maxNetworkMode', 'readOnly', 'readWrite', 'maxReadOnly', 'maxReadWrite', 'denyRead', 'socatPath', 'hostCommands', 'authz', 'allowCwdGitWrite'].includes(k));
  if (unknown.length) throw new Error(`Invalid Hiraishi configuration: unknown setting ${unknown.join(', ')}`);
  if (c.networkMode !== undefined && !isNetworkMode(c.networkMode) || c.maxNetworkMode !== undefined && !isNetworkMode(c.maxNetworkMode))
    throw new Error('Invalid Hiraishi configuration: networkMode and maxNetworkMode take off, http-get or http-all');
  const result: Config = { networkMode: c.networkMode as NetworkMode ?? 'off', maxNetworkMode: c.maxNetworkMode as NetworkMode ?? 'http-all', readOnly: [], readWrite: [], maxReadOnly: [], maxReadWrite: [], denyRead: [] };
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
  if (c.authz !== undefined) result.authz = validateAuthz(c.authz);
  if (c.allowCwdGitWrite !== undefined && typeof c.allowCwdGitWrite !== 'boolean') throw new Error('Invalid allowCwdGitWrite: use a boolean');
  if (c.allowCwdGitWrite === true) result.allowCwdGitWrite = true;
  return result;
}

function authzLimit(value: unknown, name: string, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max)
    throw new Error(`Invalid authz.limits.${name}: use 1-${max}`);
  return value as number;
}
// The section is optional and does not change how existing keys are accepted. A missing section means the feature is
// off, and an invalid one is refused instead of being silently disabled.
export function validateAuthz(value: unknown): AuthzConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid authz: expected an object');
  const a = value as Record<string, unknown>;
  const allowed = ['enabled', 'stateDir', 'auditPath', 'copyWriteRoot', 'limits'];
  const unknown = Object.keys(a).filter(key => !allowed.includes(key));
  if (unknown.length) throw new Error(`Invalid authz: unknown setting ${unknown.join(', ')}`);
  if (typeof a.enabled !== 'boolean') throw new Error('Invalid authz.enabled: use a boolean');
  const enabled = a.enabled;
  // Disabled sections are validated with the same rules as enabled ones: an inert section that would be rejected when
  // enabled is a trap, so only the presence of stateDir/limits is relaxed.
  if (a.stateDir !== undefined && (typeof a.stateDir !== 'string' || !isAbsolute(a.stateDir) || a.stateDir === '/' || a.stateDir.length > 4096 || /[\x00-\x1f\x7f*?[\]{}]/.test(a.stateDir)))
    throw new Error('Invalid authz.stateDir: use a literal absolute directory');
  if (enabled && a.stateDir === undefined) throw new Error('Invalid authz.stateDir: required when authz is enabled');
  const stateDir = typeof a.stateDir === 'string' ? canonicalPath(a.stateDir) : undefined;
  let auditPath: string | undefined;
  if (a.auditPath !== undefined) {
    if (typeof a.auditPath !== 'string' || !isAbsolute(a.auditPath) || a.auditPath.length > 4096 || /[\x00-\x1f\x7f]/.test(a.auditPath))
      throw new Error('Invalid authz.auditPath: use an absolute path');
    auditPath = canonicalPath(a.auditPath);
  }
  let copyWriteRoot: string | undefined;
  if (a.copyWriteRoot !== undefined) {
    if (typeof a.copyWriteRoot !== 'string' || !isAbsolute(a.copyWriteRoot) || a.copyWriteRoot === '/' || /[\x00-\x1f\x7f]/.test(a.copyWriteRoot))
      throw new Error('Invalid authz.copyWriteRoot: use an absolute directory');
    copyWriteRoot = canonicalPath(a.copyWriteRoot);
  }
  const limitKeys = ['copyFiles', 'copyBytes', 'maxAuthorizationsPerTask'];
  const fallbackLimits = { copyFiles: 2048, copyBytes: 64 * 1024 * 1024, maxAuthorizationsPerTask: 1000 };
  let l: Record<string, unknown> = fallbackLimits;
  if (a.limits !== undefined) {
    if (!a.limits || typeof a.limits !== 'object' || Array.isArray(a.limits)) throw new Error('Invalid authz.limits');
    l = a.limits as Record<string, unknown>;
    const unknownLimits = Object.keys(l).filter(key => !limitKeys.includes(key));
    if (unknownLimits.length) throw new Error(`Invalid authz.limits: unknown setting ${unknownLimits.join(', ')}`);
    if (limitKeys.some(key => !(key in l))) throw new Error('Invalid authz.limits: copyFiles, copyBytes and maxAuthorizationsPerTask are required');
  }
  return {
    enabled,
    ...(stateDir ? { stateDir } : {}),
    ...(auditPath ? { auditPath } : {}),
    ...(copyWriteRoot ? { copyWriteRoot } : {}),
    limits: {
      copyFiles: authzLimit(l.copyFiles, 'copyFiles', 65536),
      copyBytes: authzLimit(l.copyBytes, 'copyBytes', 2 * 1024 * 1024 * 1024),
      maxAuthorizationsPerTask: authzLimit(l.maxAuthorizationsPerTask, 'maxAuthorizationsPerTask', 100000),
    },
  };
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
    return { name: command.name, path: command.path, ...(command.starts !== undefined ? { starts: command.starts as string } : {}), ...(command.env !== undefined ? { env: [...new Set(command.env as string[])] } : {}), ...(command.delegable === true ? { delegable: true } : {}), operations };
  });
}
export function loadConfig(path: string): Config {
  try { return validateConfig(parseJsonc(readFileSync(path, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return validateConfig({}); throw error; }
}

export type Grants = Partial<Pick<Config, 'networkMode' | 'maxNetworkMode' | 'readOnly' | 'readWrite' | 'denyRead'>> & {
  hostCommands?: string[];
  replace?: Partial<Pick<Config, 'readOnly' | 'readWrite'>>;
  /** Canonical workspace the child must start in; the child verifies it itself. */
  expectedCwd?: string;
  /** Drop host commands for this session so a delegated child cannot delegate again. */
  noHostCommands?: boolean;
  /** Present when another session's host bridge started this one; see ParentSession. */
  parent?: ParentSession;
};
// What a session started by another session's host bridge learns about the session that started it. It travels inside
// the {grants} JSON, which every operation that starts a child must pass and which the bridge always rewrites, so it
// reaches the child whatever shape the operator's template has (a wrapper script, env -S, positional arguments).
// Its presence alone says the session is a delegated child. `gate` is present when the parent's authz gate authorized
// the start: the child runs without a gate of its own, denies the parent's state, and appends one line to the parent's
// log naming the authorization it was started under.
export interface ParentSession { gate?: { auditPath: string; stateDir: string; authorizationId: string } }
export interface Ceiling { networkMode: NetworkMode; readOnly: string[]; readWrite: string[] }
export const networkRank = (mode: NetworkMode) => mode === 'off' ? 0 : mode === 'http-get' ? 1 : 2;
export const ceilingOf = (config: Config, cwd?: string): Ceiling => ({
  networkMode: config.maxNetworkMode,
  readOnly: [...config.readOnly, ...config.maxReadOnly, ...config.maxReadWrite, ...(cwd ? [cwd] : [])],
  readWrite: [...config.readWrite, ...config.maxReadWrite, ...(cwd ? [cwd] : [])],
});

function parseParent(value: unknown): ParentSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid --hiraishi-grants: parent must be an object');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== 'gate')) throw new Error('Invalid --hiraishi-grants: parent accepts gate');
  if (record.gate === undefined) return {};
  const gate = record.gate as Record<string, unknown>;
  const path = (field: unknown) => typeof field === 'string' && isAbsolute(field) && !/[\x00-\x1f\x7f]/.test(field);
  if (!gate || typeof gate !== 'object' || Array.isArray(gate) || Object.keys(gate).sort().join() !== 'auditPath,authorizationId,stateDir' ||
      !path(gate.auditPath) || !path(gate.stateDir) || typeof gate.authorizationId !== 'string' || !/^auth-[0-9a-f]{16}$/.test(gate.authorizationId))
    throw new Error('Invalid --hiraishi-grants: parent.gate needs auditPath, stateDir and authorizationId');
  return { gate: { auditPath: gate.auditPath as string, stateDir: canonicalPath(gate.stateDir as string), authorizationId: gate.authorizationId } };
}

// The one spelling of where a gate instance keeps its state. Every piece has its own lifetime, so every piece gets its
// own place:
//   <stateDir>/instances/<instance>/   ledger, lock and owner lease -- the life of one process
//   <stateDir>/audit/<instance>.jsonl  the append-only log -- longer than the session, never removed by adoption
//   <stateDir>/patches/               patch sets, journals and blobs -- shared by every instance, because a set outlives
//                                     the task; each set names the instance that owns it
//   <stateDir>/copies/<instance>/     copy manifests, next to the tree they describe
// An explicit auditPath keeps its configured spelling (an operator may already collect those files).
export interface AuthzLayout {
  stateDir: string; instance: string; instances: string; directory: string; auditPath: string;
  patches: string; copies: string;
}
// The instance id is fixed once per process: every call site must name the same directory, and it must not be a bare
// pid (a pid is reused, and containers can share pid numbers).
const processInstance = newInstanceId();
export const authzInstance = (): string => processInstance;
export function authzDirectories(config: Config, instance = processInstance): AuthzLayout {
  const authz = config.authz;
  if (!authz?.enabled || !authz.stateDir) throw new Error('Hiraishi authz is not enabled');
  const stateDir = authz.stateDir;
  const instances = join(stateDir, 'instances');
  return {
    stateDir,
    instance,
    instances,
    directory: join(instances, instance),
    auditPath: authz.auditPath ?? join(stateDir, 'audit', `${instance}.jsonl`),
    patches: join(stateDir, 'patches'),
    copies: join(stateDir, 'copies'),
  };
}

const pathList = (value: unknown, name: string) => {
  if (!Array.isArray(value)) throw new Error(`Invalid --hiraishi-grants: ${name} must be an array`);
  return value;
};

// Caller-supplied session grants (--hiraishi-grants). socatPath stays host-controlled.
export function parseGrants(json: string): Grants {
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { throw new Error('Invalid --hiraishi-grants: not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid --hiraishi-grants: expected a JSON object');
  const raw = value as Record<string, unknown>;
  if ('socatPath' in raw) throw new Error('Invalid --hiraishi-grants: socatPath cannot be set from the command line');
  if ('maxReadOnly' in raw || 'maxReadWrite' in raw) throw new Error('Invalid --hiraishi-grants: maxReadOnly and maxReadWrite are configuration-only ceilings');
  const { replace, cwd: expectedCwd, noHostCommands, hostCommands, parent, ...rest } = raw;
  if (expectedCwd !== undefined && (typeof expectedCwd !== 'string' || !isAbsolute(expectedCwd))) throw new Error('Invalid --hiraishi-grants: cwd must be an absolute path');
  if (noHostCommands !== undefined && typeof noHostCommands !== 'boolean') throw new Error('Invalid --hiraishi-grants: noHostCommands must be a boolean');
  if (hostCommands !== undefined && (!Array.isArray(hostCommands) || hostCommands.length > 16 || hostCommands.some(name => typeof name !== 'string' || !hostName.test(name))))
    throw new Error('Invalid --hiraishi-grants: hostCommands must be an array of configured command names');
  // authz is a session switch, not a delegation grant: accepting it here would silently do nothing on the child and
  // would make an enabled gate look configured when it is not.
  if ('authz' in rest) throw new Error('Invalid --hiraishi-grants: authz cannot be passed as a grant');
  // Leaving a repository writable is the operator's decision about the host, like the configured ceilings: a caller
  // (a model asking for a child, a parent session) cannot turn it on.
  if ('allowCwdGitWrite' in rest) throw new Error('Invalid --hiraishi-grants: allowCwdGitWrite is configuration-only');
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
    if (value && networkRank(value) > networkRank(ceiling.networkMode))
      violations.push(`${key} ${value} exceeds the session ceiling ${ceiling.networkMode}`);
  }
  for (const name of ['readOnly', 'readWrite'] as const) {
    const roots = ceiling[name].map(canonicalPath);
    for (const path of [...(grants[name] ?? []), ...(grants.replace?.[name] ?? [])]) {
      if (!roots.some(root => within(canonicalPath(path), root)))
        violations.push(`${name} ${path} is outside the session ceiling`);
    }
  }
  return violations;
}

// A host command keep-list may only name configured commands, and never one that starts another child.
function selectHostCommands(baseline: Config, grants: Grants): HostCommand[] | undefined {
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
// symlink swap is detectable at startup.
export function mergeGrants(baseline: Config, grants: Grants): Config {
  const unique = (paths: string[]) => [...new Set(paths.map(canonicalPath))];
  const ceiling = grants.maxNetworkMode ?? grants.networkMode ?? baseline.maxNetworkMode;
  const start = grants.networkMode ?? baseline.networkMode;
  const hostCommands = selectHostCommands(baseline, grants);
  return {
    networkMode: networkRank(start) <= networkRank(ceiling) ? start : ceiling,
    maxNetworkMode: ceiling,
    readOnly: grants.replace?.readOnly !== undefined ? unique(grants.replace.readOnly) : unique([...baseline.readOnly, ...(grants.readOnly ?? [])]),
    readWrite: grants.replace?.readWrite !== undefined ? unique(grants.replace.readWrite) : unique([...baseline.readWrite, ...(grants.readWrite ?? [])]),
    // A host-launched child gets exactly the grants the parent passed, so its own configuration cannot widen them.
    maxReadOnly: grants.noHostCommands ? [] : unique(baseline.maxReadOnly),
    maxReadWrite: grants.noHostCommands ? [] : unique(baseline.maxReadWrite),
    // A child another session started serves that session's task, so the operator's choice to leave this repository
    // writable belongs to the sessions the operator starts, not to children.
    ...(baseline.allowCwdGitWrite && !grants.parent ? { allowCwdGitWrite: true as const } : {}),
    denyRead: unique([...baseline.denyRead, ...(grants.denyRead ?? [])]),
    socatPath: baseline.socatPath,
    ...(hostCommands ? { hostCommands } : {}),
    // authz is a session feature, not a grant: a resolved-grants config must keep the same switch the session was
    // started with, otherwise the gate and the execution would disagree about whether it is enabled.
    ...(baseline.authz ? { authz: baseline.authz } : {}),
  };
}
// "Start with baseline" keeps every restriction the request asked for while dropping its additions.
export function restrictGrants(baseline: Config, grants: Grants): Config {
  const ceiling = ceilingOf(baseline);
  const requested = grants.maxNetworkMode ?? grants.networkMode;
  const lowered = requested && networkRank(requested) < networkRank(baseline.maxNetworkMode) ? requested : baseline.maxNetworkMode;
  const replace = grants.replace && ceilingViolations({ replace: grants.replace }, ceiling).length === 0 ? grants.replace : undefined;
  return mergeGrants({ ...baseline, maxNetworkMode: lowered }, {
    ...(replace ? { replace } : {}),
    ...(grants.denyRead ? { denyRead: grants.denyRead } : {}),
    ...(grants.hostCommands ? { hostCommands: grants.hostCommands } : {}),
    ...(grants.noHostCommands ? { noHostCommands: true } : {}),
    ...(grants.parent ? { parent: grants.parent } : {}),
  });
}

const systemWriteRoots = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/proc', '/sys', '/dev', '/run'];
const systemReadPaths = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ssl', '/etc/pki', '/etc/ld.so.cache', '/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf'];
export const privateAddressRanges = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '2001:db8::/32'];

// SRT's resolved-address guard exempts literal IP destinations and localhost names.
export function allowsHost(mode: NetworkMode, host: string): boolean {
  if (mode === 'off') return false;
  try {
    const normalized = new URL(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    return !isIP(normalized) && normalized !== 'localhost' && !normalized.endsWith('.localhost') && normalized.includes('.');
  } catch { return false; }
}
export const NETWORK_DENIAL_GUIDANCE = 'When sandbox network access is denied, if fresh information is needed or network access would make progress more efficient, pause the affected work instead of silently relying on memory or guesses. Explain the missing information and ask the user to choose: continue offline with explicit limitations, or enable the minimum necessary session network mode (/hiraishi-network http-get for GET/HEAD, /hiraishi-network http-all for other HTTP methods). Wait for their answer; never change permissions yourself. If delegated, return the choice to the parent. Do not suggest a mode change for destinations or protocols blocked in every mode.';

export const SUBAGENT_NETWORK_DENIAL_GUIDANCE = 'Subagent network access was denied. Stop the affected work and return the exact operation and minimum necessary permission to the parent. The parent may retry hiraishi_subagent with permissions.networkMode=http-get for GET/HEAD or http-all for other HTTP methods when user authorization covers it; if unsure, set permissions.approval=user so the user can choose. Do not request extra permission for destinations or protocols blocked in every mode.';
export const networkDenialGuidance = (delegated = false) => delegated ? SUBAGENT_NETWORK_DENIAL_GUIDANCE : NETWORK_DENIAL_GUIDANCE;

export function hostDecision(mode: NetworkMode, host: string, delegated = false): true | { allow: false; reason: string } {
  return allowsHost(mode, host) ? true : { allow: false, reason: `Hiraishi network mode ${mode}: ${mode === 'off' ? 'external network is disabled' : 'a public DNS hostname is required; literal IPs, localhost and single-label names are not permitted'}. ${networkDenialGuidance(delegated)}` };
}
export interface PolicyInput { cwd: string; configPath: string; runtimeRoot: string; srtRoot: string; temp: string; home: string; mode: NetworkMode; config: Config; agentDir?: string; delegated?: boolean; paths: SandboxPathSets }
export interface SandboxPathInput { cwd: string; config: Config; temp: string; home: string; agentDir?: string; srtRoot: string; runtimeRoot: string; configPath: string; authzState?: { stateDir: string; auditPath: string } }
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
// Two different questions, answered once: which roots the session is allowed to touch (the gate's ceiling, before any
// bind is expanded) and which bind list SRT is given (expansion may split a read grant into its writable siblings
// excluded children). Using the bind list as the ceiling made a plain workspace un-authorizable when it had many
// siblings or a bracket in a name.
export interface SandboxPathSets {
    roots: { read: string[]; write: string[] };
    binds: { read: string[]; write: string[]; denyRead: string[]; denyWrite: string[]; credentials: string[] };
}

// The one spelling of where the SRT package lives. The host side and the runner both use it, so the gate and the
// execution cannot disagree about whether SRT's own files are readable.
const requireFromHere = createRequire(import.meta.url);
export const srtPackageRoot = dirname(dirname(requireFromHere.resolve('@anthropic-ai/sandbox-runtime')));
// Grants are canonicalized when validated, so a path that resolves elsewhere now was swapped after the fact.
function strictPath(path: string): string {
  const real = realpathSync(path);
  if (real !== path) throw new Error(`Grant path changed since it was validated; start a new session: ${path}`);
  return real;
}
// A repository's git directory is control state for the host: git run outside the sandbox reads its config (core.fsmonitor,
// hooks, filter drivers), follows its commondir to another git directory, and treats each submodule's gitdir under
// .git/modules and each worktree's under .git/worktrees the same way. No list of dangerous names inside it is complete
// (commondir cannot even be stubbed while git itself must still read the directory), so the directory as a whole is the
// unit that is kept out of reach: everything below it is read-only to the sandbox. The same spelling of "repository
// metadata" refuses grants and patch targets.
export const gitMetadataSegment = (segment: string): boolean => segment.toLowerCase() === '.git';
export const isGitMetadataPath = (path: string): boolean => path.split(sep).some(gitMetadataSegment);
// The git directories of the repositories found in or below the writable roots, down to three levels (the root itself
// is level 1), and the directories they point to: a `.git` file names its git directory, and a git directory with a
// commondir shares that one. Each is denied whole while it lies inside a writable root; outside one it is not writable
// anyway. The walk does not follow symlinked directories and does not enter a git directory. A directory the walk
// cannot see into is denied whole, because what it holds is not known. It happens when the sandbox is built: a
// repository created afterwards is not in it.
// A `.git` that is a symlink refuses the whole configuration: denying where it points leaves the link itself in a
// writable directory, where the sandbox can remove it and put a git directory of its own in its place.
// `writableWorkTree` names the one work tree whose own repository the operator chose to leave writable (the session
// working directory, see allowCwdGitWrite). Only its `.git` directory itself is left out, decided from the path alone and
// never from a commondir or gitdir file, because those are inside what the sandbox may then write and would let it
// widen the choice in the next session. Its hooks and config stay denied by this rule (not only by SRT's own protection
// of the working directory), and a `.git` that is a file -- a linked worktree or a submodule, whose hooks and config
// live in another repository -- is refused.
const repositorySearchDepth = 3;
export function repositoryControlPaths(writeRoots: readonly string[], writableWorkTree?: string): string[] {
  const writable = (path: string) => writeRoots.some(root => within(path, root));
  const denied = new Set<string>();
  // A path that does not exist holds no repository. Any other failure (a directory without search permission, say)
  // leaves unknown what is there, and the sandbox, running as the same user, could change the permission back: the
  // directory the scan could not see into is denied whole.
  const unknown = (error: unknown, directory: string) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && writable(directory)) denied.add(directory);
  };
  const real = (path: string) => { try { return realpathSync(path); } catch (error) { unknown(error, dirname(path)); return undefined; } };
  const addGitDirectory = (gitDirectory: string | undefined) => {
    if (!gitDirectory || denied.has(gitDirectory)) return;
    let stats;
    try { stats = statSync(gitDirectory); } catch (error) { unknown(error, dirname(gitDirectory)); return; }
    if (!stats.isDirectory()) return;
    if (writable(gitDirectory)) denied.add(gitDirectory);
    let common: string | undefined;
    try { common = readFileSync(join(gitDirectory, 'commondir'), 'utf8').trim(); } catch (error) { unknown(error, gitDirectory); common = undefined; }
    if (common) addGitDirectory(real(resolve(gitDirectory, common)));
  };
  const addEntry = (path: string) => {
    let stats;
    try { stats = lstatSync(path); } catch (error) { unknown(error, dirname(path)); return; }
    if (stats.isSymbolicLink()) throw new Error(`A writable directory holds a symlinked .git, which the sandbox could replace; make it a directory or a gitdir file: ${path}`);
    if (stats.isDirectory()) { addGitDirectory(path); return; }
    if (!stats.isFile()) return;
    if (writable(path)) denied.add(path);
    let pointer: string | undefined;
    try { pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(path, 'utf8'))?.[1]?.trim(); } catch (error) { unknown(error, dirname(path)); pointer = undefined; }
    if (pointer) addGitDirectory(real(resolve(dirname(path), pointer)));
  };
  const visit = (directory: string, level: number) => {
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch (error) { unknown(error, directory); return; }
    for (const entry of entries) if (gitMetadataSegment(entry.name)) addEntry(join(directory, entry.name));
    if (level >= repositorySearchDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !gitMetadataSegment(entry.name)) visit(join(directory, entry.name), level + 1);
    }
  };
  for (const root of writeRoots) visit(root, 1);
  if (writableWorkTree === undefined) return [...denied].sort();
  const own = join(writableWorkTree, '.git');
  let stats;
  try { stats = lstatSync(own); } catch { return [...denied].sort(); }
  if (!stats.isDirectory())
    throw new Error(`allowCwdGitWrite needs a working directory whose .git is a directory; ${own} is not (a linked worktree or a submodule keeps its hooks and config in another repository)`);
  denied.delete(own);
  return [...denied, join(own, 'hooks'), join(own, 'config')].sort();
}
// SRT applies read-only binds after writable binds, so an ancestor read grant must not cover a writable root.
function expandReadGrant(dir: string, writableRoots: string[]): string[] {
  if (writableRoots.includes(dir)) return [];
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
// The read and write sets a sandbox is actually given, in one place: the policy that SRT receives and the authz gate's
// ceiling are derived from the same function, so a path the execution accepts can never be refused by the gate (and a
// host-state directory can never be granted by either).
export function sandboxPaths(input: SandboxPathInput): SandboxPathSets {
  requireSandboxPathInput(input);
  const { config, temp, home } = input;
  const cwd = strictPath(input.cwd);
  const hostHome = canonicalPath(homedir());
  const agentDirs = [...new Set([input.agentDir ?? join(homedir(), '.pi/agent'), join(homedir(), '.pi/agent')].map(canonicalPath))];
  const sessionRoot = canonicalPath(dirname(temp));
  const userWrites = [cwd, ...config.readWrite.map(strictPath)];
  const userReads = config.readOnly.map(strictPath);
  for (const path of [...userWrites, ...userReads]) {
    if (overlaps(path, sessionRoot)) throw new Error(`Grant overlaps private SRT session state: ${path}`);
  }
  for (const path of userReads) {
    if (!statSync(path).isDirectory()) throw new Error(`readOnly must name directories: ${path}`);
    if (within(hostHome, path)) throw new Error(`Read grant exposes HOME or its ancestor: ${path}`);
    if (agentDirs.some(agent => within(agent, path))) throw new Error(`Read grant exposes pi state; grant a specific skills directory instead: ${path}`);
  }
  for (const path of userWrites) {
    if (agentDirs.some(agent => overlaps(path, agent))) throw new Error(`Write grant exposes pi state: ${path}`);
    if (isGitMetadataPath(path)) throw new Error(`Write grant is inside repository metadata: ${path}`);
  }
  const writes = [...userWrites, temp, home];
  for (const path of writes) {
    if (!statSync(path).isDirectory() || within(hostHome, path) || systemWriteRoots.some(p => within(p, path) || within(path, p)) || ['/tmp', '/private/tmp'].some(p => within(p, path))) throw new Error(`Writable directory is too broad: ${path}`);
    for (const protectedPath of [input.runtimeRoot, input.srtRoot, input.configPath, process.execPath, config.socatPath].filter((p): p is string => !!p)) {
      const target = canonicalPath(protectedPath);
      if (within(target, path)) throw new Error(`Install runtime and configuration outside writable directories: ${protectedPath}`);
    }
  }
  const expandedReads = [...new Set(userReads.flatMap(path => expandReadGrant(path, writes)))];
  const systemRoots = [...systemReadPaths, dirname(process.execPath), input.srtRoot, ...(config.socatPath ? [config.socatPath] : [])].filter(existsSync);
  const read = [...systemRoots, ...expandedReads, ...writes].filter(existsSync);
  const denyRead = [...config.denyRead.map(canonicalPath), ...agentDirs.flatMap(dir => [join(dir, 'auth.json'), join(dir, 'models.json'), join(dir, 'sessions')]), join(hostHome, '.ssh'), join(hostHome, '.aws'), join(hostHome, '.gnupg'), join(hostHome, '.netrc'), canonicalPath(input.configPath), '/tmp/claude', '/private/tmp/claude'];
  const denyWrite = [...agentDirs, input.runtimeRoot, input.srtRoot, input.configPath, process.execPath, '/tmp/claude', '/private/tmp/claude',
    ...repositoryControlPaths(userWrites, config.allowCwdGitWrite ? cwd : undefined)];
  // The gate's ledger and audit log are host state as well as its own: a child that a user widened to the session state
  // directory must not be able to rewrite the records of what it did.
  if (input.authzState) {
    for (const path of [input.authzState.stateDir, input.authzState.auditPath].map(canonicalPath)) {
      denyRead.push(path);
      denyWrite.push(path);
    }
  }
  return {
    roots: { read: [...new Set([...userReads, ...systemRoots, ...writes])], write: [...new Set(writes)] },
    binds: { read, write: writes, denyRead, denyWrite, credentials: denyRead },
  };
}
export function runtimePolicy(input: PolicyInput): SandboxRuntimeConfig {
  requireSandboxPathInput(input);
  const { config, mode } = input;
  const cwd = strictPath(input.cwd);
  // The host builds the sets once and hands them to the runner, so the bind list and the gate's ceiling are the same
  // object, and what the sandbox denies for the gate's state was decided by the session that owns that state.
  const sets = input.paths;
  return {
    filesystem: { denyRead: [literal('/'), ...sets.binds.denyRead.map(literal)], allowRead: sets.binds.read.map(literal), allowWrite: sets.binds.write.map(literal),
      denyWrite: sets.binds.denyWrite.map(literal) },
    credentials: { files: sets.binds.credentials.map(path => ({ path, mode: 'deny' as const })) },
    network: {
      allowedDomains: [], deniedDomains: [], deniedResolvedAddresses: privateAddressRanges,
      allowAllUnixSockets: false, allowLocalBinding: false, refuseOpaqueTunnels: true, requireHostMatch: true,
      tlsTerminate: { excludeDomains: [] },
      filterRequest: async request => {
        const allowed = mode !== 'off' && !request.headers.has('upgrade') && request.method !== 'CONNECT' &&
          (mode === 'http-all' || request.method === 'GET' || request.method === 'HEAD');
        return allowed ? { action: 'allow' } : { action: 'deny', reason: `Hiraishi network mode ${mode}: request refused. ${networkDenialGuidance(input.delegated)}` };
      },
    },
    ...(config.socatPath ? { socatPath: config.socatPath } : {}),
    git: { safeDirectories: [cwd] },
  };
}
