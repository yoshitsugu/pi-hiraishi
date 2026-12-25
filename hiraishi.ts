import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition, getAgentDir,
  type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { canonicalPath, ceilingOf, ceilingViolations, configuredNetwork, isNetworkMode, loadConfig, mergeGrants, NETWORK_DENIAL_GUIDANCE, networkRank, ObsoleteSettingError, parseGrants, restrictGrants, startedByCaller, within, type Config, type FileConfig, type NetworkMode, type ParentRoute } from './policy.ts';
import { SandboxSession } from './session.ts';
import { attachRefusalNotes, createOperations } from './tools.ts';
import { installSubagent } from './subagent.ts';
import { installHostBridge, HOST_TOOL } from './host-bridge.ts';
import { installRequest, REQUEST_TOOL } from './request.ts';
import { OperationStore } from './operations.ts';
import { SubagentSandboxes } from './subagent-sandbox.ts';
import { installFooter } from './footer.ts';
import type { DenialCount, NetworkDenial, NetworkUse } from './protocol.ts';
import { Records } from './records.ts';
import { INSTRUCTION_ENTRY, InstructionCapture, newest, onBranch, recordedInProcess, type InstructionSet } from './instructions.ts';
import { connectRoute, RouteServer, type RouteConnection, type RouteState } from './route.ts';

// The session log is where the judgment record lives, so a log the sandbox could rewrite has to end the session.
class SessionLogError extends Error {}

/**
 * Run one tool body and attach the refusals that belonged to no single command. A file tool has nowhere to print them
 * while it runs, and a failed call has no result to append to, so there they go into the error message. (bash prints
 * them as it runs and puts the ones a failed call kept into the error message itself.)
 */
export async function executed<T extends { content: readonly unknown[] }>(tool: string, run: () => Promise<T>, refusalNotes: () => string): Promise<T> {
  try {
    const result = await run();
    return tool === 'bash' ? result : attachRefusalNotes(result, refusalNotes());
  } catch (error) {
    const notes = tool === 'bash' ? '' : refusalNotes();
    throw notes ? new Error(`${(error as Error).message}\n${notes}`) : error;
  }
}

/**
 * One refusal as the runner reported it, written to the judgment record and kept for the auditor that checks a quota add.
 * It reaches both even when no single command could claim it, so a refusal without a command is not lost to the check.
 */
export function noteRefusal(records: Records, request: Pick<ReturnType<typeof installRequest>, 'noteDenials'>, session: SandboxSession, denial: NetworkDenial) {
  records.denial(denial.kind, denial.target, denial.code);
  request.noteDenials(session, [{ ...denial, count: 1 }]);
}

/**
 * The mode `on` restores. It only lifts an off: in an open mode it keeps the mode it finds, so a memory of an earlier off
 * never lowers a mode the user chose after it. The remembered mode was in force when it was recorded, so only the
 * `allowlist` fallback can sit above the ceiling; a session whose ceiling is off has nothing to restore, and says so
 * instead of a switch that would be refused.
 */
export const restoreMode = (current: NetworkMode, remembered: NetworkMode | undefined, ceiling: NetworkMode): NetworkMode | undefined => {
  if (current !== 'off') return current;
  const target = remembered ?? 'allowlist';
  return networkRank(target) <= networkRank(ceiling) ? target : undefined;
};

/**
 * What a mode command does to the session. `off` stops the sandboxes the session started even when the mode is already
 * off: a child started while off, with the user's approval, is still running, and off is the user's stop. Every other
 * mode change stops them as well, because they keep the mode they started with.
 */
export const commandSteps = (command: 'off' | 'on' | undefined, target: NetworkMode, previous: NetworkMode) =>
  ({ changing: target !== previous, stopChildren: target !== previous || command === 'off' });

export default function hiraishi(pi: ExtensionAPI) {
  const configPath = resolve(process.env.HIRAISHI_CONFIG ?? join(getAgentDir(), 'hiraishi', 'config.json'));
  let session: SandboxSession | undefined;
  let error = 'Hiraishi session has not started';
  let lifecycle = {};
  // The mode the last off left behind. `on` restores it, and the screen names it, so both read it through commandMode.
  let modeBeforeOff: NetworkMode | undefined;
  // Set by /hiraishi off and cleared by a later command that reaches another mode, unless another off was issued after
  // that command: while it is set no host operation starts. It is the user's stop, not the mode, so a session that merely starts with the network off can still run them.
  let halted = false;
  // Counts the offs, so that a run decided across an off and the next on still does not start.
  let stops = 0;
  let stopsAtStop: number | undefined;
  let retirement = Promise.resolve();
  let hostCommands: Config['hostCommands'] = [];
  let hostBaseline: FileConfig | undefined;
  const records = new Records();
  const recorded = recordedInProcess();
  const capture = new InstructionCapture(recorded);
  // The flag is read when called: pi sets the extension's flags after this factory returns.
  const callerStarted = () => startedByCaller(pi.getFlag('hiraishi-grants'));
  // What the parent's bridge passed. A session a caller started records nothing typed into it: the agent that started it
  // can type into its terminal.
  let received: InstructionSet | undefined;
  // The route the parent's bridge passed, held here like the instructions: it never reaches the Config or the runner.
  let receivedRoute: ParentRoute | undefined;
  // The last whole state heard from the parent for each route token, on globalThis like the instructions record: pi
  // re-creates the extension on /new and reloads its module on /reload, and a child that could not reconnect must keep
  // the off and the instructions it last received on that token.
  const PARENT_STATE_HEARD = Symbol.for('pi-hiraishi.parent-state.v1');
  const parentStateHeard = (): Map<string, RouteState> => {
    const holder = globalThis as { [PARENT_STATE_HEARD]?: Map<string, RouteState> };
    return holder[PARENT_STATE_HEARD] ??= new Map();
  };
  // A switch destroys the old screen before pi builds the next one. The count survives that rebuild and is shown after
  // the next start, including a failed one, or on the next input if the switch was cancelled.
  const ROUTE_WORKERS_NOTICE = Symbol.for('pi-hiraishi.route-workers-notice.v1');
  const routeNoticeHolder = globalThis as { [ROUTE_WORKERS_NOTICE]?: number };
  const instructions = (ctx: ExtensionContext): InstructionSet => callerStarted()
    ? received ?? { items: [], omitted: 0 }
    : newest(onBranch(ctx.sessionManager.getBranch(), recorded));
  // The route to the children this session started (parent side), and to the parent that started this session (child
  // side). A session is never both: a delegated child cannot start a child of its own.
  let routeServer: RouteServer | undefined;
  let routeClient: RouteConnection | undefined;
  let routeStatus: 'connected' | 'disconnected' | undefined;
  // Set while the parent is off: the child's on and mode names are refused, and its off still passes.
  let parentOff = false;
  // The last parent off count issued here. An instructions-only state with the same count is not another off.
  let parentOffStops = -1;
  // Set once the session has ended: no new route server is created for a child started from a finished session.
  let routeEnded = false;
  let instructionFailureShown = false;
  // Where pi keeps this session's log, read once per start. A session without a log (--no-session, or a host that does
  // not offer the session-log API at all) records nothing and has no log to protect.
  let sessionLog: string | undefined;
  let recordFailureShown = false;
  const children = new SubagentSandboxes(undefined, (_child, denial) => records.denial(denial.kind, denial.target, denial.code));
  const sourcePath = fileURLToPath(import.meta.url);
  const schemas = new Map<string, object>();
  const owns = (name: string) => {
    const info = pi.getAllTools().find(tool => tool.name === name);
    return !!info && info.parameters === schemas.get(name) && info.sourceInfo.path === sourcePath;
  };
  const current = (ctx: ExtensionContext) => {
    if (!session || session.status !== 'ready') throw new Error(session ? `Hiraishi sandbox ${session.status}: ${session.failureReason}` : error);
    if (canonicalPath(ctx.cwd) !== session.cwd) throw new Error('Working directory changed; start a new session');
    return children.current(session);
  };
  const display = (ctx: ExtensionContext) => {
    ctx.ui.setStatus('hiraishi', session?.status === 'ready' ? `🛡️[sandbox:on,network:${session.mode}${session.ceilingMode !== session.mode ? `/max:${session.ceilingMode}` : ''}]` : `🛡️[sandbox:${session?.status ?? 'unavailable'},network:unavailable]`);
  };
  // The state the children are sent whole on every change, assembled in one place. issueRoute uses sendState directly:
  // unlike later changes, a failure there must abort the child start before a token exists.
  const sendState = (ctx: ExtensionContext) => routeServer?.setState({ off: halted, stops, instructions: instructions(ctx) });
  const routeWarning = (ctx: ExtensionContext, message: string) => {
    ctx.ui.notify(message, 'warning');
    if (!ctx.hasUI) console.error(message);
  };
  const publish = (ctx: ExtensionContext) => {
    try { sendState(ctx); }
    catch { routeWarning(ctx, 'Hiraishi: 経路の状態を送れませんでした。作業者に off が届いていない可能性があります。'); }
  };
  // Outside applyOff, which sends only after its stop processing, every change of halted goes through here.
  const setHalted = (value: boolean, ctx: ExtensionContext) => {
    if (halted === value) return;
    halted = value;
    publish(ctx);
  };
  const showRouteNotice = (ctx: ExtensionContext) => {
    const workers = routeNoticeHolder[ROUTE_WORKERS_NOTICE];
    if (workers === undefined) return;
    delete routeNoticeHolder[ROUTE_WORKERS_NOTICE];
    routeWarning(ctx, `Hiraishi: ${workers} 人の作業者との経路が切れました。以後の off と指示は届きません。`);
  };
  // The route ends with the session: the children keep the state they had when the connection closed. One cleanup for
  // both the stop of a session and the start of the next, so a variable added to the route cannot miss one of them.
  const closeRoute = () => {
    routeClient?.close();
    routeServer?.close();
    routeClient = undefined;
    routeServer = undefined;
    routeStatus = undefined;
    parentOff = false;
    parentOffStops = -1;
  };
  // The parent side of the route is created when the first child starts, and never in a session that starts none.
  // A route that cannot be created leaves the child without one; the user hears it once per session. A session that
  // has ended creates nothing: a child started from it is not started at all.
  let routeFailureShown = false;
  const issueRoute = async (name: string, ctx: ExtensionToolContext): Promise<{ socket: string; token: string } | undefined> => {
    if (routeEnded) throw new Error('Hiraishi: this session has ended, so no child is started');
    const server = routeServer ??= new RouteServer({
      onConnect: child => records.grant('route-connect', child),
      onDisconnect: child => records.grant('route-disconnect', child),
      onOffSent: child => records.grant('route-off-sent', child),
    });
    // Publish before issuing: if assembling the state throws, no token exists that the caller could fail to revoke.
    sendState(ctx);
    let address: { socket: string; token: string } | undefined;
    try { address = await server.issue(name); } catch { address = undefined; }
    if (address === undefined) {
      // A server that closed while the issue waited means the session ended, not that no route could be made: the
      // child must not start from a finished session, and this is not the "could not create" notice.
      if (server.closed || routeEnded) throw new Error('Hiraishi: the session ended while the route was being created, so no child is started');
      records.grant('route-absent', name);
      if (!routeFailureShown) {
        routeFailureShown = true;
        routeWarning(ctx, 'Hiraishi: 子への経路を作れませんでした。子は経路なしで起動します。このセッションの off と後から打たれた指示は子に届きません。');
      }
      return undefined;
    }
    return address;
  };
  pi.registerFlag('hiraishi-grants', {
    type: 'string',
    description: `JSON session permissions granted by the caller, e.g. '{"networkMode":"http-get","maxNetworkMode":"http-get","readOnly":["/docs"],"replace":{"readOnly":["/docs"]},"denyRead":["/project/.env"]}'. Directory grants are additive; replace drops baseline directories explicitly; denyRead only grows; maxNetworkMode lowers the session ceiling. cwd pins the expected workspace; noHostCommands drops host commands for delegated work, and hostCommands lists configured command names to keep (with noHostCommands, only those remain). Requests beyond maxNetworkMode ask the user in interactive sessions and refuse the session otherwise. The configuration's maxReadOnly and maxReadWrite raise the path ceiling without adding grants. A session started by another Hiraishi session's host bridge also carries parent.route, the route back to that session, which its bridge alone writes: the parent's off and the instructions it records later arrive on it. A parent.route a caller writes into {grants} is rebuilt by the bridge and never reaches the child.`,
  });
  const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
  let refused = false;
  const resolveGrants = async (ctx: ExtensionContext, baseline: FileConfig): Promise<Config> => {
    const raw = pi.getFlag('hiraishi-grants');
    if (typeof raw !== 'string' || !raw.trim()) return baseline;
    let grants;
    try { grants = parseGrants(raw); }
    catch (error) { refused = !ctx.hasUI; throw error; }
    received = grants.instructions;
    receivedRoute = grants.parent?.route;
    const mergeResolvedGrants = (requested: ReturnType<typeof parseGrants>) => {
      try { return mergeGrants(baseline, requested); }
      catch (error) { refused = !ctx.hasUI; throw error; }
    };
    if (grants.expectedCwd && grants.expectedCwd !== canonicalPath(ctx.cwd)) {
      refused = !ctx.hasUI;
      throw new Error(`Working directory changed since this child was launched: expected ${grants.expectedCwd}`);
    }
    const violations = ceilingViolations(grants, ceilingOf(baseline, undefined, configuredNetwork(baseline)));
    if (!violations.length) return mergeResolvedGrants(grants);
    // A caller that cannot ask the user must not get a session at all.
    refused = true;
    if (!ctx.hasUI) throw new Error(`Requested Hiraishi permissions exceed the session ceiling and no interactive UI is available to approve them: ${violations.join('; ')}`);
    // The raw grants name the route's token, so the copy the dialog shows drops it: the token appears nowhere but the
    // child's own argv.
    let shown = raw;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const parent = parsed.parent as Record<string, unknown> | undefined;
      if (parent && typeof parent === 'object' && !Array.isArray(parent) && 'route' in parent) {
        const { route: _route, ...rest } = parent;
        parsed.parent = rest;
        shown = JSON.stringify(parsed);
      }
    } catch { /* the raw text was parsed above; this is only the copy the dialog shows */ }
    const requested = clean(shown.length > 1000 ? `${shown.slice(0, 1000)}…` : shown);
    const listed = violations.slice(0, 10).map(v => `- ${clean(v)}`).join('\n') + (violations.length > 10 ? `\n… ${violations.length - 10} more` : '');
    const asked = Date.now();
    let choice: string | undefined;
    try {
      choice = await ctx.ui.select(`Hiraishi permission request exceeds the session ceiling (maxNetworkMode: ${baseline.maxNetworkMode})\nRequested: ${requested}\nViolations:\n${listed}`,
        ['Allow requested permissions', 'Start with baseline permissions', 'Refuse to start']);
    } finally {
      // The dialog is recorded once, answered or not.
      records.dialog('session-grants', choice ?? 'none', Date.now() - asked);
    }
    if (choice === 'Allow requested permissions') return mergeResolvedGrants(grants);
    if (choice === 'Start with baseline permissions') return restrictGrants(baseline, grants);
    refused = true;
    throw new Error('Hiraishi permission request refused by the user');
  };
  const definitionFor = (name: string, active: SandboxSession, cwd: string, signal?: AbortSignal, onNetworkDenied?: () => void,
    onDenials?: (denials: DenialCount[]) => void,
    onUses?: (uses: NetworkUse[]) => void) => {
    const operations = createOperations(active, signal, onNetworkDenied, onDenials, onUses);
    const definition: ToolDefinition<any, any, any> = (() => {
      switch (name) {
        case 'read': return createReadToolDefinition(cwd, { operations: operations.read });
        case 'write': return createWriteToolDefinition(cwd, { operations: operations.write });
        case 'edit': return createEditToolDefinition(cwd, { operations: operations.edit });
        case 'bash': return createBashToolDefinition(cwd, { operations: operations.bash, exposeSessionEnvironment: false });
        default: throw new Error(`Unsupported tool: ${name}`);
      }
    })();
    return { definition, refusalNotes: operations.refusalNotes };
  };
  // Only bash carries a command, and a nested call may carry no input at all, so nothing is read without checking.
  const commandOf = (input: unknown): string | undefined => {
    const command = (input as { command?: unknown } | undefined)?.command;
    return typeof command === 'string' ? command : undefined;
  };
  const initial: ToolDefinition<any, any, any>[] = [createReadToolDefinition(process.cwd()), createWriteToolDefinition(process.cwd()), createEditToolDefinition(process.cwd()), createBashToolDefinition(process.cwd())];
  for (const definition of initial) {
    const parameters = { ...definition.parameters }; schemas.set(definition.name, parameters);
    pi.registerTool({ ...definition, parameters, ...(definition.name === 'bash' ? { promptGuidelines: [...(definition.promptGuidelines ?? []), NETWORK_DENIAL_GUIDANCE] } : {}), async execute(id, input, signal, onUpdate, ctx) {
      const active = current(ctx); const epoch = active.epoch;
      if (!owns(definition.name)) throw new Error('Hiraishi tool was replaced; execution refused');
      let networkDenied = false;
      // Tool definitions resolve relative paths from ctx.cwd, so a subagent workspace must replace it here.
      const toolContext = active.cwd === ctx.cwd ? ctx : { ...ctx, cwd: active.cwd };
      // Recording this call is what lets a refusal name the tool and, for bash, the command that was running.
      const command = definition.name === 'bash' ? commandOf(input) : undefined;
      records.enter(id, definition.name, command);
      try {
        // The refusals this request reports belong to this call, so they carry its id and command.
        const { definition: built, refusalNotes } = definitionFor(definition.name, active, active.cwd, signal, () => { networkDenied = true; },
          denials => { records.denials(denials, { tool: definition.name, call: id, ...(command !== undefined ? { command } : {}) }); request.noteDenials(active, denials); },
          uses => { for (const use of uses) records.grant('network-use', use.host, { connections: use.connections, lastUsedAt: new Date(use.lastUsedAt).toISOString() }); request.noteUses(active, uses); });
        const result = await executed(definition.name, () => built.execute(id, input as never, signal, onUpdate as never, toolContext), refusalNotes);
        active.assertEpoch(epoch);
        if (active !== current(ctx)) throw new Error('Session changed; discard this result');
        return networkDenied ? { ...result, details: { ...result.details, networkDenied: true } } : result;
      } finally { records.leave(id); }
    } });
  }
  const ceilingNow = (parent: SandboxSession) => ceilingOf(parent.config, parent.cwd,
    halted ? { ...parent.network, mode: 'off' as const } : parent.network);
  const subagent = installSubagent(pi, ctx => {
    const parent = current(ctx), epoch = parent.epoch, stopsAtSnapshot = stops;
    return () => parent === session && parent.status === 'ready' && parent.epoch === epoch && stops === stopsAtSnapshot;
  }, (ctx, permissions, signal, workspaceCwd) => children.open(current(ctx), ctx, permissions, signal, workspaceCwd),
  ctx => ceilingNow(current(ctx)), records, () => parentOff);
  const bridge = installHostBridge(pi, {
    hiraishiPath: sourcePath,
    commands: () => hostCommands ?? [],
    baseline: () => hostBaseline ?? loadConfig(configPath),
    route: { issue: issueRoute, revoke: token => routeServer?.revoke(token) },
    halted: () => halted,
    stops: () => stops,
    receivedToken: () => receivedRoute?.token,
    scope: ctx => {
      const parent = current(ctx);
      return {
        ceiling: ceilingNow(parent),
        protectedNames: parent.config.protectedNames,
        writable: [parent.cwd, ...parent.config.readWrite], denyRead: parent.config.denyRead,
        inheritedWriteRoots: parent.config.parentWriteRoots ?? [],
        deniedHosts: parent.deniedHosts(),
        inheritedHosts: parent.config.deniedHosts ?? [],
        deniedSendHosts: parent.deniedSendHosts(),
        refusedDefinitions: request.refusedDefinitions(parent),
        instructions: instructions(ctx),
      };
    },
    records,
  });
  const request = installRequest(pi, {
    session: ctx => current(ctx), caller: active => children.callerOf(active), records,
    operations: new OperationStore(join(getAgentDir(), 'hiraishi', 'operations.json')),
    // A subagent's call runs with its caller's context, so it is judged by the caller's instructions.
    instructions, fromParent: callerStarted, run: bridge.runOperation, halted: () => halted, stops: () => stops,
    route: () => ({
      workers: routeServer?.children() ?? [],
      ...(callerStarted() ? { parent: { status: routeStatus ?? 'none', off: parentOff } } : {}),
    }),
  });
  pi.on('tool_call', (event, ctx) => {
    // The call never reaches a tool body, so its attribution comes from this event alone.
    const command = event.toolName === 'bash' ? commandOf(event.input) : undefined;
    const who = { tool: event.toolName, call: typeof event.toolCallId === 'string' ? event.toolCallId : undefined, ...(command !== undefined ? { command } : {}) };
    try {
      current(ctx);
      if (owns(event.toolName) || event.toolName === 'hiraishi_subagent' && subagent.owns(pi.getAllTools().find(tool => tool.name === event.toolName)) ||
          event.toolName === REQUEST_TOOL && request.owns(pi.getAllTools().find(tool => tool.name === event.toolName)) ||
          event.toolName === HOST_TOOL && bridge.owns(pi.getAllTools().find(tool => tool.name === event.toolName))) return;
      const reason = `Hiraishi refuses unadapted tool ${event.toolName}. Use read, write, edit, bash, hiraishi_subagent, hiraishi_request or hiraishi_host.`;
      records.denial('tool', event.toolName, reason, who);
      return { block: true, reason };
    } catch (e) {
      const reason = String((e as Error).message);
      records.denial('session', event.toolName, reason, who);
      return { block: true, reason };
    }
  });
  pi.on('user_bash', (_event, ctx) => ({ operations: { exec: async (command, cwd, options) => {
    const active = current(ctx);
    return createOperations(active).bash.exec(command, cwd, options);
  } } }));
  // Everything an off changes besides the mode switch itself, in one place: a typed off, a parent off and a first
  // state that is off all pass through here, so a later addition to the off processing cannot miss one of them. The
  // caller owns the mode: a running session changes to off, a starting session starts off, and `remembered` is the
  // mode an on returns to (undefined when the caller sets it later, after a successful switch).
  const applyOff = (ctx: ExtensionContext, via: 'user' | 'parent', remembered: NetworkMode | undefined) => {
    stops++;
    halted = true;
    bridge.stopRuns();
    if (via === 'parent') {
      parentOff = true;
      records.grant('route-off-received', 'parent');
    }
    if (remembered !== undefined && remembered !== 'off') modeBeforeOff = remembered;
    // Sending last keeps a publish failure from preventing any stop processing. This also sends a repeated off's new count.
    publish(ctx);
  };
  const stop = (notify: boolean) => {
    stopsAtStop = stops;
    lifecycle = {};
    modeBeforeOff = undefined;
    routeEnded = true;
    // Count before the cleanup clears the server. The notice waits for the deferred start hook or the next input.
    const workers = routeServer?.children().filter(worker => worker.status === 'connected').length ?? 0;
    if (notify && workers > 0) routeNoticeHolder[ROUTE_WORKERS_NOTICE] = workers;
    closeRoute();
    const active = session;
    // The last mode of the session is what tells "ended while off" apart from "ended while open", and whatever was
    // counted but not yet written goes with it.
    if (active) records.session('end', active.mode, active.ceilingMode);
    records.flush();
    records.detach();
    session = undefined;
    error = 'Hiraishi session has ended';
    hostCommands = [];
    hostBaseline = undefined;
    bridge.reset();
    const ending = active?.stop();
    // A child that could not be closed still has to be visible to later starts, the same way a failed teardown is.
    const closing = children.stop().then(result => { if (result.failure) throw result.failure; });
    retirement = Promise.all([retirement, ending, closing]).then(() => {});
    // Keep failed cleanup observable to subsequent starts even when pi catches hook errors.
    void retirement.catch(() => {});
    return retirement;
  };
  pi.on('session_before_switch', () => stop(true));
  pi.on('session_before_fork', () => stop(true));
  pi.on('session_before_tree', () => stop(true));
  // /reload ends the old extension with session_shutdown alone. A quit, or a cleanup with no reason, has no next
  // session to show a deferred count; a shutdown after a before_* hook finds the route already closed.
  pi.on('session_shutdown', event => {
    const reason = (event as { reason?: string } | undefined)?.reason;
    if (reason === undefined || reason === 'quit') delete routeNoticeHolder[ROUTE_WORKERS_NOTICE];
    return stop(reason !== undefined && reason !== 'quit');
  });
  const start = async (ctx: ExtensionContext) => {
    installFooter(pi, ctx);
    refused = false;
    // A session never inherits the memory of an earlier one, even if it starts without a stop of its own: a route left
    // over from such a session is closed here rather than kept.
    closeRoute();
    routeEnded = false;
    routeFailureShown = false;
    modeBeforeOff = undefined;
    const offDuringSwitch = stopsAtStop !== undefined && stops > stopsAtStop;
    stopsAtStop = undefined;
    if (!offDuringSwitch) setHalted(false, ctx);
    const token = lifecycle;
    // The startup finishes at the head of the mode-command queue: a command issued while the sandbox starts — a parent
    // off, a typed /hiraishi off — runs after it, in the order it arrived, instead of failing with "sandbox changing".
    const startup = (async () => {
    try {
      await retirement;
      if (token !== lifecycle) return;
      if (session) throw new Error('A Hiraishi session is already active');
      // Every CLI flag is read here: pi registers the extension's flags after the factory returns, and the command line
      // values arrive with the session.
      const baseline = loadConfig(configPath);
      hostBaseline = baseline;
      // The record is attached before anything else can ask the user or decide anything, so those decisions are in it.
      // A context without the session-log API is a session without a log: nothing to write to and nothing to protect.
      sessionLog = typeof ctx.sessionManager?.getSessionFile === 'function' ? ctx.sessionManager.getSessionFile() : undefined;
      recordFailureShown = false;
      records.attach((type, data) => {
        // Without a session log (--no-session) there is nowhere to write; that is not a failure.
        if (sessionLog === undefined) return;
        try { pi.appendEntry(type, data); }
        catch (recordError) {
          if (!recordFailureShown) {
            recordFailureShown = true;
            ctx.ui.notify(`Hiraishi: the judgment record could not be written: ${(recordError as Error).message}`, 'error');
          }
          throw recordError;
        }
      });
      // A session a caller started (host command children) carries its grants on the command line. That is the one
      // signal that survives into the child process; in-process children are made with `delegated` already set.
      const delegated = callerStarted();
      const config = await resolveGrants(ctx, baseline);
      // A log the sandbox could read or rewrite is not a record of what happened. Only a session that has one is
      // checked: with --no-session there is no log to protect.
      if (sessionLog !== undefined) {
        const granted = [ctx.cwd, ...config.readOnly, ...config.readWrite, ...config.maxReadOnly, ...config.maxReadWrite].map(canonicalPath);
        for (const path of [sessionLog].filter((value): value is string => !!value)) {
          // Only a log the sandbox can reach counts: a grant inside the log's directory leaves the log itself unreadable.
          if (granted.some(root => within(canonicalPath(path), root)))
            throw new SessionLogError(`The session log ${path} is inside a read or write grant; move the session directory or narrow the grant, then start again`);
        }
      }
      // The record describes the configuration file itself, so a session started with extra command-line grants keeps
      // the same digest as one without them.
      try { records.settings(readFileSync(configPath, 'utf8')); } catch { records.settings(''); }
      hostCommands = config.hostCommands ?? [];
      // The route to the parent is connected before the sandbox starts, so a first state that is off starts the session
      // off and the network never opens even for a moment.
      let startMode = config.networkMode;
      if (offDuringSwitch) {
        // An off typed after the old session stopped must survive this same-instance /tree start.
        applyOff(ctx, 'user', config.networkMode);
        startMode = 'off';
        records.grant('network-mode', 'off', { command: 'off', stopped: 0 });
      }
      const route = receivedRoute;
      if (route) {
        const opened = await connectRoute(route, {
          onState: state => { if (token === lifecycle) handleParentState(state, ctx); },
          onDisconnect: () => { if (token === lifecycle) handleRouteDisconnect(); },
        });
        if (token !== lifecycle) { opened?.connection.close(); return; }
        if (opened) {
          routeClient = opened.connection;
          routeStatus = 'connected';
          records.grant('route-connect', 'parent');
          received = opened.first.instructions;
          parentStateHeard().set(route.token, opened.first);
          parentOffStops = opened.first.off ? opened.first.stops : -1;
          if (opened.first.off) {
            // The same processing as a /hiraishi off typed here, except that the mode starts off instead of changing.
            applyOff(ctx, 'parent', config.networkMode);
            startMode = 'off';
            records.grant('network-mode', 'off', { command: 'off', via: 'parent', stopped: 0 });
          }
        } else {
          // A route was passed but did not connect: the last whole state wins over the argv it started with.
          records.grant('route-absent', 'parent');
          const remembered = parentStateHeard().get(route.token);
          if (remembered) received = remembered.instructions;
          let notice = 'Hiraishi: 親との経路につなげませんでした。経路なしで起動します。親の off と後から打たれた指示は届きません。';
          if (remembered?.off) {
            parentOffStops = remembered.stops;
            applyOff(ctx, 'parent', config.networkMode);
            startMode = 'off';
            records.grant('network-mode', 'off', { command: 'off', via: 'parent', stopped: 0 });
            notice = 'Hiraishi: 親との経路につなげませんでした。親が off だったため、このセッションも off で起動します。戻すには pi を再起動してください。';
          }
          routeWarning(ctx, notice);
        }
      }
      const active = new SandboxSession(canonicalPath(ctx.cwd), configPath, config, getAgentDir(), delegated, config.maxNetworkMode);
      active.onDenial = denial => noteRefusal(records, request, active, denial);
      session = active;
      await active.start(startMode);
      records.session('start', active.mode, active.ceilingMode);
    } catch (e) {
      if (token !== lifecycle) return;
      // A session that failed to start holds no route: close it so the parent does not list the child as connected.
      const client = routeClient;
      routeClient = undefined;
      routeStatus = undefined;
      client?.close();
      // A removed setting and a log the sandbox could rewrite both end the session instead of leaving tools unarmed.
      if (e instanceof ObsoleteSettingError || e instanceof SessionLogError) refused = true;
      error = String((e as Error).message);
      ctx.ui.notify(`Hiraishi unavailable: ${error}`, 'error');
      if (refused && !ctx.hasUI) {
        // Only a refused permission request ends the process; other startup failures keep the session with tools unavailable.
        console.error(`Hiraishi unavailable: ${error}`);
        ctx.shutdown();
        return;
      }
    }
    if (token === lifecycle) display(ctx);
    })();
    commandQueue = commandQueue.then(() => startup, () => startup).then(() => {}, () => {});
    await startup;
    // start itself is not in this queue; only startup is. Keep waiting while commands add a new tail.
    let seen: Promise<void> | undefined;
    while (seen !== commandQueue) { seen = commandQueue; await seen; }
    // /tree clears the chat after this hook returns, so the notice goes out on the next turn, not into the old screen.
    setTimeout(() => { if (token === lifecycle) showRouteNotice(ctx); }, 0);
  };
  pi.on('input', (event, ctx) => {
    capture.input(event, ctx.mode, callerStarted(), ctx.sessionManager.getBranch().length);
    showRouteNotice(ctx);
  });
  // The user message is saved before the reply starts, so its instruction is paired with it then. A run that ends with
  // nothing queued settles what never became a message.
  const flushInstructions = (ctx: ExtensionContext, idle: boolean) => {
    if (!capture.waiting) return;
    // The capture records every instruction before it writes any to the log, so a failure while writing leaves them in
    // force, and only the log lacks this one and the others of the same flush.
    let writing = false;
    try { capture.flush(ctx.sessionManager.getBranch(), data => { writing = true; pi.appendEntry(INSTRUCTION_ENTRY, data); writing = false; }, idle); }
    catch (error) {
      if (!instructionFailureShown) {
        instructionFailureShown = true;
        ctx.ui.notify(writing ? `Hiraishi: your instruction counts, but could not be written to the session log: ${(error as Error).message}`
          : `Hiraishi: your instruction could not be recorded: ${(error as Error).message}`, 'error');
      }
    }
    // The children receive the instructions whole, as they stand after this flush.
    publish(ctx);
  };
  pi.on('message_start', (event, ctx) => { if (event.message.role === 'assistant') flushInstructions(ctx, false); });
  pi.on('agent_end', (_event, ctx) => flushInstructions(ctx, !ctx.hasPendingMessages()));
  pi.on('session_start', (_event, ctx) => start(ctx));
  pi.on('session_tree', (_event, ctx) => { capture.forget(); return start(ctx); });

  // Mode-changing commands run one at a time, in the order they arrived: an off that arrives while an on is still
  // switching waits its turn instead of failing with "sandbox changing" and leaving the network open. The immediate
  // part of an off (halted, stops, stopRuns) happens at issue time, without waiting in line. A command that was still
  // waiting when the session switched does not reach the next session.
  let commandQueue: Promise<void> = Promise.resolve();
  const enqueueCommand = (work: () => Promise<void>): Promise<void> => {
    const mine = commandQueue.then(work);
    commandQueue = mine.then(() => {}, () => {});
    return mine;
  };
  const issueModeCommand = (request: { arg: string; command: 'off' | 'on' | undefined; via: 'user' | 'parent' }, ctx: ExtensionContext): Promise<void> => {
    const token = lifecycle;
    // Off stops the host operations first, before anything that can fail or wait, and keeps new ones from starting.
    if (request.arg === 'off') applyOff(ctx, request.via, undefined);
    // A command may lift the stop only if no off was issued after it: an on that finishes after a later off must not.
    const stopsAtIssue = stops;
    return enqueueCommand(async () => {
      if (token !== lifecycle) return;
      let previous: NetworkMode | undefined;
      let target: NetworkMode | undefined;
      let stopped = 0;
      const failures: string[] = [];
      try {
        const active = current(ctx);
        previous = active.mode;
        // The one place the mode a command switches to is decided, so the screen's line and the switch cannot disagree.
        target = request.command === 'on' ? restoreMode(previous, modeBeforeOff, active.ceilingMode) : request.arg as NetworkMode;
        // The same judgment guards the queue wait and the last step before changeMode: an off can arrive during either.
        const commandRefusal = (): string | undefined => {
          if (target === 'off') return undefined;
          if (token !== lifecycle) return 'the session changed while this command was waiting, so it does not switch the mode';
          if (parentOff) return target === undefined
            ? 'the parent is off, so this command does not lift the stop'
            : `the parent is off, so this command does not switch the mode to ${target}`;
          if (stops !== stopsAtIssue) return target === undefined
            ? `an off was issued after this on, so host operations stay stopped (this session's ceiling is ${active.ceilingMode}, so there is no mode to restore)`
            : `an off was issued after this command, so it does not switch the mode to ${target}`;
          return undefined;
        };
        const refusal = commandRefusal();
        if (refusal) throw new Error(refusal);
        if (target === undefined) {
          // With no later off and no parent off, on is still the user's word that host operations may run again.
          setHalted(false, ctx);
          throw new Error(`this session's ceiling is ${active.ceilingMode}, so there is no mode to restore; host operations may run again`);
        }
        const steps = commandSteps(request.command, target, previous);
        if (steps.changing) ctx.ui.notify('Changing network mode stops running tools and downloads. Completed external effects cannot be undone.', 'warning');
        // A child that fails to close is reported, but it must not leave the session open: the switch goes ahead.
        if (steps.stopChildren) {
          const closing = await children.stop();
          stopped = closing.stopped;
          if (closing.failure) failures.push(`stopping a child sandbox failed: ${closing.failure.message}`);
        }
        if (steps.changing) {
          if (target !== 'off') {
            const laterRefusal = commandRefusal();
            if (laterRefusal) throw new Error(laterRefusal);
          }
          await active.changeMode(target);
          modeBeforeOff = target === 'off' ? previous : undefined;
        }
        if (target !== 'off' && token === lifecycle && stops === stopsAtIssue) setHalted(false, ctx);
      } catch (e) { failures.push((e as Error).message); }
      // A run that was decided while the command waited is stopped as well.
      if (halted) bridge.stopRuns();
      // One record per command and none for the screen. It is written only while this is still the session that issued
      // it: a switch during the awaits must not put the choice in the next session's log. The target is the mode in
      // force after the command when it was reached, so a command that never reached the session is not recorded as a
      // mode.
      if (token === lifecycle) {
        records.grant('network-mode', target ?? previous ?? (isNetworkMode(request.arg) ? request.arg : 'unknown'), {
          ...(request.command ? { command: request.command } : {}),
          ...(request.via === 'parent' ? { via: 'parent' } : {}),
          stopped, ...(failures.length ? { failed: true } : {}),
        });
        if (failures.length) ctx.ui.notify(`Hiraishi: ${failures.join('; ')}`, 'error');
        display(ctx);
      }
    });
  };
  const issueParentOff = (ctx: ExtensionContext) => { void issueModeCommand({ arg: 'off', command: 'off', via: 'parent' }, ctx); };
  // A state from the parent replaces the instructions this session holds, and an off in it is processed like a
  // /hiraishi off typed here. An on lifts only the prohibition: the session stays off until its own user types on.
  const handleParentState = (state: RouteState, ctx: ExtensionContext) => {
    received = state.instructions;
    if (receivedRoute) parentStateHeard().set(receivedRoute.token, state);
    if (state.off) {
      if (state.stops === parentOffStops) return;
      parentOffStops = state.stops;
      // The off is processed like a typed one; while the sandbox is still starting it waits behind the startup at the
      // head of the queue, and while a command is switching it waits its turn.
      issueParentOff(ctx);
      return;
    }
    if (!parentOff) return;
    parentOff = false;
    if (halted || session?.mode === 'off') {
      const restore = session ? restoreMode(session.mode, modeBeforeOff, session.ceilingMode) : undefined;
      ctx.ui.notify(restore
        ? 'Hiraishi: 親のセッションは on になりました。このセッションは off のままです。/hiraishi on で元のモードに戻せます。'
        : 'Hiraishi: 親のセッションは on になりました。このセッションは off のままです。戻るモードがないため、戻すにはこの作業者を起動し直してください。', 'info');
    }
  };
  // A closed connection changes nothing: the session keeps the state it had when the connection closed, and a
  // prohibition that was in force stays in force.
  const handleRouteDisconnect = () => {
    routeStatus = 'disconnected';
    records.grant('route-disconnect', 'parent');
  };

  // `/hiraishi` and its older name `/hiraishi-network` are one command: the same screen, the same mode names, and the
  // off/on pair. A mode name goes through changeMode, which owns the ceiling; `on` restores the mode the last off left.
  const networkCommand = async (args: string, ctx: ExtensionContext) => {
    const arg = args.trim();
    if (!arg) {
      try {
        const active = current(ctx);
        const held = instructions(ctx);
        const source = callerStarted() ? '親から受け取ったもの' : 'このプロセスで打ったもの';
        ctx.ui.notify(`${request.screen(active, restoreMode(active.mode, modeBeforeOff, active.ceilingMode))}\n利用者の指示: ${held.items.length} 件(${source}${held.omitted ? `、古い ${held.omitted} 件は省略` : ''})`, 'info');
      } catch (e) { ctx.ui.notify(`Hiraishi: ${(e as Error).message}`, 'error'); }
      return;
    }
    const revoking = /^revoke(?:\s+(\S*))?$/.exec(arg);
    if (revoking) {
      try { ctx.ui.notify(await request.revoke(revoking[1] ?? ''), 'info'); } catch (e) { ctx.ui.notify(`Hiraishi: ${(e as Error).message}`, 'error'); }
      return;
    }
    const command = arg === 'off' || arg === 'on' ? arg : undefined;
    if (!command && !isNetworkMode(arg)) { ctx.ui.notify('Choose off, on, allowlist, http-get, http-all, or revoke <name>.', 'error'); return; }
    // While the parent is off, this session cannot reopen itself: on and the mode names are refused with the reason,
    // and off still passes. The refusal is recorded: it is an attempt by whatever types into this session's tab.
    if (parentOff && arg !== 'off') {
      records.denial('network-mode', arg, 'parent-off');
      // While the route is connected the parent can still turn on; once it is cut, waiting would wait forever.
      ctx.ui.notify(routeStatus === 'connected'
        ? 'Hiraishi: 親のセッションが off の間は、/hiraishi on とモード名は断られます。親が on になるまで待ってください。'
        : 'Hiraishi: 親との経路につながっていないので、この作業者では戻せません。戻すには pi を再起動してください。', 'error');
      return;
    }
    await issueModeCommand({ arg, command, via: 'user' }, ctx);
  };
  pi.registerCommand('hiraishi', {
    description: 'Show this session network mode, its grants, the auditor quota and the dictionary of host operations; stop or restore all network access with /hiraishi off and /hiraishi on; remove a host operation from the dictionary with /hiraishi revoke <name>. Mode names are accepted too. Human command only.',
    handler: networkCommand,
  });
  pi.registerCommand('hiraishi-network', {
    description: 'Alias of /hiraishi: the same screen, the same mode names (off, allowlist, http-get, http-all) and off/on. Human command only.',
    handler: networkCommand,
  });
}
