import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition, getAgentDir,
  type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { canonicalPath, ceilingOf, ceilingViolations, configuredNetwork, isNetworkMode, loadConfig, mergeGrants, NETWORK_DENIAL_GUIDANCE, ObsoleteSettingError, parseGrants, restrictGrants, isLoadedFrom, startedByCaller, within, type Config, type FileConfig, type NetworkMode, type ParentRoute } from './policy.ts';
import { SandboxSession } from './session.ts';
import { attachRefusalNotes, createOperations } from './tools.ts';
import { installSubagent } from './subagent.ts';
import { installHostBridge, HOST_TOOL } from './host-bridge.ts';
import { installRequest, REQUEST_TOOL } from './request.ts';
import { OperationStore } from './operations.ts';
import { effectiveMode, heldByParent, initialControl, isStopped, next, offSince, resumeMode, turn, type Choice, type Control, type ControlEvent } from './control.ts';
import { SubagentSandboxes } from './subagent-sandbox.ts';
import { installFooter } from './footer.ts';
import type { DenialCount, NetworkDenial, NetworkUse } from './protocol.ts';
import { Records } from './records.ts';
import { INSTRUCTION_ENTRY, InstructionCapture, newest, onBranch, recordedInProcess, type InstructionSet } from './instructions.ts';
import { connectRoute, redactRouteTokens, RouteServer, type RouteConnection, type RouteState } from './route.ts';
import { DialogService } from './dialogs.ts';
import { HeldRequests } from './held.ts';

// The session log is where the judgment record lives, so a log the sandbox could rewrite has to end the session.
class SessionLogError extends Error {}

// Marks the log of a session that ran with --hiraishi-grants. Neither the command pi gives a terminal to resume a session nor
// `pi --session` carries the flag, and without it the session would run with the configuration's permissions.
const GRANTS_ENTRY = 'hiraishi-started-with-grants';
const isGrantsMark = (entry: { type: string; customType?: string }) => entry.type === 'custom' && entry.customType === GRANTS_ENTRY;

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

export default function hiraishi(pi: ExtensionAPI) {
  const configPath = resolve(process.env.HIRAISHI_CONFIG ?? join(getAgentDir(), 'hiraishi', 'config.json'));
  let session: SandboxSession | undefined;
  let error = 'Hiraishi session has not started';
  let moving = 0;
  let lifecycle = {};
  let control: Control = initialControl;
  let acceptStartOff = false;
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
  // Only grants with a parent make this a worker. A manual --hiraishi-grants session without one keeps its local UI.
  let worker = false;
  // The last whole state heard from the parent for each route token, on globalThis like the instructions record: pi
  // re-creates the extension on /new and reloads its module on /reload, and a child that could not reconnect must keep
  // the off and the instructions it last received on that token.
  const PARENT_STATE_HEARD = Symbol.for('pi-hiraishi.parent-state.v1');
  const parentStateHeard = (): Map<string, RouteState> => {
    const holder = globalThis as { [PARENT_STATE_HEARD]?: Map<string, RouteState> };
    return holder[PARENT_STATE_HEARD] ??= new Map();
  };
  // A switch destroys the old screen before pi builds the next one. The count survives that rebuild and is shown after
  // the next start, including a failed one.
  const ROUTE_WORKERS_NOTICE = Symbol.for('pi-hiraishi.route-workers-notice.v1');
  const routeNoticeHolder = globalThis as { [ROUTE_WORKERS_NOTICE]?: number };
  // Pi keeps delivering commands to the ended instance until it switches to the next one.
  // This holder carries offs issued during that gap so the next instance starts stopped.
  const START_OFF = Symbol.for('pi-hiraishi.start-off.v1');
  const startOffHolder = globalThis as { [START_OFF]?: number };
  const instructions = (ctx: ExtensionContext): InstructionSet => callerStarted()
    ? received ?? { items: [], omitted: 0 }
    : newest(onBranch(ctx.sessionManager.getBranch(), recorded));
  // The route to the children this session started (parent side), and to the parent that started this session (child
  // side). A session is never both: a delegated child cannot start a child of its own.
  let routeServer: RouteServer | undefined;
  let routeClient: RouteConnection | undefined;
  let routeStatus: 'connected' | 'disconnected' | undefined;
  const parentOffRecovery = () => routeStatus === 'connected'
    ? '親のセッションが off の間は、/hiraishi on とモード名は断られます。親が on になるまで待ってください。'
    : '親との経路につながっていないので、この作業者では戻せません。戻すには、親からこの作業者を起動し直してください。';
  // The parent typed human input that it has not recorded yet. The text itself never travels on the route.
  let parentPending = false;
  const parentPendingWarning = 'Hiraishi: 親で打たれた文が届かないまま、経路が切れました。監査役だけの許可では実行しません。親がまだ動いていれば、この作業者で /new か /reload をするとつなぎ直せます。つながらなければ、親からこの作業者を起動し直してください。';
  let parentHasUI = false;
  // The last parent off count issued here. An instructions-only state with the same count is not another off.
  let parentOffStops = -1;
  // Set once the session has ended: no new route server is created for a child started from a finished session.
  let routeEnded = false;
  let instructionFailureShown = false;
  // Where pi keeps this session's log, read once per start. A session without a log (--no-session, or a host that does
  // not offer the session-log API at all) records nothing and has no log to protect.
  let sessionLog: string | undefined;
  let recordFailureShown = false;
  type ModeRecord = { target: string; detail: Record<string, unknown> };
  const pendingModeRecords = new Set<ModeRecord>();
  let startOffNotice = false;
  const addModeRecord = (target: string, detail: Record<string, unknown>): ModeRecord => {
    const entry = { target, detail };
    pendingModeRecords.add(entry);
    return entry;
  };
  const writeModeRecord = (entry: ModeRecord, unfinished = false): void => {
    if (!pendingModeRecords.has(entry)) return;
    records.grant('network-mode', entry.target, { ...entry.detail, ...(unfinished ? { unfinished: true } : {}) });
    pendingModeRecords.delete(entry);
  };
  const takeStartOff = (): void => {
    const count = startOffHolder[START_OFF] ?? 0;
    delete startOffHolder[START_OFF];
    if (count > 0) startOffNotice = true;
    const entries: ModeRecord[] = [];
    for (let index = 0; index < count; index++) {
      control = next(control, { type: 'off', by: 'user' });
      entries.push(addModeRecord('off', { command: 'off', stopped: 0 }));
    }
    if (entries.length > 0) void enqueueCommand(async () => {
      for (const entry of entries) writeModeRecord(entry);
    });
  };
  let sessionStarted = false;
  const recordSessionStart = (active: SandboxSession): void => {
    records.session('start', active.mode, active.ceilingMode);
    sessionStarted = true;
  };
  const recordSessionEnd = (active: SandboxSession | undefined): void => {
    if (!active || !sessionStarted) return;
    records.flush();
    records.session('end', active.mode, active.ceilingMode);
    sessionStarted = false;
  };
  const children = new SubagentSandboxes(undefined, (_child, denial) => records.denial(denial.kind, denial.target, denial.code));
  const dialogs = new DialogService({
    records, worker: () => worker, relay: () => routeClient, canRelay: () => routeStatus === 'connected' && parentHasUI,
  });
  // The screen of the running session: a request can be held and decided outside any call of this session.
  let screen: ExtensionContext | undefined;
  // A message that starts the agent must not arrive while pi summarizes the conversation: pi checks that for a prompt only.
  // `signal` is there exactly while the agent replies, when a message waits its turn.
  const canWake = () => !screen?.isIdle || screen.isIdle() || screen.signal !== undefined;
  // Kept for the process, because /reload makes this extension anew under a user who has seen the old numbers.
  const HELD_NUMBER = Symbol.for('pi-hiraishi.held-number.v1');
  const heldNumber = globalThis as { [HELD_NUMBER]?: number };
  const heldRequests = new HeldRequests({
    records, worker: () => worker, nextNumber: () => heldNumber[HELD_NUMBER] = (heldNumber[HELD_NUMBER] ?? 0) + 1, toParent: () => routeClient,
    toWorker: (peer, id, allow) => routeServer?.decide(peer, id, allow),
    decide: (asked, allow) => session && !moving && (!allow || canWake()) ? request.decideHeld(session, asked, allow) : { outcome: 'not-ready' },
    redact: text => redactRouteTokens(text, [...issuedTokens, receivedRoute?.token ?? '']),
    stopped: () => isStopped(control),
    // Both can run while a line from a worker is read: a screen that fails must not take that connection, or pi, with it.
    notify: text => { try { screen?.ui.notify(text, 'info'); } catch {} },
    changed: () => { try { if (screen) display(screen); } catch {} },
  });
  const sourcePath = fileURLToPath(import.meta.url);
  const schemas = new Map<string, object>();
  const owns = (name: string) => {
    const info = pi.getAllTools().find(tool => tool.name === name);
    return !!info && info.parameters === schemas.get(name) && isLoadedFrom(info.sourceInfo.path, sourcePath);
  };
  const currentSession = (ctx: ExtensionContext) => {
    if (!session || session.status !== 'ready') throw new Error(session ? `Hiraishi sandbox ${session.status}: ${session.failureReason}` : error);
    if (canonicalPath(ctx.cwd) !== session.cwd) throw new Error('Working directory changed; start a new session');
    return children.current(session);
  };
  const current = (ctx: ExtensionContext) => {
    if (moving) throw new Error('Hiraishi sandbox moving: retry after the move finishes');
    return currentSession(ctx);
  };
  const display = (ctx: ExtensionContext) => {
    ctx.ui.setStatus('hiraishi', session?.status === 'ready' ? `🛡️[sandbox:on,network:${session.mode}${session.ceilingMode !== session.mode ? `/max:${session.ceilingMode}` : ''}${heldRequests.count ? `,held:${heldRequests.count}` : ''}]` : `🛡️[sandbox:${session?.status ?? 'unavailable'},network:unavailable]`);
  };
  // The state the children are sent whole on every change, assembled in one place. issueRoute uses sendState directly:
  // an exception aborts the child start before a token exists, while a failed delivery only warns.
  const sendState = (ctx: ExtensionContext): void => { routeServer?.setState({ off: isStopped(control), stops: control.stops, pending: capture.unrecorded, instructions: instructions(ctx), hasUI: ctx.hasUI === true }); };
  const notify = (ctx: ExtensionContext, message: string, level: 'warning' | 'error') => {
    ctx.ui.notify(message, level);
    if (!ctx.hasUI) console.error(message);
  };
  const routeWarning = (ctx: ExtensionContext, message: string) => notify(ctx, message, 'warning');
  const warnRouteState = (ctx: ExtensionContext) => {
    try { routeWarning(ctx, 'Hiraishi: 経路の状態を作れませんでした。今の変更(off を含む)は作業者に届いていません。'); } catch {}
  };
  const publish = (ctx: ExtensionContext) => {
    try { sendState(ctx); }
    catch { warnRouteState(ctx); }
  };
  const change = (event: ControlEvent, ctx: ExtensionContext) => {
    const before = control;
    control = next(control, event);
    if (isStopped(before) !== isStopped(control) || offSince(before, control)) publish(ctx);
  };
  const shownRestoreMode = (): NetworkMode | undefined => {
    const mode = resumeMode(control);
    return mode === 'off' ? undefined : mode;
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
    heldRequests.clear();
    routeClient = undefined;
    routeServer = undefined;
    routeStatus = undefined;
    parentPending = false;
    parentHasUI = false;
    parentOffStops = -1;
  };
  // The parent side of the route is created when the first child starts, and never in a session that starts none.
  // A route that cannot be created leaves the child without one; the user hears it once per session. A session that
  // has ended creates nothing: a child started from it is not started at all.
  let routeFailureShown = false;
  const issuedTokens = new Set<string>();
  const issueRoute = async (name: string, ctx: ExtensionToolContext, cwd: string, onConnected?: () => void): Promise<{ socket: string; token: string } | undefined> => {
    if (routeEnded) throw new Error('Hiraishi: this session has ended, so no child is started');
    const server = routeServer ??= new RouteServer({
      onConnect: child => records.grant('route-connect', child),
      onDisconnect: (child, peer) => { records.grant('route-disconnect', child); if (peer) { dialogs.removePeer(peer); heldRequests.removePeer(peer); } },
      onOffSent: child => records.grant('route-off-sent', child),
      onAsk: dialog => dialogs.receive(dialog),
      onCancel: (peer, id, reason) => dialogs.cancelRemote(peer, id, reason),
      onHold: (peer, id, asked) => heldRequests.receive(peer, id, asked),
      onRelease: (peer, id) => heldRequests.released(peer, id),
      onDecided: (peer, id, decision) => heldRequests.decided(peer, id, decision),
      onSendFailed: child => {
        records.grant('route-send-failed', child);
        try { routeWarning(ctx, `Hiraishi: 作業者 ${child} との接続が切れ、状態を送れませんでした。作業者がまだ動いているなら、その作業者が /new か /reload でつなぎ直すまで、off も後からの指示も届きません。止めるには、その作業者の画面で /hiraishi off を打つか、作業者を終了してください。`); } catch {}
      },
    }, () => receivedRoute?.token, issuedTokens);
    // Send before issuing: if assembling the state throws, no token exists that the caller could fail to revoke.
    try { sendState(ctx); } catch (error) { warnRouteState(ctx); throw error; }
    let address: { socket: string; token: string } | undefined;
    try { address = await server.issue(name, cwd, onConnected); } catch { address = undefined; }
    if (address === undefined) {
      // A server that closed while the issue waited means the session ended, not that no route could be made: the
      // child must not start from a finished session, and this is not the "could not create" notice.
      if (server.closed || routeEnded) throw new Error('Hiraishi: the session ended while the route was being created, so no child is started');
      records.grant('route-absent', name);
      if (!routeFailureShown) {
        routeFailureShown = true;
        routeWarning(ctx, 'Hiraishi: 子への経路を作れませんでした。子は経路なしで起動します。このセッションの off・後から打たれた指示は子に届かず、子のダイアログもこの画面に届きません。');
      }
      return undefined;
    }
    return address;
  };
  pi.registerFlag('hiraishi-grants', {
    type: 'string',
    description: `JSON session permissions granted by the caller, e.g. '{"networkMode":"http-get","maxNetworkMode":"http-get","readOnly":["/docs"],"replace":{"readOnly":["/docs"]},"denyRead":["/project/.env"]}'. Directory grants are additive; replace drops baseline directories explicitly; denyRead only grows; maxNetworkMode lowers the session ceiling. cwd pins the expected workspace; noHostCommands drops host commands for delegated work, and hostCommands lists configured command names to keep (with noHostCommands, only those remain). Requests beyond maxNetworkMode ask on a screen that can ask and refuse the session otherwise; a worker's startup choice is refused before the route connects. The configuration's maxReadOnly and maxReadWrite raise the path ceiling without adding grants. A session started by another Hiraishi session's host bridge also carries parent.route, the route back to that session, which its bridge alone writes: the parent's off, later instructions, worker dialogs and held requests travel on it. A parent.route a caller writes into {grants} is rebuilt by the bridge and never reaches the child.`,
  });
  const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
  let refused = false;
  // Pi's screen may take the notice of a refused start with it. Pi has left that screen when it reports the shutdown.
  let exitNotice: string | undefined;
  const resolveGrants = async (ctx: ExtensionContext, baseline: FileConfig): Promise<Config> => {
    worker = false;
    receivedRoute = undefined;
    const raw = pi.getFlag('hiraishi-grants');
    if (typeof raw !== 'string' || !raw.trim()) return baseline;
    let grants;
    try { grants = parseGrants(raw); }
    catch (error) { refused = !ctx.hasUI; throw error; }
    received = grants.instructions;
    worker = grants.parent !== undefined;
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
    // A caller that cannot ask the user must not get a session at all. A worker's route does not exist yet, so its
    // startup choice cannot be relayed and is refused even when its own terminal has a screen.
    refused = true;
    if (worker) throw new Error(`Requested Hiraishi permissions exceed the session ceiling and cannot be shown by the parent before the route connects: ${violations.join('; ')}`);
    if (!ctx.hasUI) throw new Error(`Requested Hiraishi permissions exceed the session ceiling and no interactive UI is available to approve them: ${violations.join('; ')}`);

    const requested = clean(raw.length > 1000 ? `${raw.slice(0, 1000)}…` : raw);
    const listed = violations.slice(0, 10).map(v => `- ${clean(v)}`).join('\n') + (violations.length > 10 ? `\n… ${violations.length - 10} more` : '');
    const asked = Date.now();
    let choice: string | undefined;
    try {
      choice = await ctx.ui.select(`Hiraishi permission request exceeds the session ceiling (maxNetworkMode: ${baseline.maxNetworkMode})\nRequested: ${requested}\nViolations:\n${listed}`,
        ['Allow requested permissions', 'Start with baseline permissions', 'Refuse to start'], { blockedKind: 'permission' });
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
    isStopped(control) ? { ...parent.network, mode: 'off' as const } : parent.network);
  const subagent = installSubagent(pi, ctx => {
    const parent = current(ctx), epoch = parent.epoch, before = control;
    return () => parent === session && parent.status === 'ready' && parent.epoch === epoch && !offSince(before, control);
  }, (ctx, permissions, signal, workspaceCwd) => children.open(current(ctx), ctx, permissions, signal, workspaceCwd),
  ctx => ceilingNow(current(ctx)), records, () => heldByParent(control), dialogs, () => worker);
  const bridge = installHostBridge(pi, {
    issuedTokens, hiraishiPath: sourcePath,
    dialogs,
    worker: () => worker,
    commands: () => hostCommands ?? [],
    baseline: () => hostBaseline ?? loadConfig(configPath),
    route: { issue: issueRoute, revoke: token => routeServer?.revoke(token), retain: token => routeServer?.retain(token) },
    control: () => control,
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
    session: ctx => current(ctx), caller: active => children.callerOf(active), records, dialogs, held: heldRequests, refuseInChildren: (scope, host) => children.refuse(scope, host), worker: () => worker,
    operations: new OperationStore(join(getAgentDir(), 'hiraishi', 'operations.json')),
    // A subagent's call runs with its caller's context, so it is judged by the caller's instructions.
    instructions, fromParent: callerStarted, run: bridge.runOperation, control: () => control,
    pendingInstructions: () => callerStarted() ? { pending: parentPending, texts: [] } : { pending: capture.unrecorded, texts: capture.unrecordedTexts },
    route: () => ({
      workers: routeServer?.children() ?? [],
      ...(callerStarted() ? { parent: { status: routeStatus ?? 'none', off: heldByParent(control) } } : {}),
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
  const applyOff = (ctx: ExtensionContext, via: 'user' | 'parent') => {
    control = next(control, { type: 'off', by: via });
    bridge.stopRuns();
    dialogs.withdrawStopped();
    if (via === 'parent') records.grant('route-off-received', 'parent');
    // Sending last keeps a publish failure from preventing any stop processing.
    publish(ctx);
  };
  const stop = (switching: boolean) => {
    lifecycle = {};
    moving = 0;
    routeEnded = true;
    if (startGate.startup === undefined) {
      const ended = Promise.resolve();
      startGate.startup = ended;
      startGate.resolve(ended);
    }
    acceptStartOff = switching;
    // Count before the cleanup clears the server. The notice waits for the deferred start hook.
    const workers = routeServer?.children().filter(worker => worker.status === 'connected').length ?? 0;
    if (switching && workers > 0) routeNoticeHolder[ROUTE_WORKERS_NOTICE] = workers;
    const dialogsClosed = dialogs.close();
    screen = undefined;
    closeRoute();
    const active = session;
    for (const entry of [...pendingModeRecords]) writeModeRecord(entry, true);
    recordSessionEnd(active);
    records.flush();
    session = undefined;
    error = 'Hiraishi session has ended';
    hostCommands = [];
    hostBaseline = undefined;
    bridge.reset();
    const ending = active?.stop();
    // A child that could not be closed fails this shutdown, the same way a failed teardown does.
    const closing = children.stop().then(result => { if (result.failure) throw result.failure; });
    retirement = Promise.all([retirement, ending, closing, dialogsClosed]).finally(() => { records.flush(); records.detach(); }).then(() => {});
    // Pi reports the failure of this hook. A second start of this same instance would fail with it.
    void retirement.catch(() => {});
    return retirement;
  };
  // Pi emits session_shutdown for every completed switch, fork and reload. Before-hooks can be cancelled or fail
  // before that shutdown, so they must not stop a session that is still running.
  pi.on('session_shutdown', event => {
    const reason = (event as { reason?: string } | undefined)?.reason;
    if (reason === undefined || reason === 'quit') {
      delete routeNoticeHolder[ROUTE_WORKERS_NOTICE];
      delete startOffHolder[START_OFF];
    }
    if (exitNotice !== undefined) console.error(exitNotice);
    exitNotice = undefined;
    return stop(reason !== undefined && reason !== 'quit');
  });
  const hasGrantsMark = (ctx: ExtensionContext) => sessionLog !== undefined && ctx.sessionManager.getEntries().some(isGrantsMark);
  // A flag that is not JSON is a typing mistake: it must not mark an ordinary session for good.
  const flagMarks = () => { if (!callerStarted()) return false; try { JSON.parse(pi.getFlag('hiraishi-grants') as string); return true; } catch { return false; } };
  const start = async (ctx: ExtensionContext) => {
    takeStartOff();
    acceptStartOff = false;
    installFooter(pi, ctx);
    refused = false;
    dialogs.attach(ctx);
    screen = ctx;
    // A route left over from an earlier session is closed here even if that session had no stop of its own. Stops and
    // choices start fresh because pi re-creates the extension for every session switch.
    closeRoute();
    routeEnded = false;
    routeFailureShown = false;
    const token = lifecycle;
    let failedStart = false;
    // The startup finishes at the head of the mode-command queue: a command issued while the sandbox starts — a parent
    // off, a typed /hiraishi off — runs after it, in the order it arrived, instead of failing with "sandbox changing".
    const startup = (async () => {
    try {
      await retirement;
      if (token !== lifecycle) return;
      if (session) throw new Error('A Hiraishi session is already active');
      // Every CLI flag is read here: pi registers the extension's flags after the factory returns, and the command line
      // values arrive with the session.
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
      // Before anything that can fail: a session whose start fails keeps its conversation, and can be resumed.
      if (!callerStarted() && hasGrantsMark(ctx)) throw new Error('This session ran with --hiraishi-grants and was opened without the flag, so its tools stay unavailable instead of running without what the flag set. Start pi with the flag again, start the work again from the parent session if it had one, or use /new or /resume for a session of your own');
      if (flagMarks() && sessionLog !== undefined && !hasGrantsMark(ctx)) pi.appendEntry(GRANTS_ENTRY, {});
      const baseline = loadConfig(configPath);
      hostBaseline = baseline;
      // A session a caller started (host command children) carries its grants on the command line. That is the one
      // signal that survives into the child process; in-process children are made with `delegated` already set.
      const delegated = callerStarted();
      const config = await resolveGrants(ctx, baseline);
      if (token !== lifecycle) return;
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
      change({ type: 'configured', settings: { mode: config.networkMode, ceiling: config.maxNetworkMode } }, ctx);
      const route = receivedRoute;
      if (route) {
        const opened = await connectRoute(route, {
          onState: state => { if (token === lifecycle && !failedStart) handleParentState(state, ctx); },
          onDecide: (id, allow) => { if (token === lifecycle && !failedStart) heldRequests.receiveAnswer(id, allow); },
          onDisconnect: () => { if (token === lifecycle && !failedStart) handleRouteDisconnect(ctx); },
        });
        if (token !== lifecycle) { opened?.connection.close(); return; }
        if (opened) {
          routeClient = opened.connection;
          routeStatus = 'connected';
          records.grant('route-connect', 'parent');
          parentHasUI = opened.first.hasUI;
          received = opened.first.instructions;
          parentPending = opened.first.pending;
          parentStateHeard().set(route.token, opened.first);
          parentOffStops = opened.first.off ? opened.first.stops : -1;
          if (opened.first.off) {
            // The same processing as a /hiraishi off typed here, except that the mode starts off instead of changing.
            applyOff(ctx, 'parent');
            records.grant('network-mode', 'off', { command: 'off', via: 'parent', stopped: 0 });
          }
        } else {
          // A route was passed but did not connect: the last whole state wins over the argv it started with.
          records.grant('route-absent', 'parent');
          const remembered = parentStateHeard().get(route.token);
          if (remembered) {
            received = remembered.instructions;
            parentPending = remembered.pending;
          }
          let notice = 'Hiraishi: 親との経路につなげませんでした。経路なしで起動します。親の off と後から打たれた指示は届きません。';
          if (remembered?.off) {
            parentOffStops = remembered.stops;
            applyOff(ctx, 'parent');
            records.grant('network-mode', 'off', { command: 'off', via: 'parent', stopped: 0 });
            notice = 'Hiraishi: 親との経路につなげませんでした。親が off だったため、このセッションも off で起動します。戻すには、親からこの作業者を起動し直してください。';
          }
          routeWarning(ctx, notice);
          if (remembered?.pending) routeWarning(ctx, parentPendingWarning);
        }
      }
      const active = new SandboxSession(canonicalPath(ctx.cwd), configPath, config, getAgentDir(), delegated, config.maxNetworkMode);
      active.onDenial = denial => noteRefusal(records, request, active, denial);
      session = active;
      await active.start(effectiveMode(control));
      if (token !== lifecycle) return;
      recordSessionStart(active);
    } catch (e) {
      if (token !== lifecycle) return;
      failedStart = true;
      // A session that failed to start holds no route: close it so the parent does not list the child as connected.
      const client = routeClient;
      routeClient = undefined;
      routeStatus = undefined;
      client?.close();
      // A removed setting and a log the sandbox could rewrite both end the session instead of leaving tools unarmed.
      if (e instanceof ObsoleteSettingError || e instanceof SessionLogError) refused = true;
      error = String((e as Error).message);
      notify(ctx, `Hiraishi unavailable: ${error}`, 'error');
      if (refused && (!ctx.hasUI || worker)) {
        if (ctx.hasUI) exitNotice = `Hiraishi unavailable: ${error}`;
        // Print and JSON modes ignore this: pi answers the prompt with the tools unavailable.
        ctx.shutdown();
        return;
      }
    }
    if (token === lifecycle) {
      display(ctx);
    }
    })();
    startGate.startup = startup;
    startGate.resolve(startup.then(() => {}, () => {}));
    await startup;
    let seen: Promise<void> | undefined;
    while (seen !== commandQueue) { seen = commandQueue; await seen; }
    setTimeout(() => {
      try {
        if (token !== lifecycle) return;
        if (startOffNotice && isStopped(control) && !failedStart) ctx.ui.notify('Hiraishi: off にしました。off のまま始まります。', 'info');
        showRouteNotice(ctx);
      } catch {}
    }, 0);
  };
  pi.on('input', (event, ctx) => {
    capture.input(event, ctx.mode, callerStarted(), ctx.sessionManager.getBranch().length);
    publish(ctx);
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
  pi.on('session_start', (_event, ctx) => {
    // Resolves the path pi reports while it still leads here, before an update can move it.
    for (const name of schemas.keys()) owns(name);
    return start(ctx);
  });
  // /fork and /clone copy one branch, which may lack the mark, into a session that would start with tools.
  pi.on('session_before_fork', (_event, ctx) => {
    if (flagMarks() || !hasGrantsMark(ctx)) return;
    ctx.ui.notify('Hiraishi: this session ran with --hiraishi-grants, so it cannot be copied without a valid flag. Start pi with the flag again, or use /new or /resume', 'error');
    return { cancel: true };
  });
  pi.on('session_tree', (_event, ctx) => {
    capture.forget();
    change({ type: 'moved' }, ctx);
    moving += 1;
    bridge.reset();
    const workers = routeServer?.children().filter(worker => worker.status === 'connected').length ?? 0;
    if (workers > 0) routeNoticeHolder[ROUTE_WORKERS_NOTICE] = workers;
    // Close only the parent-side route: instructions held only on the left branch must not be taken from workers.
    routeServer?.close();
    routeServer = undefined;
    heldRequests.removePeer();
    const token = lifecycle;
    return enqueueCommand(async () => {
      const active = session;
      if (token !== lifecycle) return;
      if (!active) {
        moving -= 1;
        // Shown after pi clears the screen, like the notices below.
        setTimeout(() => { try { if (token === lifecycle) notify(ctx, `Hiraishi unavailable: ${error}`, 'error'); } catch {} }, 0);
        return;
      }
      const replace = active.status === 'ready';
      let failure: string | undefined = replace ? undefined : `Hiraishi unavailable: ${active.failureReason}`;
      let childNotice: string | undefined;
      try {
        // Either side may fail or stall; neither may prevent the other from starting or finishing.
        const ending = replace ? active.stop() : Promise.resolve();
        const closing = children.stop();
        const [closed, ended] = await Promise.allSettled([closing, ending]);
        if (token !== lifecycle) return;
        if (replace) recordSessionEnd(active);
        const childFailure = closed.status === 'rejected' ? closed.reason as Error : closed.value.failure;
        if (childFailure) childNotice = `Hiraishi: stopping a child sandbox failed: ${childFailure.message}`;
        if (ended.status === 'rejected') throw ended.reason;
        if (replace) {
          routeFailureShown = false;
          const moved = new SandboxSession(active.cwd, configPath, active.config, getAgentDir(), active.delegated, active.ceilingMode);
          moved.onDenial = denial => noteRefusal(records, request, moved, denial);
          session = moved;
          await moved.start(effectiveMode(control));
          if (token !== lifecycle) return;
          recordSessionStart(moved);
        }
      } catch (error) { failure ??= `Hiraishi unavailable: ${(error as Error).message}`; }
      if (token !== lifecycle) return;
      moving -= 1;
      display(ctx);
      // Pi clears this screen after the hook returns, so the notice waits for the next turn.
      setTimeout(() => {
        try {
          if (token !== lifecycle) return;
          if (childNotice !== undefined) notify(ctx, childNotice, 'error');
          if (failure !== undefined) notify(ctx, failure, 'error');
          showRouteNotice(ctx);
          if (moving === 0 && isStopped(control) && session?.status === 'ready') routeWarning(ctx, heldByParent(control)
            ? `Hiraishi: off のまま移動しました。${parentOffRecovery()}`
            : 'Hiraishi: off のまま移動しました。戻すには /hiraishi on を打ってください。');
        } catch {}
      }, 0);
    });
  });

  // The queue head is the one startup gate: start resolves it with its startup, and stop releases it if no start began.
  const startGate = {} as { promise: Promise<void>; resolve: (startup: Promise<void>) => void; startup?: Promise<void> };
  startGate.promise = new Promise(resolve => { startGate.resolve = resolve; });
  let commandQueue = startGate.promise;
  const enqueueCommand = (work: () => Promise<void>): Promise<void> => {
    const mine = commandQueue.then(work);
    commandQueue = mine.then(() => {}, () => {});
    return mine;
  };
  const issueModeCommand = (arg: 'off' | Choice, via: 'user' | 'parent', ctx: ExtensionContext): Promise<void> => {
    if (arg === 'off' && acceptStartOff) {
      startOffHolder[START_OFF] = (startOffHolder[START_OFF] ?? 0) + 1;
      control = next(control, { type: 'off', by: 'user' });
      bridge.stopRuns();
      return Promise.resolve();
    }
    const beforeStart = startGate.startup === undefined;
    if (beforeStart) takeStartOff();
    const token = lifecycle;
    if (arg === 'off') applyOff(ctx, via);
    const stopsAtIssue = control.stops;
    if (arg !== 'off') change({ type: 'choose', choice: arg }, ctx);
    const record = addModeRecord(arg === 'on' ? resumeMode(control) : arg, {
      ...(arg === 'off' || arg === 'on' ? { command: arg } : {}),
      ...(via === 'parent' ? { via: 'parent' } : {}),
      stopped: 0,
    });
    const done = enqueueCommand(async () => {
      if (token !== lifecycle) return;
      let previous: NetworkMode | undefined;
      let target: NetworkMode | undefined;
      const failures: string[] = [];
      let childStopFailure: Error | undefined;
      const recordStop = (closed: PromiseSettledResult<{ stopped: number; failure?: Error }>) => {
        if (closed.status === 'fulfilled') {
          record.detail.stopped = closed.value.stopped;
          if (closed.value.failure) {
            if (arg === 'off') failures.push(`stopping a child sandbox failed: ${closed.value.failure.message}`);
            else childStopFailure = closed.value.failure;
          }
        } else if (arg === 'off') failures.push(`stopping a child sandbox failed: ${(closed.reason as Error).message}`);
        else childStopFailure = closed.reason as Error;
      };
      try {
        const earlyClosing = arg === 'off' ? Promise.resolve().then(() => children.stop()) : undefined;
        let active: ReturnType<typeof currentSession>;
        try { active = arg === 'off' && session?.status === 'ready' ? session : currentSession(ctx); }
        catch (error) {
          if (earlyClosing) {
            const [closed] = await Promise.allSettled([earlyClosing]);
            recordStop(closed);
          }
          throw error;
        }
        previous = active.mode;
        if (arg === 'off') {
          target = 'off';
          const changing = target !== previous;
          // A notice that throws must not keep the network open.
          if (changing) try { ctx.ui.notify('Changing network mode stops running tools and downloads. Completed external effects cannot be undone.', 'warning'); } catch {}
          // Either side may fail or stall; neither may prevent the other from starting or finishing.
          const closing = earlyClosing!;
          const switching = Promise.resolve().then(() => changing ? active.changeMode('off') : undefined);
          const [closed, changed] = await Promise.allSettled([closing, switching]);
          recordStop(closed);
          if (changed.status === 'rejected') throw changed.reason;
        } else {
          const refusalText = (refused: 'parent-off' | 'later-off' | 'ceiling'): string => {
            const shown = arg === 'on' ? resumeMode(control) : arg;
            const nothing = arg === 'on' && shown === 'off';
            if (refused === 'parent-off') return nothing
              ? 'the parent is off, so this command does not lift the stop'
              : `the parent is off, so this command does not switch the mode to ${shown}`;
            if (refused === 'later-off') return nothing
              ? `an off was issued after this on, so host operations stay stopped (this session's ceiling is ${active.ceilingMode}, so there is no mode to restore)`
              : `an off was issued after this command, so it does not switch the mode to ${shown}`;
            return `Network mode ${shown} exceeds this session's ceiling (${active.ceilingMode}); lower it with maxNetworkMode in the configuration`;
          };
          const decide = (): NetworkMode => {
            if (token !== lifecycle) throw new Error('the session changed while this command was waiting, so it does not switch the mode');
            const decision = turn(control, { choice: arg, stops: stopsAtIssue });
            if ('refused' in decision) throw new Error(refusalText(decision.refused));
            record.target = decision.mode;
            if (arg === 'on' && decision.mode === 'off') {
              change({ type: 'lifted', stops: stopsAtIssue }, ctx);
              throw new Error(`this session's ceiling is ${active.ceilingMode}, so there is no mode to restore; host operations may run again`);
            }
            return decision.mode;
          };
          target = decide();
          let changing = target !== previous;
          if (changing) {
            ctx.ui.notify('Changing network mode stops running tools and downloads. Completed external effects cannot be undone.', 'warning');
            // A child that cannot be closed does not block the mode switch; its failure is reported after the switch.
            const [closing] = await Promise.allSettled([children.stop()]);
            recordStop(closing);
            target = decide();
            changing = target !== previous;
          }
          if (changing) await active.changeMode(target);
          if (token === lifecycle) change({ type: 'lifted', stops: stopsAtIssue }, ctx);
        }
      } catch (error) {
        failures.push((error as Error).message);
      }
      if (isStopped(control)) bridge.stopRuns();
      if (failures.length) {
        if (childStopFailure) failures.unshift(`stopping a child sandbox failed: ${childStopFailure.message}`);
        record.detail.failed = true;
      } else if (childStopFailure) record.detail.childStopFailed = true;
      writeModeRecord(record);
      if (token === lifecycle) {
        if (failures.length) notify(ctx, `Hiraishi: ${failures.join('; ')}`, 'error');
        else if (childStopFailure) notify(ctx, `Hiraishi: 通信は ${target} ですが、子のサンドボックスを止められませんでした: ${childStopFailure.message}`, 'warning');
        display(ctx);
      }
    });
    if (beforeStart) {
      if (arg === 'off') {
        startOffNotice = false;
        ctx.ui.notify('Hiraishi: off にしました。off のまま始まります。', 'info');
      }
      return Promise.resolve();
    }
    return done;
  };
  const issueParentOff = (ctx: ExtensionContext) => { void issueModeCommand('off', 'parent', ctx); };
  // A state from the parent replaces the instructions this session holds, and an off in it is processed like a
  // /hiraishi off typed here. An on lifts only the prohibition: the session stays off until its own user types on.
  const handleParentState = (state: RouteState, ctx: ExtensionContext) => {
    parentHasUI = state.hasUI;
    received = state.instructions;
    parentPending = state.pending;
    if (receivedRoute) parentStateHeard().set(receivedRoute.token, state);
    if (state.off) {
      if (state.stops === parentOffStops) return;
      parentOffStops = state.stops;
      // The off is processed like a typed one; while the sandbox is still starting it waits behind the startup at the
      // head of the queue, and while a command is switching it waits its turn.
      issueParentOff(ctx);
      return;
    }
    if (!heldByParent(control)) return;
    change({ type: 'parent-on' }, ctx);
    const restore = session ? shownRestoreMode() : undefined;
    ctx.ui.notify(restore
      ? 'Hiraishi: 親のセッションは on になりました。このセッションは off のままです。/hiraishi on で元のモードに戻せます。'
      : 'Hiraishi: 親のセッションは on になりました。このセッションは off のままです。戻るモードがないため、戻すには、親からこの作業者を起動し直してください。', 'info');
  };
  // A closed connection changes nothing: the session keeps the state it had when the connection closed, and a
  // prohibition that was in force stays in force.
  const handleRouteDisconnect = (ctx: ExtensionContext) => {
    routeStatus = 'disconnected';
    // Only the parent's screen could decide them.
    heldRequests.clear();
    records.grant('route-disconnect', 'parent', parentPending ? { pending: true } : undefined);
    if (parentPending) routeWarning(ctx, parentPendingWarning);
  };

  // `/hiraishi` and its older name `/hiraishi-network` are one command: the same screen, the same mode names, and the
  // off/on pair. A mode name goes through changeMode, which owns the ceiling; `on` restores the last mode selected,
  // including a widening choice whose switch was interrupted by off.
  const networkCommand = async (args: string, ctx: ExtensionContext) => {
    const arg = args.trim();
    if (!arg) {
      try {
        const active = current(ctx);
        const held = instructions(ctx);
        const source = callerStarted() ? '親から受け取ったもの' : 'このプロセスで打ったもの';
        ctx.ui.notify(`${request.screen(active, active.mode === 'off' ? shownRestoreMode() : active.mode)}\n利用者の指示: ${held.items.length} 件(${source}${held.omitted ? `、古い ${held.omitted} 件は省略` : ''})`, 'info');
      } catch (e) { ctx.ui.notify(`Hiraishi: ${(e as Error).message}`, 'error'); }
      return;
    }
    const revoking = /^revoke(?:\s+(\S*))?$/.exec(arg);
    if (revoking) {
      try { ctx.ui.notify(await request.revoke(revoking[1] ?? ''), 'info'); } catch (e) { ctx.ui.notify(`Hiraishi: ${(e as Error).message}`, 'error'); }
      return;
    }
    const answering = /^(allow|deny)(?:\s+(.*))?$/.exec(arg);
    if (answering) {
      const refusal = heldRequests.answer(answering[2] ?? '', answering[1] === 'allow');
      if (refusal !== undefined) notify(ctx, `Hiraishi: ${refusal}`, 'error');
      return;
    }
    if (arg !== 'off' && arg !== 'on' && !isNetworkMode(arg)) { notify(ctx, 'Choose off, on, allowlist, http-get, http-all, allow <number>, deny <number>, or revoke <name>.', 'error'); return; }
    // While the parent is off, this session cannot reopen itself: on and the mode names are refused with the reason,
    // and off still passes. The refusal is recorded: it is an attempt by whatever types into this session's tab.
    if (heldByParent(control) && arg !== 'off') {
      records.denial('network-mode', arg, 'parent-off');
      // While the route is connected the parent can still turn on; once it is cut, waiting would wait forever.
      notify(ctx, `Hiraishi: ${parentOffRecovery()}`, 'error');
      return;
    }
    await issueModeCommand(arg as 'off' | Choice, 'user', ctx);
  };
  pi.registerCommand('hiraishi', {
    description: 'Show this session network mode, its grants, the auditor quota and the dictionary of host operations; stop or restore all network access with /hiraishi off and /hiraishi on; decide a request that ran out of time with /hiraishi allow <number> and /hiraishi deny <number>; remove a host operation from the dictionary with /hiraishi revoke <name>. Mode names are accepted too. Human command only.',
    handler: networkCommand,
  });
  pi.registerCommand('hiraishi-network', {
    description: 'Alias of /hiraishi: the same screen, the same mode names (off, allowlist, http-get, http-all) and off/on. Human command only.',
    handler: networkCommand,
  });
}
