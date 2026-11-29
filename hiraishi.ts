import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition, getAgentDir,
  type ExtensionAPI, type ExtensionContext, type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { authzInstance, canonicalPath, ceilingOf, ceilingViolations, isNetworkMode, loadConfig, mergeGrants, NETWORK_DENIAL_GUIDANCE, parseGrants, restrictGrants, type Config, type NetworkMode, type ParentSession } from './policy.ts';
import { SandboxSession } from './session.ts';
import { createOperations } from './tools.ts';
import { installSubagent } from './subagent.ts';
import { installHostBridge, HOST_TOOL } from './host-bridge.ts';
import { SubagentSandboxes } from './subagent-sandbox.ts';
import { installFooter } from './footer.ts';
import { auditReason, authzDirectories, CapabilityAuthz, createAuthz, recordDelegatedChild, refusalAuditPathFor, type AuthzEntry, type AuthorizationHandle } from './authz.ts';
import type { SandboxPathSets } from './policy.ts';
import { CapabilityAudit } from './capability-audit.ts';
import type { CapabilityDenialCode } from './capability.ts';

export default function hiraishi(pi: ExtensionAPI) {
  const configPath = resolve(process.env.HIRAISHI_CONFIG ?? join(getAgentDir(), 'hiraishi', 'config.json'));
  let session: SandboxSession | undefined;
  let error = 'Hiraishi session has not started';
  let lifecycle = {};
  let retirement = Promise.resolve();
  let hostCommands: Config['hostCommands'] = [];
  let hostBaseline: Config | undefined;
  let authz: CapabilityAuthz | undefined;
  // Written by the gate's own status callback and by late settle/close failures. It belongs to the session: start()
  // clears it, so a failure in one session cannot make the next one look unavailable.
  let authzError: string | undefined;
  let refusalAudit: CapabilityAudit | undefined;
  let statusContext: ExtensionContext | undefined;
  // Whether a gated parent's host bridge started this process, read from the parent field of --hiraishi-grants (never
  // from the environment, which daemons pass on to unrelated sessions). It is read in start(), like every other flag:
  // pi registers an extension's flags after the factory has run.
  let authzChild = false;
  const authzEnabled = () => !!hostBaseline?.authz?.enabled && !authzChild;
  // One decision about where the gate's state lives, used for every session this process opens: the top-level sandbox
  // and (through the parent's authzState) every subagent sandbox. A session that is not gated gets nothing, so a
  // disabled section keeps the sandbox it had before.
  const authzStateFor = (config: Config) => {
    if (!config.authz?.enabled || !config.authz.stateDir) return undefined;
    const layout = authzDirectories(config);
    return { stateDir: layout.stateDir, auditPath: layout.auditPath };
  };
  // A warning that arrives after the tool completed is still shown: a stale settle or a failed close is otherwise only
  // recorded in authzError, which nobody reads while the gate stays available.
  const warn = (message: string) => {
    authzError = message;
    try { statusContext?.ui.notify(`${message}. The audit log may be incomplete.`, 'warning'); }
    catch { /* a display failure cannot change the gate */ }
  };
  // Every guarded entry goes through this one function: a configured-but-unavailable gate refuses instead of falling
  // back to the ungated path. The gate that authorized is returned with the handle, so the settle goes to that gate even
  // when the session stops and a new one starts while the tool runs.
  const enter = async (entry: AuthzEntry, input: unknown, options: { cwd?: string; paths?: SandboxPathSets } = {}): Promise<{ gate: CapabilityAuthz; handle: AuthorizationHandle } | undefined> => {
    if (!authzEnabled()) return undefined;
    const gate = authz;
    if (!gate) {
      // The gate could not even be created: the entry is refused, and the refusal is recorded like any other.
      const reason = authzError ?? 'not initialized';
      throw new Error(`Hiraishi authz is unavailable: ${reason}${auditRefusal(entry, reason)}`);
    }
    return { gate, handle: await gate.enter(entry, input, options) };
  };
  // A failed settle after a successful side effect is reported as a warning instead of turning the success into a
  // failure that the model would retry.
  const guard = async <T,>(entry: AuthzEntry, input: unknown, run: () => Promise<T>,
    options: { cwd?: string; paths?: SandboxPathSets; onWarning?: (message: string) => void } = {}): Promise<T> => {
    const entered = await enter(entry, input, options);
    let ok = false;
    try { const value = await run(); ok = true; return value; }
    finally {
      // settle + close of the task this call opened + reporting is one operation in the gate, so this path cannot
      // disagree with the host or subagent gate about what a late failure means.
      if (entered) {
        const finished = await entered.gate.finish(entered.handle, ok);
        if (finished.warning) { authzError = finished.warning; options.onWarning?.(`${finished.warning}. The audit log may be incomplete.`); }
      }
    }
  };
  const refusalAuditPath = () => hostBaseline ? refusalAuditPathFor(hostBaseline) : undefined;
  // A refusal is refused either way, so nothing runs when its line cannot be written. What must not happen is the silence:
  // the failure is returned and appended to the reason the caller and the model see. A session that the parent started is
  // not gated, and its refusals are the parent's delegation decision. A gate that exists writes the line through its own
  // handle; only a gate that could not even be created leaves the refusal to a handle of its own.
  const auditRefusal = (toolName: string, reason: string, code?: CapabilityDenialCode): string => {
    if (!authzEnabled()) return '';
    const failed = (message: string) => ` (the refusal could not be recorded: ${message})`;
    if (authz) {
      const failure = authz.recordRefusal(toolName, reason, code);
      return failure === undefined ? '' : failed(failure);
    }
    const path = refusalAuditPath();
    if (!path) return '';
    try {
      if (!refusalAudit || refusalAudit.path !== path) { try { refusalAudit?.close(); } catch { /* already closed */ } refusalAudit = new CapabilityAudit(path); }
      refusalAudit.append({ type: 'gate-refused', reason: `${auditReason(undefined, code ?? 'ledger-unavailable')}; tool:${toolName}; ${reason}`.slice(0, 512) });
      return '';
    } catch (error) { return failed((error as Error).message); }
  };
  const children = new SubagentSandboxes();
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
    const gate = authzChild ? ',authz:delegated' : authzEnabled() ? (authz?.isAvailable ? ',authz:on' : ',authz:unavailable') : '';
    ctx.ui.setStatus('hiraishi', session?.status === 'ready' ? `🛡️[sandbox:on,network:${session.mode}${session.ceilingMode !== session.mode ? `/max:${session.ceilingMode}` : ''}${gate}]` : `🛡️[sandbox:${session?.status ?? 'unavailable'},network:unavailable${gate}]`);
  };
  pi.registerFlag('hiraishi-grants', {
    type: 'string',
    description: `JSON session permissions granted by the caller, e.g. '{"networkMode":"http-get","maxNetworkMode":"http-get","readOnly":["/docs"],"replace":{"readOnly":["/docs"]},"denyRead":["/project/.env"]}'. Directory grants are additive; replace drops baseline directories explicitly; denyRead only grows; maxNetworkMode lowers the session ceiling. cwd pins the expected workspace; noHostCommands drops host commands for delegated work, and hostCommands lists configured command names to keep (with noHostCommands, only those remain). Requests beyond maxNetworkMode ask the user in interactive sessions and refuse the session otherwise. The configuration's maxReadOnly and maxReadWrite raise the path ceiling without adding grants.`,
  });
  const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
  let refused = false;
  const resolveGrants = async (ctx: ExtensionContext, baseline: Config): Promise<{ config: Config; parent?: ParentSession }> => {
    const raw = pi.getFlag('hiraishi-grants');
    if (typeof raw !== 'string' || !raw.trim()) return { config: baseline };
    let grants;
    try { grants = parseGrants(raw); }
    catch (error) { refused = !ctx.hasUI; throw error; }
    const parent = grants.parent;
    const resolved = (config: Config) => ({ config, ...(parent ? { parent } : {}) });
    const mergeResolvedGrants = (requested: ReturnType<typeof parseGrants>) => {
      try { return resolved(mergeGrants(baseline, requested)); }
      catch (error) { refused = !ctx.hasUI; throw error; }
    };
    if (grants.expectedCwd && grants.expectedCwd !== canonicalPath(ctx.cwd)) {
      refused = !ctx.hasUI;
      throw new Error(`Working directory changed since this child was launched: expected ${grants.expectedCwd}`);
    }
    const violations = ceilingViolations(grants, ceilingOf(baseline));
    if (!violations.length) return mergeResolvedGrants(grants);
    // A caller that cannot ask the user must not get a session at all.
    refused = true;
    if (!ctx.hasUI) throw new Error(`Requested Hiraishi permissions exceed the session ceiling and no interactive UI is available to approve them: ${violations.join('; ')}`);
    const requested = clean(raw.length > 1000 ? `${raw.slice(0, 1000)}…` : raw);
    const listed = violations.slice(0, 10).map(v => `- ${clean(v)}`).join('\n') + (violations.length > 10 ? `\n… ${violations.length - 10} more` : '');
    const choice = await ctx.ui.select(`Hiraishi permission request exceeds the session ceiling (maxNetworkMode: ${baseline.maxNetworkMode})\nRequested: ${requested}\nViolations:\n${listed}`,
      ['Allow requested permissions', 'Start with baseline permissions', 'Refuse to start']);
    if (choice === 'Allow requested permissions') return mergeResolvedGrants(grants);
    if (choice === 'Start with baseline permissions') return resolved(restrictGrants(baseline, grants));
    refused = true;
    throw new Error('Hiraishi permission request refused by the user');
  };
  const definitionFor = (name: string, active: SandboxSession, cwd: string, signal?: AbortSignal, onNetworkDenied?: () => void) => {
    const op = createOperations(active, signal, onNetworkDenied);
    switch (name) {
      case 'read': return createReadToolDefinition(cwd, { operations: op.read });
      case 'write': return createWriteToolDefinition(cwd, { operations: op.write });
      case 'edit': return createEditToolDefinition(cwd, { operations: op.edit });
      case 'bash': return createBashToolDefinition(cwd, { operations: op.bash, exposeSessionEnvironment: false });
      default: throw new Error(`Unsupported tool: ${name}`);
    }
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
      const result = await guard(definition.name as AuthzEntry, input, async () =>
        definitionFor(definition.name, active, active.cwd, signal, () => { networkDenied = true; }).execute(id, input as never, signal, onUpdate as never, toolContext),
      { cwd: active.cwd, paths: active.paths(), onWarning: message => ctx.ui.notify(message, 'warning') });
      active.assertEpoch(epoch);
      if (active !== current(ctx)) throw new Error('Session changed; discard this result');
      return networkDenied ? { ...result, details: { ...result.details, networkDenied: true } } : result;
    } });
  }
  const subagent = installSubagent(pi, ctx => {
    const parent = current(ctx), epoch = parent.epoch;
    return () => parent === session && parent.status === 'ready' && parent.epoch === epoch;
  }, (ctx, permissions, signal, workspaceCwd) => children.open(current(ctx), ctx, permissions, signal, workspaceCwd),
  ctx => ceilingOf(current(ctx).config, current(ctx).cwd),
  { session: ctx => current(ctx),
  gate: async (input, active) => {
    // The delegation decision (including maxReadOnly/maxReadWrite) is runSubagent's: the gate records what was asked and
    // who it was asked for. The session ceiling is the one the tool call is running in, not the child's.
    const entered = await enter('subagent', input, { cwd: active.cwd, paths: active.paths() });
    if (!entered) return undefined;
    const { gate, handle } = entered;
    return {
      // runSubagent calls this after validation and the permission dialog, immediately before the child sandbox opens,
      // so a refused or invalid request never leaves a delegation line.
      delegate: async (workspace: string) => { await gate.recordDelegation('subagent', `hiraishi_subagent workspace=${workspace}`, handle); },
      settle: async (ok: boolean) => { const finished = await gate.finish(handle, ok); if (finished.warning) warn(finished.warning); },
    };
  } });
  const bridge = installHostBridge(pi, {
    hiraishiPath: sourcePath,
    gate: async (request, ctx) => {
      const active = current(ctx);
      // The host entry is recorded against this session: the child cwd is the bridge's decision (one ceilingOf check
      // plus the approval dialog), not a second gate rule that would refuse before the dialog can appear.
      const entered = await enter('host', request, { cwd: active.cwd, paths: active.paths() });
      if (!entered) return undefined;
      const { gate, handle } = entered;
      // Only an operation that starts a child records a delegation; the line names the child and the workspace it was
      // given, and a failed append aborts the spawn. The bridge calls delegate() once the request is validated and
      // immediately before the child starts, so a refused or impossible request never leaves a delegation line.
      return {
        ...(request.child ? {
          delegate: async (child: string) => { await gate.recordDelegation('host', child, handle); },
          parentGate: { auditPath: gate.auditPath, stateDir: authzDirectories(hostBaseline!).stateDir, authorizationId: handle.authorizationId },
        } : {}),
        // A settle or close failure after the child started is reported, never thrown: the host command already ran.
        settle: async (ok: boolean) => { const finished = await gate.finish(handle, ok); if (finished.warning) warn(finished.warning); },
      };
    },
    commands: () => hostCommands ?? [],
    baseline: () => hostBaseline ?? loadConfig(configPath),
    scope: ctx => {
      const parent = current(ctx);
      return { ceiling: ceilingOf(parent.config, parent.cwd), writable: [parent.cwd, ...parent.config.readWrite], denyRead: parent.config.denyRead };
    },
  });
  pi.on('tool_call', (event, ctx) => {
    try {
      current(ctx);
      // A configured but unavailable gate must refuse here too, so a tool is never reached without authorization.
      if (authzEnabled() && (!authz || !authz.isAvailable)) {
        const reason = authz ? authz.reason || authzError || 'unavailable' : authzError ?? 'not initialized';
        return { block: true, reason: `Hiraishi authz is unavailable: ${reason}${auditRefusal(event.toolName, reason)}` };
      }
      if (owns(event.toolName) || event.toolName === 'hiraishi_subagent' && subagent.owns(pi.getAllTools().find(tool => tool.name === event.toolName)) ||
          event.toolName === HOST_TOOL && bridge.owns(pi.getAllTools().find(tool => tool.name === event.toolName))) return;
      return { block: true, reason: `Hiraishi refuses unadapted tool ${event.toolName}. Use read, write, edit, bash, hiraishi_subagent or hiraishi_host.${auditRefusal(event.toolName, 'unadapted tool', 'unsupported-capability')}` };
    } catch (e) {
      return { block: true, reason: `${String((e as Error).message)}${auditRefusal(event.toolName, String((e as Error).message), 'sandbox-failed')}` };
    }
  });
  pi.on('user_bash', (_event, ctx) => ({ operations: { exec: async (command, cwd, options) => {
    const active = current(ctx);
    return guard('user_bash', { command, path: cwd }, () => createOperations(active).bash.exec(command, cwd, options),
      { cwd, paths: active.paths(), onWarning: message => ctx.ui.notify(message, 'warning') });
  } } }));
  // A failed close of the gate is recorded and then dropped. It must not be chained into the retirement that every
  // later start awaits: one failed close would otherwise make the whole process unusable for the rest of its life.
  // The failure belongs to the session that ended, so it is written to the log and not to authzError, which by then
  // describes the next session.
  const retireGate = async (gate: CapabilityAuthz, auditPath: string | undefined): Promise<void> => {
    try { await gate.shutdown(); }
    catch (error) {
      // The refusal log is opened for this one line: the session's own handle is already closed by the time the
      // shutdown finishes.
      if (!auditPath) return;
      try {
        const audit = new CapabilityAudit(auditPath);
        try { audit.append({ type: 'gate-refused', reason: `${auditReason(undefined, 'journal-unavailable')}; shutdown: ${(error as Error).message}`.slice(0, 512) }); }
        finally { audit.close(); }
      } catch { /* best effort */ }
    }
  };
  const stop = () => {
    lifecycle = {};
    try { refusalAudit?.close(); } catch { /* already closed */ }
    refusalAudit = undefined;
    const gate = authz;
    // The audit path is captured before the baseline is cleared: the shutdown failure happens after this returns.
    const shutdownAuditPath = refusalAuditPath();
    authz = undefined;
    authzError = undefined;
    authzChild = false;
    if (gate) retirement = Promise.all([retirement, retireGate(gate, shutdownAuditPath)]).then(() => {});
    const active = session;
    session = undefined;
    error = 'Hiraishi session has ended';
    hostCommands = [];
    hostBaseline = undefined;
    bridge.reset();
    const ending = active?.stop();
    retirement = Promise.all([retirement, ending, children.stop()]).then(() => {});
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
    authzError = undefined;
    authzChild = false;
    statusContext = ctx;
    const token = lifecycle;
    try {
      await retirement;
      if (token !== lifecycle) return;
      if (session) throw new Error('A Hiraishi session is already active');
      // Every CLI flag is read here: pi registers the extension's flags after the factory returns, and the command line
      // values arrive with the session.
      const baseline = loadConfig(configPath);
      hostBaseline = baseline;
      const { config, parent } = await resolveGrants(ctx, baseline);
      const parentGate = parent?.gate;
      // The parent's gate covers this session, whatever this process's own configuration says, so the line is written
      // whenever the parent's grants say so. It is written once the session is known to start (its grants were
      // accepted), and it is the only record that this process runs without a gate of its own: a session that cannot
      // write it does not start at all.
      if (parentGate) recordDelegatedChild(parentGate, canonicalPath(ctx.cwd), authzInstance());
      authzChild = parentGate !== undefined;
      hostCommands = config.hostCommands ?? [];
      // The gate's state is an explicit session input even for this session: the sandbox must deny the ledger and the
      // audit log it belongs to, and the gate's own protectedPaths cannot help a process whose bash grant covers them. A
      // child covered by its parent's gate denies the parent's state, which is the state that records it.
      const active = new SandboxSession(canonicalPath(ctx.cwd), configPath, config, getAgentDir(), false, config.maxNetworkMode,
        parentGate ? { stateDir: parentGate.stateDir, auditPath: parentGate.auditPath } : authzStateFor(baseline));
      session = active;
      await active.start();
      if (authzEnabled()) {
        let created: CapabilityAuthz | undefined;
        try {
          created = createAuthz(config, active.cwd, {
            paths: active.paths(),
            // The status line is the only place a user sees an unavailable gate: it is refreshed from the gate itself
            // whenever availability changes, not only when the session starts.
            onStatus: () => { if (statusContext) display(statusContext); },
          });
          // The gate is kept even when its first start fails: beginTurn (and every entry) retries the recovery that
          // failed, so a lock removed after the failure makes the gate usable again without a new session.
          if (created) await created.start();
          authzError = undefined;
        } catch (error) {
          authzError = (error as Error).message;
        } finally {
          if (created) authz = created;
        }
      }
    } catch (e) {
      if (token !== lifecycle) return;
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
  pi.on('agent_start', async () => { if (authz) await authz.beginTurn().catch(error => { authzError = (error as Error).message; }); });
  pi.on('agent_end', async () => { if (authz) await authz.endTurn().catch(error => { authzError = (error as Error).message; }); });
  pi.on('agent_settled', async () => { if (authz) await authz.endTurn().catch(error => { authzError = (error as Error).message; }); });
  pi.on('session_start', (_event, ctx) => start(ctx));
  pi.on('session_tree', (_event, ctx) => start(ctx));
  pi.registerCommand('hiraishi-network', {
    description: 'Show or change this session network mode: off, http-get, http-all. Changing stops running tools. Human command only.',
    handler: async (args, ctx) => {
      const mode = args.trim();
      if (!mode) { ctx.ui.notify(`Hiraishi: ${session?.status ?? 'unavailable'} · ${session?.mode ?? 'off'}. Usage: /hiraishi-network off|http-get|http-all`, 'info'); return; }
      if (!isNetworkMode(mode)) { ctx.ui.notify('Choose off, http-get, or http-all.', 'error'); return; }
      const token = lifecycle;
      try {
        const active = current(ctx);
        if (mode === active.mode) { display(ctx); return; }
        ctx.ui.notify('Changing network mode stops running tools and downloads. Completed external effects cannot be undone.', 'warning');
        await children.stop();
        await active.changeMode(mode as NetworkMode);
      } catch (e) { if (token === lifecycle) ctx.ui.notify(`Hiraishi: ${(e as Error).message}`, 'error'); }
      if (token === lifecycle) display(ctx);
    },
  });
}
