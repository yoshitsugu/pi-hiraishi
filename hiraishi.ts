import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition, getAgentDir,
  type ExtensionAPI, type ExtensionContext, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { canonicalPath, ceilingOf, ceilingViolations, configuredNetwork, isNetworkMode, loadConfig, mergeGrants, NETWORK_DENIAL_GUIDANCE, networkRank, ObsoleteSettingError, parseGrants, restrictGrants, startedByCaller, within, type Config, type FileConfig, type NetworkMode } from './policy.ts';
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
  const instructions = (ctx: ExtensionContext): InstructionSet => callerStarted()
    ? received ?? { items: [], omitted: 0 }
    : newest(onBranch(ctx.sessionManager.getBranch(), recorded));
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
  pi.registerFlag('hiraishi-grants', {
    type: 'string',
    description: `JSON session permissions granted by the caller, e.g. '{"networkMode":"http-get","maxNetworkMode":"http-get","readOnly":["/docs"],"replace":{"readOnly":["/docs"]},"denyRead":["/project/.env"]}'. Directory grants are additive; replace drops baseline directories explicitly; denyRead only grows; maxNetworkMode lowers the session ceiling. cwd pins the expected workspace; noHostCommands drops host commands for delegated work, and hostCommands lists configured command names to keep (with noHostCommands, only those remain). Requests beyond maxNetworkMode ask the user in interactive sessions and refuse the session otherwise. The configuration's maxReadOnly and maxReadWrite raise the path ceiling without adding grants.`,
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
    const requested = clean(raw.length > 1000 ? `${raw.slice(0, 1000)}…` : raw);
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
  const subagent = installSubagent(pi, ctx => {
    const parent = current(ctx), epoch = parent.epoch;
    return () => parent === session && parent.status === 'ready' && parent.epoch === epoch;
  }, (ctx, permissions, signal, workspaceCwd) => children.open(current(ctx), ctx, permissions, signal, workspaceCwd),
  ctx => { const parent = current(ctx); return ceilingOf(parent.config, parent.cwd, parent.network); }, records);
  const bridge = installHostBridge(pi, {
    hiraishiPath: sourcePath,
    commands: () => hostCommands ?? [],
    baseline: () => hostBaseline ?? loadConfig(configPath),
    scope: ctx => {
      const parent = current(ctx);
      return {
        ceiling: ceilingOf(parent.config, parent.cwd, parent.network),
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
    instructions, run: bridge.runOperation, halted: () => halted, stops: () => stops,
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
  const stop = () => {
    lifecycle = {};
    modeBeforeOff = undefined;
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
  pi.on('session_before_switch', stop);
  pi.on('session_before_fork', stop);
  pi.on('session_before_tree', stop);
  pi.on('session_shutdown', stop);
  const start = async (ctx: ExtensionContext) => {
    installFooter(pi, ctx);
    refused = false;
    // A session never inherits the memory of an earlier one, even if it starts without a stop of its own.
    modeBeforeOff = undefined;
    halted = false;
    const token = lifecycle;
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
      const active = new SandboxSession(canonicalPath(ctx.cwd), configPath, config, getAgentDir(), delegated, config.maxNetworkMode);
      active.onDenial = denial => noteRefusal(records, request, active, denial);
      session = active;
      await active.start();
      records.session('start', active.mode, active.ceilingMode);
    } catch (e) {
      if (token !== lifecycle) return;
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
  };
  pi.on('input', (event, ctx) => { capture.input(event, ctx.mode, callerStarted(), ctx.sessionManager.getBranch().length); });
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
  };
  pi.on('message_start', (event, ctx) => { if (event.message.role === 'assistant') flushInstructions(ctx, false); });
  pi.on('agent_end', (_event, ctx) => flushInstructions(ctx, !ctx.hasPendingMessages()));
  pi.on('session_start', (_event, ctx) => start(ctx));
  pi.on('session_tree', (_event, ctx) => { capture.forget(); return start(ctx); });
  // `/hiraishi` and its older name `/hiraishi-network` are one command: the same screen, the same mode names, and the
  // off/on pair. A mode name goes through changeMode, which owns the ceiling; `on` restores the mode the last off left.
  const networkCommand = async (args: string, ctx: ExtensionContext) => {
    const arg = args.trim();
    const token = lifecycle;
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
    // Off stops the host operations first, before anything that can fail or wait, and keeps new ones from starting.
    if (arg === 'off') { halted = true; stops++; bridge.stopRuns(); }
    // A command may lift the stop only if no off was issued after it: an on that finishes after a later off must not.
    const stopsAtIssue = stops;
    let previous: NetworkMode | undefined;
    let target: NetworkMode | undefined;
    let stopped = 0;
    const failures: string[] = [];
    try {
      const active = current(ctx);
      previous = active.mode;
      // The one place the mode a command switches to is decided, so the screen's line and the switch cannot disagree.
      target = command === 'on' ? restoreMode(previous, modeBeforeOff, active.ceilingMode) : arg as NetworkMode;
      if (target === undefined) {
        // The mode stays off, but on is still the user's word that host operations may run again.
        if (token === lifecycle) halted = false;
        throw new Error(`this session's ceiling is ${active.ceilingMode}, so there is no mode to restore; host operations may run again`);
      }
      const steps = commandSteps(command, target, previous);
      if (steps.changing) ctx.ui.notify('Changing network mode stops running tools and downloads. Completed external effects cannot be undone.', 'warning');
      // A child that fails to close is reported, but it must not leave the session open: the switch goes ahead.
      if (steps.stopChildren) {
        const closing = await children.stop();
        stopped = closing.stopped;
        if (closing.failure) failures.push(`stopping a child sandbox failed: ${closing.failure.message}`);
      }
      if (steps.changing) {
        await active.changeMode(target);
        modeBeforeOff = target === 'off' ? previous : undefined;
      }
      if (target !== 'off' && token === lifecycle && stops === stopsAtIssue) halted = false;
    } catch (e) { failures.push((e as Error).message); }
    // A run that was decided while the command waited is stopped as well.
    if (halted) bridge.stopRuns();
    // One record per command and none for the screen. It is written only while this is still the session that issued it:
    // a switch during the awaits must not put the choice in the next session's log. The target is the mode in force
    // after the command when it was reached, so a command that never reached the session is not recorded as a mode.
    if (token === lifecycle) {
      records.grant('network-mode', target ?? previous ?? (isNetworkMode(arg) ? arg : 'unknown'), {
        ...(command ? { command } : {}), stopped, ...(failures.length ? { failed: true } : {}),
      });
      if (failures.length) ctx.ui.notify(`Hiraishi: ${failures.join('; ')}`, 'error');
      display(ctx);
    }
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
