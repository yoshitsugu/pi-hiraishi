import { execFile, spawn as spawnProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { checkArgumentShapes, type ArgumentSchema } from './argument-shapes.ts';
import type { ExtensionAPI, ExtensionToolContext, ToolInfo } from '@earendil-works/pi-coding-agent';
import { canonicalPath, ceilingViolations, exceedsNetworkCeiling, inheritedRefusals, INHERITED_DEFINITION_LIMIT, INHERITED_LIST_LIMIT, droppedPathNote, hostPath, narrowerMode, networkRank, noHostPath, parseGrants, pathEntries, reachedAt, isLoadedFrom, within, type Ceiling, type Config, type Grants, type HostCommand, type HostOperation, type NetworkMode } from './policy.ts';
import type { RunOutcome } from './decision.ts';
import type { Records } from './records.ts';
import { INSTRUCTIONS_BUDGET, newest, type InstructionSet } from './instructions.ts';
import { initialControl, isStopped, offSince, type Control } from './control.ts';
import { DialogService, unavailableText, type DialogResult } from './dialogs.ts';
import { redactRouteTokens } from './route.ts';
// Linux caps one argv element at MAX_ARG_STRLEN (128 KiB); {grants} stays a little under it.
const GRANTS_ARGUMENT_BYTES = 120 * 1024;

export const HOST_TOOL = 'hiraishi_host';

export interface HostScope {
  /** ceiling.network.mode is what a child may start with unasked; ceiling.network.max is what no dialog goes past. */
  ceiling: Ceiling;
  /** The names this session protects; a child keeps them whatever configuration it reads. */
  protectedNames: string[];
  writable: string[];
  /** What sandboxReach gives for this session. It travels to a child, and no host command is taken from there. */
  reach: string[];
  denyRead: string[];
  /** Destinations the user refused in this session; a child bounces a first request for them. */
  deniedHosts: string[];
  /** Destinations the user refused in the session that started this one; they travel on to a grandchild. */
  inheritedHosts: string[];
  /** Destinations the user refused to send to, in this session or a parent; a child refuses sending to them too. */
  deniedSendHosts: string[];
  /** Definitions refused in this session or carried from its parent, by sha256: a child's auditor alone cannot admit them. */
  refusedDefinitions: string[];
  /** The user's instructions this session holds: typed here at the top level, or received from its own parent. */
  instructions: InstructionSet;
}
export interface HostExec { (bin: string, args: string[], options: { timeout: number; cwd: string; path: string[]; env?: string[]; signal?: AbortSignal }): Promise<HostRun> }
/** How a program that ran on the host ended. `error` is why it could not be started; `overflow` is set when its output was cut off and it was stopped for that. */
export interface HostRun { output: string; exitCode: number | null; signal?: string; timedOut: boolean; aborted: boolean; overflow?: true; error?: string }
/** One run of a host operation. `output` is the tail of stdout and stderr together, as they arrived. */
export interface ScriptRun extends HostRun { truncated: boolean }
const HOST_OUTPUT_BYTES = 4 * 1024 * 1024;
export const runOutcome = (ran: HostRun): RunOutcome =>
  ran.error !== undefined ? 'error' : ran.aborted ? 'cancelled' : ran.timedOut ? 'timeout' : ran.exitCode === 0 ? 'complete' : 'failed';
/** The words for how it ended, after the name of what ran. */
export const runEnding = (ran: HostRun, limitSeconds: number): string => {
  const partly = 'It, or something it started, may still be running, and what it did may have taken effect, so check before asking for it again';
  switch (runOutcome(ran)) {
    case 'error': return `could not be started (${ran.error})`;
    case 'cancelled': return `was stopped before it finished. ${partly}`;
    case 'timeout': return `was stopped after its limit of ${limitSeconds} seconds. ${partly}`;
    default: return ran.overflow ? `was stopped because it printed more than ${HOST_OUTPUT_BYTES / 1024 / 1024} MiB. ${partly}`
      : ran.signal ? `was ended by the signal ${ran.signal}` : `ended with exit code ${ran.exitCode ?? 'none'}`;
  }
};
export interface ScriptExec { (script: string, options: { name: string; cwd: string; env: Record<string, string>; timeout: number; signal: AbortSignal }): Promise<ScriptRun> }
export interface HostOptions {
  hiraishiPath: string;
  scope: (ctx: ExtensionToolContext) => HostScope;
  baseline: () => Config;
  commands: () => HostCommand[];
  exec?: HostExec;
  records?: Records;
  dialogs: DialogService;
  issuedTokens: Set<string>;
  /** Whether this session was started by another session's host bridge. */
  worker?: () => boolean;
  /** The route to the parent session: the bridge alone writes it, issuing a token per child it starts. Undefined means no route: the child starts without one. */
  route?: {
    issue(name: string, ctx: ExtensionToolContext, cwd: string, onConnected?: () => void): Promise<{ socket: string; token: string } | undefined>;
    revoke(token: string): void;
    retain(token: string): void;
  };
  /** The user's current stop and mode decisions. */
  control?: () => Control;
  /** The route token this session received from its own parent, if it has one. */
  receivedToken?: () => string | undefined;
}

type Request = { command: string; operation: string; name?: string; cwd?: string; task?: string; grants?: string; lines?: number; timeoutSeconds?: number };

const namePattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const textLimit = 8000;
const outputLimit = 32000;
const envKeys = ['HOME', 'PATH', 'TERM', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS'];
const parameters = {
  type: 'object', additionalProperties: false, required: ['command', 'operation'], properties: {
    command: { type: 'string', description: 'Configured host command name (hostCommands in the Hiraishi configuration).' },
    operation: { type: 'string', description: 'Configured operation of that command.' },
    name: { type: 'string', description: 'Child name for operations that take {name}: 1-32 of a-z, 0-9, - or _.' },
    cwd: { type: 'string', description: 'Existing directory for {cwd}. It becomes the child workspace and its default read/write root, so point it at a subdirectory to narrow the child. It must stay inside this session workspace, its write grants, or the configured write ceiling; otherwise the user is asked to approve it.' },
    task: { type: 'string', maxLength: textLimit, description: 'Text for {task}. It cannot begin with - or @, which the started program could read as an option or file argument.' },
    grants: { type: 'string', description: 'Optional JSON permissions for {grants}, same shape as --hiraishi-grants except hostCommands. denyRead hides extra child paths, including paths inside the child workspace, and is unioned with the session denyRead. Commands marked delegable in the configuration are passed to the child automatically; hostCommands in this JSON is refused. Grants are checked and then tightened against the session ceiling before the child starts. Without networkMode the child starts with the mode this session has now, lowered to a maxNetworkMode you give; give networkMode "off" to start it without network.' },
    lines: { type: 'integer', minimum: 0, maximum: 2000, description: 'Value for {lines}.' },
    timeoutSeconds: { type: 'integer', minimum: 1, maximum: 300, description: 'Wall-clock limit for the call; also substitutes {timeout}.' },
  },
} satisfies ArgumentSchema;
const result = (status: string, text: string) => ({ content: [{ type: 'text' as const, text }], details: { status } });
const clip = (text: string) => text.length > outputLimit ? text.slice(0, outputLimit) + '\n[Output truncated at 32,000 characters.]' : text;
const unique = (paths: string[]) => [...new Set(paths.map(canonicalPath))];
// Every path a child grant names, as it was validated. They are checked again after a dialog, because a directory can be
// replaced by a symlink while the user reads it.
// A request field that may be there or not: the tool is called with whatever the caller passed.
const fieldOf = (value: unknown, key: string): string => {
  const field = (value as Record<string, unknown> | undefined)?.[key];
  return typeof field === 'string' ? field : '';
};
/** A child resolves what it is given, so a directory that a sandbox swapped for a link would give it the link's target. */
const refuseMoved = (paths: readonly string[]) => {
  const moved = paths.find(path => canonicalPath(path) !== path);
  if (moved !== undefined) throw new Refused(`${moved} is no longer the directory this session was started with: it, or a directory above it, was replaced by a link. Nothing was started. The user has to put it back.`);
};
const grantPaths = (grants: Grants | undefined): string[] => grants
  ? [...grants.readOnly ?? [], ...grants.readWrite ?? [], ...grants.replace?.readOnly ?? [], ...grants.replace?.readWrite ?? [], ...grants.denyRead ?? []]
  : [];
// A delegable command never has starts: the type and validateHostCommands both rule it out.
const delegableCommands = (commands: HostCommand[]) => commands.filter(command => command.delegable === true &&
  command.operations.every(operation => operation.argv.every(arg => !arg.includes('{hiraishi}') && !arg.includes('{grants}')))).map(command => command.name);
class Cancelled extends Error { constructor() { super('Host command cancelled before it started.'); } }
// A decision about permissions: those are refusals worth recording. A malformed request is not.
class Refused extends Error {}

export interface ApprovalGrants {
  networkMode?: NetworkMode;
  maxNetworkMode?: NetworkMode;
  replace?: { readOnly?: string[]; readWrite?: string[] };
  denyRead?: string[];
  cwd?: string;
  noHostCommands?: boolean;
  hostCommands?: string[];
}
/** Everything the approval dialog shows; nothing is read from the environment or the clock. */
export interface ApprovalInput {
  command: string;
  operation: string;
  cwd: string;
  task?: string;
  lines?: number;
  timeout: number;
  granted?: ApprovalGrants;
  scope: HostScope;
  home?: string;
  sessionCommands?: string[];
}

const approvalWidth = 100;
const approvalTaskWidth = 80;
const approvalNote = '注意: 依頼欄はモデルの文章です。許可の判断材料にしないでください。';
const approvalNoGrants = 'grants: 未指定（構成の既定に従う）';
// ANSI sequences are dropped whole; control characters, format characters (bidi overrides) and line separators then
// become spaces instead of escape notation.
const ansi = /[\x1b\u009b](?:\[[0-9;?]*[ -/]*[@-~]|[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[@-Z\\-_])/gu;
const sanitize = (text: string) => text.replace(ansi, '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
const sanitizeValue = (value: unknown): unknown => Array.isArray(value) ? value.map(sanitizeValue)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, sanitizeValue(entry)]))
  : typeof value === 'string' ? sanitize(value) : value;
const shorten = (path: string, home?: string) => home && within(path, home) ? `~${path.slice(home.length)}` : path;
const displayPath = (path: string, home?: string) => sanitize(shorten(path, home));

// Terminals give these blocks two columns. Widths are measured in code points so a surrogate pair stays whole and a
// fullwidth character counts twice.
const wideRanges: readonly [number, number][] = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf],
  [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
];
const charWidth = (char: string) => {
  if (/\p{M}/u.test(char)) return 0;
  const code = char.codePointAt(0)!;
  return wideRanges.some(([from, to]) => code >= from && code <= to) ? 2 : 1;
};
export const displayWidth = (text: string) => [...text].reduce((total, char) => total + charWidth(char), 0);
const cut = (text: string, limit: number) => {
  if (displayWidth(text) <= limit) return text;
  let shown = '';
  let used = 0;
  for (const char of text) {
    const width = charWidth(char);
    if (used + width > limit - 1) break;
    shown += char;
    used += width;
  }
  return `${shown}…`;
};
const fit = (line: string, width = approvalWidth) => cut(line, width);
const fold = (values: string[], limit = 3) => values.length <= limit ? values.join(', ') : `${values.slice(0, limit).join(', ')} ほか ${values.length - limit} 件`;
const addedPaths = (paths: string[], roots: string[]) => [...new Set(paths)].filter(path => !roots.some(root => within(path, root)));

interface ApprovalDiff {
  write: string[];
  removedWrite: string[];
  read: string[];
  secret: string[];
  relaxed: string[];
  network: 'increase' | 'replace' | 'same';
  networkMode: NetworkMode;
  sessionNetwork: NetworkMode;
  delegated: string[];
  delegation: 'add' | 'replace' | 'same';
  same: string[];
  ceilingSame: string[];
}

function approvalDiff(input: ApprovalInput): ApprovalDiff {
  const granted = input.granted;
  const writes = [...new Set([input.cwd, ...(granted?.replace?.readWrite ?? [])])];
  const reads = [...new Set([input.cwd, ...(granted?.replace?.readOnly ?? []), ...(granted?.replace?.readWrite ?? [])])];
  const write = addedPaths(writes, input.scope.writable);
  const removedWrite = addedPaths(input.scope.writable, writes);
  const read = addedPaths(reads.filter(path => !write.includes(path)), [...input.scope.ceiling.readOnly, ...input.scope.writable]);
  const secret = addedPaths(granted?.denyRead ?? [], input.scope.denyRead);
  const relaxed = addedPaths(input.scope.denyRead, granted?.denyRead ?? []);
  // Raising either the mode or the ceiling asks for more network than the session has, and a child whose ceiling is the
  // session's own asks for no change.
  const asked = [granted?.networkMode ?? 'off', granted?.maxNetworkMode ?? 'off']
    .reduce((highest, mode) => networkRank(mode) > networkRank(highest) ? mode : highest, 'off' as NetworkMode);
  const networkMode = asked;
  const sessionNetwork = input.scope.ceiling.network.mode;
  const network = networkRank(networkMode) > networkRank(sessionNetwork) ? 'increase'
    : networkRank(networkMode) < networkRank(sessionNetwork) ? 'replace' : 'same';
  const delegated = granted?.hostCommands ?? [];
  const sessionCommands = input.sessionCommands ?? [];
  const identical = delegated.length === sessionCommands.length && delegated.every(name => sessionCommands.includes(name));
  const delegation = identical ? 'same' : delegated.length > sessionCommands.length ? 'add' : 'replace';
  // Only the writable set and denyRead are the session's effective state here; reads, network and delegation are
  // compared with the session ceiling, so they are reported apart instead of as "same as the session".
  const same = [write.length || removedWrite.length ? '' : '書込', secret.length || relaxed.length ? '' : '秘密'].filter(Boolean);
  const ceilingSame = [network === 'same' ? '通信' : '', delegation === 'same' ? '委譲' : ''].filter(Boolean);
  return { write, removedWrite, read, secret, relaxed, network, networkMode, sessionNetwork, delegated, delegation, same, ceilingSame };
}

// No labels for private data exist yet, so the level comes only from what the dialog can show.
function approvalDanger(diff: ApprovalDiff) {
  const reasons: string[] = [];
  if (diff.write.length) reasons.push('作業ディレクトリ外への書き込み');
  if (diff.network === 'increase') reasons.push('ネットワーク有効');
  if (diff.delegated.length) reasons.push('子への委譲');
  if (diff.relaxed.length) reasons.push('denyRead の緩和');
  return { level: reasons.length === 0 ? '低' : reasons.length <= 2 ? '中' : '高', reasons };
}

const cannotAsk = (command: string, operation: string, reason?: Parameters<typeof unavailableText>[0]) =>
  `The user could not be asked to approve ${command} ${operation} because ${unavailableText(reason)}, so it is refused. Nothing was started. Report it to the session that started this one.`;
const offWhileWaiting = 'An off was issued while the request was waiting; ask again.';

const approvalReason = (reasons: string[]) => reasons.length ? reasons.join('、') : 'セッションを超える追加なし';

const APPROVAL_CHOICES = ['拒否', '実行', '詳細'] as const;

const approvalFooter = (input: ApprovalInput, danger?: { level: string; reasons: string[] }) => {
  const lines = [`期限: ${input.timeout}秒`];
  if (input.lines !== undefined) lines.push(`回数: ${input.lines}行`);
  if (danger) lines.push(`! 危険度: ${danger.level} — ${approvalReason(danger.reasons)}`);
  lines.push(approvalNote);
  const task = sanitize(input.task ?? '');
  if (task) lines.push(`依頼: ${cut(task, approvalTaskWidth)}`);
  return lines;
};

/** Dialog body. Lines over 100 columns are cut instead of wrapped, and the task text stays out of the evidence. */
export function renderApproval(input: ApprovalInput): string[] {
  const lines: string[] = [
    `実行: ${sanitize(`${input.command} ${input.operation}`)}`,
    `場所: ${displayPath(input.cwd, input.home)}`,
  ];
  if (!input.granted) return [...lines, approvalNoGrants, ...approvalFooter(input)].map(line => fit(line));
  const diff = approvalDiff(input);
  for (const path of diff.write) lines.push(`+ 書込: ${displayPath(path, input.home)}`);
  for (const path of diff.removedWrite) lines.push(`± 書込: ${displayPath(path, input.home)}（セッションでは書ける）`);
  if (diff.read.length) lines.push(`+ 読取: ${fold(diff.read.map(path => displayPath(path, input.home)))}`);
  // The child read set is derived from the configuration and may be narrower than the ceiling, so it never claims
  // equality with the ceiling.
  else lines.push('読取: セッション上限を超える追加なし');
  if (diff.network === 'increase') lines.push(`+ 通信: ${diff.networkMode}`);
  if (diff.network === 'replace') lines.push(`± 通信: ${diff.networkMode}（今のモード: ${diff.sessionNetwork}）`);
  for (const path of diff.secret) lines.push(`秘密: 隠す ${displayPath(path, input.home)}`);
  for (const path of diff.relaxed) lines.push(`± 秘密: ${displayPath(path, input.home)}（セッションでは隠す）`);
  if (diff.delegation === 'add') lines.push(`+ 委譲: ${diff.delegated.map(sanitize).join(', ')}`);
  if (diff.delegation === 'replace')
    lines.push(`± 委譲: ${diff.delegated.length ? diff.delegated.map(sanitize).join(', ') : 'なし'}（セッション上限: ${(input.sessionCommands ?? []).length} 件）`);
  if (diff.same.length) lines.push(`${diff.same.join('・')}: セッションと同じ`);
  if (diff.ceilingSame.length) lines.push(`${diff.ceilingSame.join('・')}: セッション上限と同じ`);
  return [...lines, ...approvalFooter(input, approvalDanger(diff))].map(line => fit(line));
}

/** Unfolded view for the details screen: every path and the normalized grants, not cut to 100 columns. */
export function renderApprovalDetail(input: ApprovalInput): string[] {
  const granted = input.granted;
  const lines: string[] = ['Hiraishi 承認の詳細', `実行: ${sanitize(`${input.command} ${input.operation}`)}`, `場所: ${sanitize(input.cwd)}`];
  const section = (label: string, values: string[]) => {
    if (values.length) lines.push(`${label}:`, ...values.map(value => `  ${sanitize(value)}`));
  };
  if (granted) {
    section('書込', [...new Set([input.cwd, ...(granted.replace?.readWrite ?? [])])]);
    section('読取', [...new Set([input.cwd, ...(granted.replace?.readOnly ?? [])])]);
    section('秘密', granted.denyRead ?? []);
    section('委譲', granted.hostCommands ?? []);
    lines.push(`通信: ${granted.networkMode ?? 'off'}（上限 ${granted.maxNetworkMode ?? 'off'}）`);
  }
  lines.push(`期限: ${input.timeout}秒`);
  if (input.lines !== undefined) lines.push(`回数: ${input.lines}行`);
  if (granted) {
    const danger = approvalDanger(approvalDiff(input));
    lines.push(`! 危険度: ${danger.level} — ${approvalReason(danger.reasons)}`);
    lines.push('grants:', ...JSON.stringify(sanitizeValue(granted), null, 2).split('\n'));
  } else {
    lines.push(approvalNoGrants);
  }
  const task = sanitize(input.task ?? '');
  if (task) lines.push(`依頼: ${task}`);
  lines.push(approvalNote);
  return lines;
}

const askApproval = (dialogs: DialogService, ctx: ExtensionToolContext, input: ApprovalInput, signal: AbortSignal | undefined, stopped: () => boolean): Promise<DialogResult> =>
  dialogs.ask(ctx, {
    dialog: 'host-child', title: renderApproval(input).join('\n'), choices: APPROVAL_CHOICES,
    continuation: {
      trigger: '詳細', dialog: 'host-child', title: renderApprovalDetail(input).join('\n'), choices: ['戻る', '拒否'], back: '戻る',
    },
  }, { signal, stopped });

function request(value: unknown): Request {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid host request');
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some(key => !['command', 'operation', 'name', 'cwd', 'task', 'grants', 'lines', 'timeoutSeconds'].includes(key))) throw new Error('Invalid host request');
  if (typeof p.command !== 'string' || !p.command.trim() || p.command.length > 64) throw new Error('Invalid command name');
  if (typeof p.operation !== 'string' || !p.operation.trim() || p.operation.length > 64) throw new Error('Invalid operation name');
  if (p.name !== undefined && (typeof p.name !== 'string' || !namePattern.test(p.name))) throw new Error('Invalid name: 1-32 of a-z, 0-9, - or _');
  if (p.cwd !== undefined && (typeof p.cwd !== 'string' || !isAbsolute(p.cwd))) throw new Error('Invalid cwd: use an absolute path');
  if (p.task !== undefined && (typeof p.task !== 'string' || !p.task.trim() || p.task.length > textLimit)) throw new Error(`Invalid task: 1-${textLimit} characters required`);
  if (p.grants !== undefined && (typeof p.grants !== 'string' || !p.grants.trim() || p.grants.length > textLimit)) throw new Error('Invalid grants');
  if (p.lines !== undefined && (!Number.isInteger(p.lines) || (p.lines as number) < 0 || (p.lines as number) > 2000)) throw new Error('Invalid lines');
  if (p.timeoutSeconds !== undefined && (!Number.isInteger(p.timeoutSeconds) || (p.timeoutSeconds as number) < 1 || (p.timeoutSeconds as number) > 300)) throw new Error('Invalid timeoutSeconds');
  return p as Request;
}

const defaultExec: HostExec = (bin, args, options) => new Promise(resolve => {
  const keys = [...new Set([...envKeys, ...(options.env ?? [])])];
  const env: NodeJS.ProcessEnv = Object.fromEntries(keys.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]!]));
  env.PATH = options.path.join(':');
  // A bash that the program starts with its stdin on our pipe takes that for a remote shell at shell level 1, and reads
  // the user's startup files, which can put back what this PATH leaves out.
  env.SHLVL = '1';
  const child = execFile(bin, args, { timeout: options.timeout * 1000, cwd: options.cwd, env, signal: options.signal, maxBuffer: HOST_OUTPUT_BYTES },
    (error, stdout, stderr) => {
      const overflow = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      const aborted = !!options.signal?.aborted && !ended();
      resolve({
        output: `${stdout}${stderr}`.trim(),
        exitCode: !error ? 0 : typeof error.code === 'number' ? error.code : null,
        ...(error?.signal ? { signal: error.signal } : {}), ...(overflow ? { overflow } : {}),
        // Only the limits and a cancellation kill it from here. A program may then still end with a status of its own, and
        // one that runs as another user cannot be killed, which comes back as an error of `kill`.
        timedOut: (child.killed || error?.syscall === 'kill') && !aborted && !overflow, aborted,
        ...(error && child.pid === undefined ? { error: error.message } : {}),
      });
    });
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  // Something the program left running can hold its output open. Its result is settled by then, so a cancellation ends
  // the wait for the rest and nothing else.
  options.signal?.addEventListener('abort', () => { if (ended()) { child.stdout?.destroy(); child.stderr?.destroy(); } }, { once: true });
  child.stdin?.end();
});

/** What a run of a host operation returns to the agent: the end of its output, where an error or a summary usually is. */
export const RUN_OUTPUT_BYTES = 16 * 1024;
const KILL_GRACE_MS = 2_000;

/**
 * Run a host operation's reviewed script with /bin/bash and nothing else: the environment is exactly `env`, the arguments
 * are already in it as values, and no startup file is read. The script leads a process group of its own, so a timeout,
 * a cancellation or the script's own end stops whatever it started in that group as well.
 */
export const runBash: ScriptExec = (script, options) => new Promise(resolve => {
  let tail = Buffer.alloc(0), total = 0, exitCode: number | null = null, timedOut = false, aborted = false, exited = false, settled = false;
  let error: string | undefined, hard: NodeJS.Timeout | undefined, ended: string | undefined;
  const child = spawnProcess('/bin/bash', ['--noprofile', '--norc', '-c', script, options.name],
    { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const group = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, signal); } catch { /* already gone */ } };
  const stop = () => { group('SIGTERM'); hard ??= setTimeout(() => { hard = undefined; group('SIGKILL'); }, KILL_GRACE_MS); };
  const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeout * 1000);
  // After bash has exited, the run's result is settled: a cancellation then only ends the wait for the leftovers.
  const abort = () => {
    if (!exited) { aborted = true; stop(); return; }
    child.stdout?.destroy(); child.stderr?.destroy(); finish();
  };
  if (options.signal.aborted) abort(); else options.signal.addEventListener('abort', abort, { once: true });
  const keep = (chunk: Buffer) => {
    total += chunk.length;
    tail = Buffer.concat([tail, chunk]);
    if (tail.length > RUN_OUTPUT_BYTES) tail = tail.subarray(tail.length - RUN_OUTPUT_BYTES);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  child.on('exit', (code, killedBy) => {
    exited = true;
    exitCode = code;
    ended = killedBy ?? undefined;
    clearTimeout(timer);
    stop();
    // A process that left the group can keep the output pipes open, and 'close' would then never come: the run ends
    // without the rest of its output instead of outliving its time limit.
    setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(); }, KILL_GRACE_MS + 500).unref();
  });
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // The script has ended, so what it left in the group gets no further grace: it is killed now, not left running.
    if (hard) { clearTimeout(hard); hard = undefined; group('SIGKILL'); }
    options.signal.removeEventListener('abort', abort);
    const truncated = total > RUN_OUTPUT_BYTES;
    // A cut can fall inside a character; what is left of it is not output.
    const output = truncated ? tail.toString('utf8').replace(/^\uFFFD+/, '') : tail.toString('utf8');
    resolve({ output, truncated, exitCode, timedOut, aborted, ...(ended ? { signal: ended } : {}), ...(error ? { error } : {}) });
  };
  child.on('error', failure => { error = failure.message; finish(); });
  child.on('close', finish);
});

// The dialog shows what the child may do; the user's own instructions would only push those lines off the screen.
const shownGrants = (preview: string): ApprovalGrants => {
  const { instructions, ...granted } = JSON.parse(preview) as ApprovalGrants & { instructions?: InstructionSet };
  return instructions ? { ...granted, instructions: `${instructions.items.length} 件` } as ApprovalGrants : granted;
};

export function installHostBridge(pi: ExtensionAPI, options: HostOptions) {
  const exec = options.exec ?? defaultExec;
  const controlNow = options.control ?? (() => initialControl);
  const records = options.records;
  const dialogs = options.dialogs;
  const started = new Map<string, Set<string>>();
  const trackedChildren = (command: string) => {
    const tracked = started.get(command) ?? new Set<string>();
    started.set(command, tracked);
    return tracked;
  };
  const running = new Set<AbortController>();
  // Runs are also kept apart, because `/hiraishi off` stops them and leaves the host commands alone.
  const runs = new Set<AbortController>();
  // Every token this session's bridge issued, revoked ones included, and the one this session received: none may appear
  // in a result or error text, whatever operation the output came from.
  const issuedTokens = options.issuedTokens;
  const redact = (text: string): string => redactRouteTokens(text, [...issuedTokens, options.receivedToken?.() ?? '']);
  const owns = (info: ToolInfo | undefined) => !!info && info.name === HOST_TOOL &&
    info.parameters === parameters && isLoadedFrom(info.sourceInfo.path, options.hiraishiPath) && info.sourceInfo.source !== 'builtin';

  // The child reads its own config baseline, so every delegated grant is intersected with it and rewritten as an exact
  // set. That keeps the child inside this session even when the caller used replace, and it never widens the ceiling.
  // `route` is the address the bridge issued for this child; the preview the dialog shows is built without it, so the
  // token never appears in a dialog.
  const childGrants = (requested: Grants | undefined, scope: HostScope, request: Request, networkCeiling: NetworkMode, workspace?: string, route?: { socket: string; token: string }) => {
    // The refusals travel whole or not at all: silently dropping the newest ones would let a child ask again for a
    // destination this session's user refused. More than one argv element can carry is a fault, so the child does not start.
    // Both lists travel: what this session refused and what it inherited from its own parent, so the rule reaches a
    // grandchild as well.
    const refused = inheritedRefusals(scope.inheritedHosts, scope.deniedHosts);
    const refusedSend = scope.deniedSendHosts;
    if (refused.length + refusedSend.length > INHERITED_LIST_LIMIT)
      throw new Refused(`This session refused ${refused.length + refusedSend.length} destinations, more than the ${INHERITED_LIST_LIMIT} a child can carry; start a new session to delegate.`);
    const refusedDefinitions = scope.refusedDefinitions;
    if (refusedDefinitions.length > INHERITED_DEFINITION_LIMIT)
      throw new Refused(`This session refused ${refusedDefinitions.length} definitions, more than the ${INHERITED_DEFINITION_LIMIT} a child can carry; start a new session to delegate.`);
    if (requested?.hostCommands !== undefined)
      throw new Error('Invalid {grants}: hostCommands cannot be selected by the caller; only commands marked delegable in the configuration are passed to a child.');
    if (requested?.instructions !== undefined)
      throw new Error('Invalid {grants}: instructions cannot be given by the caller; the bridge passes the user\'s own instructions to the child.');
    const baseline = options.baseline();
    const delegable = delegableCommands(options.commands());
    const delegate = (name: 'readOnly' | 'readWrite') => {
      const wanted = [...new Set([...(requested?.[name] ?? []), ...(requested?.replace?.[name] ?? [])].map(canonicalPath))];
      for (const path of wanted)
        if (!baseline[name].some(root => within(path, root)))
          throw new Error(`${name} ${path} is not in the configuration baseline, so a host-launched child cannot hold it; ask the user to add it to the configuration.`);
      const passed = [...new Set([...wanted, ...baseline[name].filter(path => scope.ceiling[name].some(root => within(path, root)))])];
      refuseMoved(passed);
      return passed;
    };
    // A child the caller says nothing about works as this session does now, so delegating a task does not take the
    // network away from it. Raising only the ceiling leaves the child at that mode until it is raised there.
    const networkMode = narrowerMode(requested?.networkMode ?? scope.ceiling.network.mode, networkCeiling);
    const grants = {
      networkMode,
      maxNetworkMode: networkCeiling,
      replace: { readOnly: delegate('readOnly'), readWrite: delegate('readWrite') },
      denyRead: unique([...baseline.denyRead, ...scope.denyRead, ...(requested?.denyRead ?? [])]),
      cwd: workspace ?? canonicalPath(request.cwd ?? scope.writable[0]!),
      noHostCommands: true,
      ...(delegable.length ? { hostCommands: delegable } : {}),
      parent: { protectedNames: [...new Set(scope.protectedNames)], writeRoots: scope.reach, cwd: canonicalPath(scope.writable[0]!), ...(route ? { route } : {}) },
      ...(refused.length ? { deniedHosts: refused } : {}),
      ...(refusedSend.length ? { deniedSendHosts: refusedSend } : {}),
      ...(refusedDefinitions.length ? { refusedDefinitions } : {}),
    };
    const base = JSON.stringify(grants);
    if (!scope.instructions.items.length && !scope.instructions.omitted) return base;
    // The instructions share the one argv element with the refusals, so they get what the rest leaves under the limit,
    // newest first; the child is told how many it did not receive.
    const key = Buffer.byteLength(',"instructions":', 'utf8');
    const room = Math.min(INSTRUCTIONS_BUDGET, GRANTS_ARGUMENT_BYTES - Buffer.byteLength(base, 'utf8') - key);
    const withInstructions = JSON.stringify({ ...grants, instructions: newest(scope.instructions.items, room, scope.instructions.omitted) });
    // Without even the count, the child would take the instructions to be none, so it does not start.
    if (Buffer.byteLength(withInstructions, 'utf8') > GRANTS_ARGUMENT_BYTES)
      throw new Refused('This session holds the user\'s instructions, and with its refusals they do not fit the one argument a child receives; start a new session to delegate.');
    return withInstructions;
  };

  const substitute = async (template: string[], request: Request, operation: HostOperation, commandName: string, scope: HostScope, timeout: number, signal: AbortSignal | undefined, ctx: ExtensionToolContext, check: () => void, starting: boolean, onConnected: () => void) => {
    const before = controlNow();
    const used = new Set(template.flatMap(entry => entry.match(/\{[a-z]+\}/g) ?? []));
    // Every placeholder is exactly one argv element, so a template means the same whatever program it runs.
    const values = new Map<string, string[]>();
    if (used.has('{name}')) {
      if (!request.name) throw new Error(`${operation.name} requires name`);
      values.set('{name}', [request.name]);
    }
    if (used.has('{task}')) {
      if (!request.task?.trim()) throw new Error(`${operation.name} requires task`);
      // A leading - or @ would be parsed by the started program as an option or a file argument.
      if (/^[-@]/.test(request.task.trimStart())) throw new Error('task must not begin with - or @');
      values.set('{task}', [request.task]);
    }
    if (used.has('{lines}')) values.set('{lines}', [String(request.lines ?? 0)]);
    if (used.has('{timeout}')) values.set('{timeout}', [String(timeout)]);
    if (used.has('{hiraishi}')) values.set('{hiraishi}', [options.hiraishiPath]);
    // A child may start with the mode this session has now. Anything above it, and a workspace outside the writable
    // set, is the user's decision; without an interactive UI nothing starts.
    let requested: Grants | undefined;
    let wantedNetwork: NetworkMode | undefined;
    if (used.has('{grants}')) {
      if (request.grants) {
        requested = parseGrants(request.grants);
        const violations = ceilingViolations(requested, scope.ceiling);
        if (violations.length) throw new Refused(JSON.stringify({ reason: 'Requested child permissions exceed this session ceiling.', violations, nextStep: 'Request only permissions within the ceiling, or ask the user to widen the configuration.' }));
      }
      wantedNetwork = requested?.maxNetworkMode ?? requested?.networkMode;
    }
    const networkBeyond = exceedsNetworkCeiling(wantedNetwork, scope.ceiling.network.mode);
    const childCeiling = narrowerMode(wantedNetwork ?? scope.ceiling.network.mode, scope.ceiling.network.max);
    check();
    let cwd: string | undefined;
    if (used.has('{cwd}')) {
      const requestedCwd = request.cwd ?? scope.writable[0]!;
      cwd = canonicalPath(requestedCwd);
      let directory = false;
      try { directory = statSync(cwd).isDirectory(); } catch { directory = false; }
      if (!directory) throw new Error(`cwd ${requestedCwd} is not an existing directory.`);
    }
    // The directory a child that does not name one will run in. It is fixed here, before the question is asked, so the
    // answer can only be about this directory.
    let workspace: string | undefined;
    if (used.has('{grants}')) {
      if (cwd === undefined) refuseMoved([scope.writable[0]!]);
      const requestedWorkspace = cwd ?? canonicalPath(request.cwd ?? scope.writable[0]!);
      let directory = false;
      try { directory = statSync(requestedWorkspace).isDirectory(); } catch { directory = false; }
      if (!directory) throw new Error(`workspace ${requestedWorkspace} is not an existing directory.`);
      workspace = requestedWorkspace;
    }
    const preview = used.has('{grants}') ? childGrants(requested, scope, request, childCeiling, workspace) : undefined;
    const cwdOutside = cwd !== undefined && !scope.writable.some(root => within(cwd, root)) &&
      !scope.ceiling.readWrite.some(root => within(cwd, root));
    // The paths the user is about to see. A directory swapped for a symlink while the dialog is open must not become the
    // child's workspace or a grant after the answer.
    const checkedPaths = [...new Set([...(cwd !== undefined ? [cwd] : []), ...(workspace !== undefined ? [workspace] : []), ...grantPaths(requested)])];
    // While the user has stopped the session, a child that asks for more network than the session has is refused
    // without a dialog: the child would start off anyway, so the answer would decide nothing.
    if (networkBeyond && isStopped(controlNow()))
      throw new Refused(`The session is stopped with /hiraishi off, so a child asking for network mode ${wantedNetwork} is refused without a dialog. Ask the user to turn the session on with /hiraishi on, then ask again.`);
    if (networkBeyond || cwdOutside) {
      if (!dialogs.canAsk(ctx)) {
        if (options.worker?.()) throw new Refused(cannotAsk(commandName, operation.name));
        if (networkBeyond && cwdOutside) throw new Refused(`The child would run with network mode ${wantedNetwork} and in ${cwd}, both outside this session. Ask the user to raise the mode with /hiraishi-network and to add the directory to maxReadWrite in the Hiraishi configuration.`);
        if (networkBeyond) throw new Refused(`The child would run with network mode ${wantedNetwork}, above this session's current mode ${scope.ceiling.network.mode}, and no interactive UI is available to approve it. Ask the user to raise the mode with /hiraishi-network, or request ${scope.ceiling.network.mode} or less.`);
        throw new Refused(`cwd ${cwd} is outside this session's writable workspace and write ceiling. A child workspace is writable, so it cannot be a read-only grant. Ask the user to add it to maxReadWrite in the Hiraishi configuration.`);
      }
      const answer = await askApproval(dialogs, ctx, {
        command: commandName, operation: operation.name, cwd: workspace ?? cwd ?? scope.writable[0]!,
        ...(request.task !== undefined ? { task: request.task } : {}),
        ...(request.lines !== undefined ? { lines: request.lines } : {}),
        timeout,
        ...(preview ? { granted: shownGrants(preview) } : {}),
        scope, home: canonicalPath(homedir()), sessionCommands: delegableCommands(options.commands()),
      }, signal, () => offSince(before, controlNow()));
      if (answer.kind !== 'chosen' || answer.choice !== '実行') {
        if (answer.kind === 'closed' || answer.kind === 'cancelled' || signal?.aborted) throw new Cancelled();
        if (answer.kind === 'unavailable') {
          if (answer.cause) throw answer.cause;
          if (options.worker?.()) throw new Refused(cannotAsk(commandName, operation.name, answer.reason));
          throw new Refused(`The user could not be asked to approve ${commandName} ${operation.name}. Nothing was started.`);
        }
        if (answer.kind === 'stopped') throw new Refused(offWhileWaiting);
        if (answer.kind === 'deadline') throw new Refused(`The approval for ${commandName} ${operation.name} reached its deadline. Nothing was started.`);
        throw new Refused(`User refused ${networkBeyond ? `network mode ${wantedNetwork}` : `cwd ${cwd}`} for ${commandName} ${operation.name}.`);
      }
    }
    // The token is issued before the final re-checks, so the wait for it is covered by them: a directory swapped or a
    // session switched while the issue waited is caught below, and anything that fails from here on revokes the token
    // again. No route means the child starts without one; a session that ended refuses the start instead. The route
    // goes to any operation that starts a child or runs {hiraishi}, not only the command's starts operation.
    let issued: { socket: string; token: string } | undefined;
    try {
      if (used.has('{grants}') && (starting || used.has('{hiraishi}'))) {
        issued = await options.route?.issue(request.name ?? commandName, ctx, workspace ?? cwd ?? scope.writable[0]!, onConnected);
        if (issued) issuedTokens.add(issued.token);
      }
      if (signal?.aborted) throw new Cancelled();
      if (offSince(before, controlNow())) throw new Refused(offWhileWaiting);
      // The request was made for the session as it was: a mode change while it waited, dialog or issue included,
      // means it now asks for something other than what was shown, so it goes back instead of starting the child.
      const now = options.scope(ctx);
      if (now.ceiling.network.mode !== scope.ceiling.network.mode)
        throw new Refused(`The session network mode changed from ${scope.ceiling.network.mode} to ${now.ceiling.network.mode} while the request was waiting; ask again with the current session.`);
      scope = now;
      try { check(); } catch (error) { throw new Refused(`${(error as Error).message} This changed while the request was waiting.`); }
      for (const path of checkedPaths) {
        if (canonicalPath(path) !== path) throw new Refused(`${path} changed while the request was waiting; ask again with the current path.`);
      }
      if (cwd !== undefined) {
        let directory = false;
        try { directory = statSync(cwd).isDirectory(); } catch { directory = false; }
        if (!directory) throw new Refused(`${cwd} is no longer an existing directory; ask again with the current path.`);
      }
      if (used.has('{grants}')) values.set('{grants}', [childGrants(requested, scope, request, childCeiling, workspace, issued)]);
      if (cwd !== undefined) values.set('{cwd}', [cwd]);
      const argv = template.flatMap(entry => {
        const name = entry.match(/^\{([a-z]+)\}$/)?.[1];
        if (!name) return [entry];
        if (!values.has(`{${name}}`)) throw new Error(`Unsupported placeholder {${name}}`);
        return values.get(`{${name}}`)!;
      });
      return { argv, issued };
    } catch (error) {
      if (issued) options.route?.revoke(issued.token);
      throw error;
    }
  };

  // Everything this bridge starts is stopped with the session: `reset` aborts what is still running.
  const stoppedWithSession = async <T>(signal: AbortSignal | undefined, work: (stopping: AbortSignal) => Promise<T>, also?: Set<AbortController>) => {
    const controller = new AbortController();
    running.add(controller);
    also?.add(controller);
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    try { return await work(controller.signal); }
    finally { running.delete(controller); also?.delete(controller); signal?.removeEventListener('abort', abort); }
  };
  const spawn = async (bin: string, argv: string[], timeout: number, cwd: string, path: string[], env: string[] | undefined, signal?: AbortSignal) => {
    if (signal?.aborted) throw new Cancelled();
    // The child's argv is exactly what the template asked for: nothing is appended after it.
    return stoppedWithSession(signal, stopping => exec(bin, argv, { timeout, cwd, path, env, signal: stopping }));
  };
  /** Run a host operation from the dictionary. What may run, and with which values, is decided before this is called. */
  const runOperation = async (script: string, run: { name: string; cwd: string; env: Record<string, string>; timeout: number }, signal?: AbortSignal): Promise<ScriptRun> => {
    const ran: ScriptRun = signal?.aborted ? { output: '', truncated: false, exitCode: null, timedOut: false, aborted: true }
      : await stoppedWithSession(signal, stopping => runBash(script, { ...run, signal: stopping }), runs);
    return { ...ran, output: redact(ran.output), ...(ran.error !== undefined ? { error: redact(ran.error) } : {}) };
  };
  /** Stop the host operations still running; the host commands keep running. */
  const stopRuns = () => { for (const controller of runs) controller.abort(); };

  pi.registerTool({
    name: HOST_TOOL, label: 'Host command', parameters, prepareArguments: (input: unknown) => checkArgumentShapes(input, parameters) as any, executionMode: 'sequential',
    description: 'Run a host command that the Hiraishi configuration explicitly allows, with fixed argv templates. Each operation maps typed arguments onto placeholders such as {name}, {cwd} or {grants}; the model cannot choose the binary, add flags or use a shell, and task text cannot start with - or @. {cwd} is the child workspace and its default read/write root. Every child grant is rewritten against this session ceiling before the child starts. An approval appears on this session\'s screen, or on the parent session\'s screen when this session is a host-command worker, never in the worker\'s tab. When nothing is configured this tool reports that no host commands are available.',
    promptGuidelines: ['Use hiraishi_host only for the operations the configuration lists; bash cannot reach host-only tools from inside the sandbox. Pass cwd per task so each child gets its own workspace; it must be writable in this session or covered by the configured write ceiling. Point cwd at a subdirectory to narrow a child. Keep grants within the session ceiling. Only commands marked delegable in the configuration are passed to a child; do not put hostCommands in grants. Add denyRead to grants to hide specific paths from that child, including paths inside its workspace; it is unioned with the session denies. Avoid hiding files the child needs. Read results back with the configured read operation.'],
    reachesTools: () => [],
    async execute(id, input, signal, _onUpdate, ctx) {
      if (!owns(pi.getAllTools().find(tool => tool.name === HOST_TOOL))) throw new Error('Hiraishi host bridge was replaced; execution refused');
      if (signal?.aborted) return result('cancelled', new Cancelled().message);
      records?.enter(id, HOST_TOOL);
      try {
        const p = request(input);
        const scope = options.scope(ctx);
        const command = options.commands().find(entry => entry.name === p.command);
        if (!command) throw new Error(options.commands().length ? `Unknown host command ${p.command}` : 'No host commands are configured. Add hostCommands to the Hiraishi configuration.');
        const operation = command.operations.find(entry => entry.name === p.operation);
        if (!operation) throw new Error(`Unknown operation ${p.operation} for ${command.name}`);
        const used = new Set(operation.argv.flatMap(entry => entry.match(/\{[a-z]+\}/g) ?? []));
        for (const [placeholder, value] of [['{name}', p.name], ['{cwd}', p.cwd], ['{task}', p.task], ['{grants}', p.grants], ['{lines}', p.lines]] as const)
          if (value !== undefined && !used.has(placeholder)) throw new Error(`${operation.name} does not accept ${placeholder.slice(1, -1)}`);
        const bin = canonicalPath(command.path);
        const reached = reachedAt(command.path, scope.reach);
        if (reached !== undefined)
          throw new Refused(`Host command ${command.name} was not started: its path ${command.path} goes through ${reached}, which an agent can write (the working directory, readWrite, maxReadWrite, or the same of the session that started this one), so an agent may have replaced it. The user can put the program outside those directories and change its path in hostCommands.`);
        const path = hostPath(pathEntries(), scope.reach);
        // With an empty PATH, a shell looks a bare command up in its working directory.
        if (!path.kept.length)
          throw new Refused(`Host command ${command.name} was not started. ${noHostPath(path.dropped)}`);
        const timeout = Math.min(p.timeoutSeconds ?? operation.timeoutSeconds ?? 120, operation.timeoutSeconds ?? 3600);
        const usesName = used.has('{name}');
        const { argv, issued } = await substitute(operation.argv, p, operation, command.name, scope, timeout, signal, ctx, () => {
          const tracked = trackedChildren(command.name);
          if (usesName && command.starts && operation.name !== command.starts && (!p.name || !tracked.has(p.name)))
            throw new Error(`Unknown child ${p.name}. This bridge only controls children it started.`);
          if (usesName && command.starts === operation.name && p.name && tracked.has(p.name))
            throw new Error(`A child named ${p.name} already exists for ${command.name}.`);
        }, command.starts === operation.name, () => {
          if (usesName && command.starts === operation.name && p.name) trackedChildren(command.name).add(p.name);
        });
        const ran = await spawn(bin, argv, timeout, '/', path.kept, command.env, signal).catch((error: Error): HostRun => {
          if (error instanceof Cancelled) { if (issued) options.route?.revoke(issued.token); throw error; }
          return { output: '', exitCode: null, timedOut: false, aborted: false, error: error.message };
        });
        const outcome = runOutcome(ran);
        // Nothing started uses the token of a program that did not start. Any other launch that did not complete keeps it,
        // because startup may have begun, so a late child can still connect.
        if (issued && outcome === 'error') options.route?.revoke(issued.token);
        else if (issued && outcome !== 'complete') options.route?.retain(issued.token);
        // A use of a registered operation is recorded with how it ended; a program that could not be started shows as error.
        records?.grant('host-command', `${command.name} ${operation.name}`, { usesName, status: outcome, ...(ran.exitCode !== null ? { exitCode: ran.exitCode } : {}), ...(ran.signal ? { signal: ran.signal } : {}) });
        // Redact before clipping: a child's output can echo its argv, token included, from any operation.
        const output = clip(redact(ran.output));
        if (outcome !== 'complete') {
          const note = outcome === 'failed' && !ran.overflow && path.dropped.length ? `\n[Hiraishi: ${redact(droppedPathNote(path.dropped))}]` : '';
          return result(outcome === 'cancelled' ? 'cancelled' : 'failed',
            `${command.name} ${operation.name} ${redact(runEnding(ran, timeout))}.${output ? `\n\nOutput:\n${output}` : ' No output.'}${note}`);
        }
        if (usesName && command.starts === operation.name && p.name) trackedChildren(command.name).add(p.name);
        return result('complete', output || `${command.name} ${operation.name} finished without output.`);
      } catch (error) {
        const message = redact(String((error as Error).message)).slice(0, 4000);
        // A decision about permissions is a refusal; a malformed request is not.
        if (!(error instanceof Cancelled) && !signal?.aborted && error instanceof Refused)
          records?.denial('host-command', `${fieldOf(input, 'command')} ${fieldOf(input, 'operation')}`.trim(), message);
        return result(error instanceof Cancelled || signal?.aborted ? 'cancelled' : 'blocked', message);
      } finally { records?.leave(id); }
    },
  });

  const reset = () => {
    started.clear();
    for (const controller of running) controller.abort();
    running.clear();
  };
  return { owns, reset, runOperation, stopRuns };
}
