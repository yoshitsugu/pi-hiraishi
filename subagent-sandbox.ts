import { AsyncLocalStorage } from 'node:async_hooks';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { inheritedRefusals, sandboxReach, validateConfig, validateWorkspace, type Config } from './policy.ts';
import type { NetworkDenial } from './protocol.ts';
import { SandboxSession } from './session.ts';

export type SubagentPermissions = Pick<Config, 'networkMode' | 'readOnly' | 'readWrite'> & {
  denyRead?: string[];
  workspace?: string;
  /** Mount the working directory read-only: a review child reads and runs commands, and writes only its temporary space. */
  readOnlyWorkspace?: boolean;
};
export type OpenSubagentSandbox = (ctx: ExtensionToolContext, permissions: SubagentPermissions, signal: AbortSignal, workspaceCwd?: string) => Promise<{
  executeTool: ExtensionToolContext['executeTool'];
  close(): Promise<void>;
}>;

export class SubagentSandboxes {
  private scope = new AsyncLocalStorage<SandboxSession>();
  private children = new Set<SandboxSession>();
  private callers = new WeakMap<SandboxSession, SandboxSession>();
  private create: (parent: SandboxSession, config: Config, cwd: string) => SandboxSession;
  private onDenial?: (child: SandboxSession, denial: NetworkDenial) => void;
  constructor(create = (parent: SandboxSession, config: Config, cwd: string) => new SandboxSession(cwd, parent.configPath, config, parent.agentDir, true, config.maxNetworkMode),
    onDenial?: (child: SandboxSession, denial: NetworkDenial) => void) {
    this.create = create;
    this.onDenial = onDenial;
  }

  current(parent: SandboxSession) {
    const child = this.scope.getStore();
    if (!child) return parent;
    if (child.status !== 'ready') throw new Error('Subagent sandbox is unavailable');
    return child;
  }

  /** The session that started this one in process, if it is a subagent's. */
  callerOf(session: SandboxSession): SandboxSession | undefined { return this.callers.get(session); }

  /** Hand a refusal the user makes now to the children that are running: they copied the earlier ones when they were opened. */
  refuse(scope: 'send' | 'host', host: string): void {
    for (const child of this.children) scope === 'send' ? child.denyNetworkSend(host) : child.denyNetwork(host);
  }

  async open(parent: SandboxSession, ctx: ExtensionToolContext, permissions: SubagentPermissions, signal: AbortSignal, workspaceCwd?: string) {
    const { workspace, denyRead, readOnlyWorkspace, ...grants } = permissions;
    if (denyRead !== undefined && !Array.isArray(denyRead)) throw new Error('Invalid denyRead: expected an array');
    const cwd = workspaceCwd ?? (workspace === undefined ? parent.cwd : validateWorkspace(workspace, parent.cwd));
    // The protected names are the session's, not the default: a child is protected exactly as its parent is.
    // The destination lists are the session's too: a child that starts in allowlist mode admits what its parent does.
    const config: Config = {
      ...validateConfig({ ...grants, maxNetworkMode: grants.networkMode, denyRead: [...parent.config.denyRead, ...(denyRead ?? [])], protectedNames: parent.config.protectedNames, socatPath: parent.config.socatPath }),
      networkAllow: [...parent.config.networkAllow], networkDeny: [...parent.config.networkDeny],
      // The parent's user refusals reach this child as inherited ones: no grant means no connection here either. This
      // child is built in process, so the transport limit that bounds {grants} does not apply: nothing is dropped.
      deniedHosts: inheritedRefusals(parent.config.deniedHosts ?? [], parent.deniedHosts()),
      deniedSendHosts: parent.deniedSendHosts(),
      parentWriteRoots: sandboxReach(parent.config, parent.cwd),
      ...(readOnlyWorkspace ? { readOnlyWorkspace: true as const } : {}),
    };
    const child = this.create(parent, config, cwd);
    child.onDenial = denial => this.onDenial?.(child, denial);
    this.callers.set(child, parent);
    // The caller's reads in force reach the child with the same expiry; extending them stays the caller's. A send stays
    // the caller's too: it is the user's decision for the caller's work. Nothing is carried while the caller is off (off
    // stops its grants), and no row for a destination the caller's user refused: such a row can outlive the refusal, and
    // in the child an inherited refusal yields to a grant. The second of slack keeps a row that runs out between the
    // listing and the copy from making grantNetwork throw.
    if (parent.mode !== 'off') {
      const refused = new Set(parent.deniedHosts());
      for (const grant of parent.activeGrants(Date.now() + 1000)) {
        if (grant.effect === 'get' && !refused.has(grant.host)) child.grantNetwork(grant.host, grant.expiresAt, 'get', 'user');
      }
    }
    this.children.add(child);
    const close = async () => {
      signal.removeEventListener('abort', cancel);
      await child.stop();
      this.children.delete(child);
    };
    const cancel = () => { void child.stop().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) throw new Error('Subagent cancelled');
      await child.start();
      if (signal.aborted) throw new Error('Subagent cancelled');
      return {
        executeTool: ((name, args, options) => this.scope.run(child, () => ctx.executeTool(name, args, options))) as ExtensionToolContext['executeTool'],
        close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  /**
   * Stop every sandbox this session started: how many were closed and, when one could not be, why. It reports instead of
   * throwing because the caller decides whether a failure may block what it does next.
   */
  async stop(): Promise<{ stopped: number; failure?: Error }> {
    const children = [...this.children];
    const results = await Promise.allSettled(children.map(async child => {
      await child.stop();
      this.children.delete(child);
    }));
    const failed = results.filter(result => result.status === 'rejected');
    const reason = failed[0]?.status === 'rejected' ? failed[0].reason : undefined;
    return {
      stopped: children.length - failed.length,
      ...(reason !== undefined ? { failure: reason instanceof Error ? reason : new Error(String(reason)) } : {}),
    };
  }
}
