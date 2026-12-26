import { fork, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { droppedPathNote, grantKey, hostPath, isRealPath, linkHomeGrants, networkRank, networkRefusalReport, normalizeHost, openReads, pathEntries, readDenialActions, readVerdict, reachedAt, sandboxPaths, sandboxReach, srtPackageRoot, within, type Config, type NetworkGrant, type NetworkMode, type ReadGrant, type ReadQuery, type ReadVerdict, type SessionNetwork } from './policy.ts';
import type { Admitter } from './decision.ts';
import type { DenialCount, DenyMessage, FileRequest, GrantMessage, NetworkDenial, NetworkUse, Request, Response, RunnerInit } from './protocol.ts';

// The directory this package runs from: the runner entry point and the runtime the sandbox must never write to.
const runtimeRoot = dirname(fileURLToPath(import.meta.url));
/** The result of one request as the host hands it to a tool: the runner's message, plus what no command could claim. */
export type ResultMessage = Extract<Response, {type: 'result'}> & { unattributed?: DenialCount[] };
interface Pending {
  resolve: (message: ResultMessage) => void;
  reject: (error: Error) => void;
  onData?: (data: Buffer) => void;
  /** The refusals this request caused, handed over before the request settles. */
  onDenials?: (denials: DenialCount[]) => void;
  /** The grants this request used, handed over before the request settles. */
  onUses?: (uses: NetworkUse[]) => void;
  /** Refusals that belonged to no single running command, counted by destination and reason while this one ran. */
  unattributed: Map<string, DenialCount>;
  cleanup: () => void;
}
// Everything a runner message can mean once the session is up. A refusal is reported to the session as it happens, so it
// reaches the judgment record even when the command that caused it later fails, times out or is cancelled, and two
// parallel commands cannot be given each other's refusals.
export type RunnerNotification = Exclude<Response, { type: 'ready' | 'fatal' }>;
export interface RunnerMessageState {
  pending: Map<number, Pending>;
  processes: Map<number, number>;
  onDenial?: (denial: NetworkDenial) => void;
  /** Whether this session is a child: its refusals end with the line that sends the work back to the caller. */
  delegated?: boolean;
}
export function routeRunnerMessage(message: RunnerNotification, state: RunnerMessageState): void {
  if (message.type === 'spawned') { state.processes.set(message.id, message.pid); return; }
  if (message.type === 'reaped') { state.processes.delete(message.id); return; }
  // A refusal that belongs to no request: nothing was running, or several commands were. Each command that was running
  // gets it, marked as belonging to none, so the tool result says why it could not be the command's own.
  if (message.type === 'denial') {
    const key = `${message.denial.kind}\t${message.denial.target}\t${message.denial.code}`;
    for (const pending of state.pending.values()) {
      const counted = pending.unattributed.get(key) ?? { ...message.denial, count: 0 };
      counted.count += 1;
      pending.unattributed.set(key, counted);
    }
    state.onDenial?.(message.denial);
    return;
  }
  const pending = state.pending.get(message.id);
  if (!pending) return;
  if (message.type === 'data') { pending.onData?.(Buffer.from(message.data, 'base64')); return; }
  state.pending.delete(message.id);
  pending.cleanup();
  // A refusal arrives with the result of the request that caused it, so it is handed to that request whatever the
  // command's outcome, and no stack or arrival order is involved.
  if (message.denials?.length) pending.onDenials?.(message.denials);
  if (message.uses?.length) pending.onUses?.(message.uses);
  // A failed call still carries what it was refused and what no single command could claim: the error text is all the
  // model sees in that case.
  const shared = [...pending.unattributed.values()];
  if (message.error) {
    const text = message.denials?.length || shared.length ? `${message.error}\n${networkRefusalReport(message.denials ?? [], shared, state.delegated)}` : message.error;
    return pending.reject(new Error(text));
  }
  pending.resolve(shared.length ? { ...message, unattributed: shared } : message);
}
/** Why the runner could not start the sandbox, with the PATH entries it did not get when a program is missing. */
export const startFailure = (error: string, dropped: readonly string[]): string =>
  dropped.length && /not found|not installed/.test(error) ? `${error}. ${droppedPathNote(dropped)}` : error;

export class SandboxSession {
  private runner?: ChildProcess;
  private pending = new Map<number, Pending>();
  // Granted destinations and their expiry, one row per destination and effect: a send grant must not shorten a get grant
  // for the same host. The runner holds the copy that admits; this one is what the auditor sees, what a new runner
  // receives again, and what the session screen will read. It never decides admission.
  // Each row keeps who decided it. That stays on the host: the runner admits a grant, it does not judge it, and only a
  // row the auditor decided can be extended.
  private grants = new Map<string, { grant: NetworkGrant; by: Admitter }>();
  // Destinations the user refused in this session. The runner refuses them like the deny list; this copy is what
  // reaches a child through {grants} and what the request tool checks before asking anyone.
  private denied = new Set<string>();
  // Destinations the user refused to send to, keeping reads open. The runner closes everything but GET and HEAD.
  private deniedSend = new Set<string>();
  // Directories opened for reading while the session runs. Every command is given what is in force when it starts, so no
  // runner holds a copy. A row stays after it ends until the agent has been told.
  private reads = new Map<string, ReadGrant>();
  private deniedReads = new Set<string>();
  private writable: readonly string[] = [];
  /** What the configuration's `readOnly` opens, as listed when the runner started. */
  private readOnly: readonly string[] = [];
  /** Host files the sandbox may never read, besides what the policy hides itself: the session log. */
  privateFiles: readonly string[] = [];
  /** Whether the user stopped the session: its read grants then open nothing, and count again after an on. */
  stopped: () => boolean = () => false;
  private processes = new Map<number, number>();
  private directory?: string;
  private generation = 0;
  private nextId = 0;
  private state: 'stopped' | 'changing' | 'ready' | 'failed' = 'stopped';
  private failure = 'Sandbox is not started';
  private transition?: Promise<void>;
  private stopping?: Promise<void>;
  private stopRequested = false;
  private cancelLaunch?: () => void;
  private cleanupFailure?: Error;
  private runnerInitialized = false;
  mode: NetworkMode = 'off';
  /** Where the sandbox reports the network refusals it made while a command was running. */
  onDenial?: (denial: NetworkDenial) => void;
  readonly cwd: string; readonly configPath: string; readonly config: Config; readonly agentDir: string; readonly delegated: boolean;
  readonly ceilingMode: NetworkMode;
  constructor(cwd: string, configPath: string, config: Config, agentDir = join(homedir(), '.pi/agent'), delegated = false, ceilingMode = config.maxNetworkMode) {
    this.cwd = cwd; this.configPath = configPath; this.config = config; this.agentDir = agentDir; this.delegated = delegated;
    this.ceilingMode = ceilingMode;
    // A refusal to send that came from the parent is this session's own from the start: it reaches the runner, the
    // request tool and the next child the same way.
    for (const host of config.deniedSendHosts ?? []) this.deniedSend.add(host);
  }
  get status() { return this.state; }
  get failureReason() { return this.failure; }
  get epoch() { return this.generation; }
  assertEpoch(epoch: number) { if (this.generation !== epoch) throw new Error('Sandbox session changed; retry the whole operation'); }
  private fail(error: Error) {
    this.failure = error.message;
    if (this.state !== 'changing') this.state = 'failed';
    for (const p of this.pending.values()) { p.cleanup(); p.reject(error); }
    this.pending.clear();
  }
  start(mode = this.config.networkMode): Promise<void> {
    if (this.state !== 'stopped' || this.stopping) return Promise.reject(new Error('A Hiraishi session is already active'));
    this.stopRequested = false;
    return this.transitionTo(mode, false);
  }
  /** The mode in force now and the ceiling, as one value for a check that needs both. */
  get network(): SessionNetwork { return { mode: this.mode, max: this.ceilingMode }; }
  changeMode(mode: NetworkMode): Promise<void> {
    if (networkRank(mode) > networkRank(this.ceilingMode)) return Promise.reject(new Error(`Network mode ${mode} exceeds this session's ceiling (${this.ceilingMode}); lower it with maxNetworkMode in the configuration`));
    if (this.state !== 'ready') return Promise.reject(this.notReadyError());
    ++this.generation;
    this.state = 'changing';
    this.fail(new Error('Sandbox permissions changed; retry the operation'));
    return this.transitionTo(mode, true);
  }
  private assertHealthy() { if (this.state === 'failed') throw new Error(this.failure); }
  private notReadyError(): Error {
    return new Error(this.state === 'changing' ? 'Sandbox permissions are changing; retry later' : this.failure);
  }
  private transitionTo(mode: NetworkMode, replace: boolean): Promise<void> {
    this.state = 'changing';
    const task = (async () => {
      try {
        if (replace) await this.disposeRunner();
        if (this.stopRequested) throw new Error('Sandbox session ended');
        this.assertHealthy();
        await this.launch(mode);
        if (this.stopRequested) throw new Error('Sandbox session ended');
        this.assertHealthy();
        this.mode = mode; this.state = 'ready';
      } catch (error) { return this.failedTransition(error); }
    })();
    this.transition = task;
    const clear = () => { if (this.transition === task) this.transition = undefined; };
    void task.then(clear, clear);
    return task;
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopRequested = true;
    this.state = 'changing';
    ++this.generation; this.fail(new Error('Sandbox session ended'));
    this.cancelLaunch?.();
    const prior = this.transition;
    const task = (async () => {
      // A failed transition performs its own cleanup; stopping still has to verify that nothing remains.
      if (prior) await prior.catch(() => {});
      try { await this.disposeRunner(); this.state = 'stopped'; }
      catch (error) { this.state = 'failed'; this.failure = String((error as Error).message); throw error; }
    })();
    this.stopping = task;
    const clear = () => { if (this.stopping === task) this.stopping = undefined; };
    void task.then(clear, clear);
    return task;
  }
  /**
   * Add a grant and hand it to the live runner. Adding a grant never replaces the runner: the message is ordered on the
   * same channel as the requests, so a request sent afterwards already sees it. A failed send is dropped; the grant
   * stays in this list and the next launch delivers it.
   */
  grantNetwork(host: string, expiresAt: number, effect: NetworkGrant['effect'], by: Admitter): void {
    if (normalizeHost(host) !== host || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('Invalid network grant');
    if (effect !== 'get' && effect !== 'send') throw new Error('Invalid network grant');
    if (by !== 'auditor' && by !== 'user') throw new Error('Invalid network grant');
    const grant: NetworkGrant = { host, expiresAt, effect };
    this.grants.set(grantKey(host, effect), { grant, by });
    if (this.state === 'ready' && this.runner?.connected) this.runner.send({ type: 'grant', grant } satisfies GrantMessage, () => {});
  }
  /** The grants still in force. The rows stay after their expiry: a refusal for one of them says so. */
  activeGrants(now = Date.now()): NetworkGrant[] {
    return [...this.grants.values()].map(row => row.grant).filter(grant => grant.expiresAt > now);
  }
  /**
   * One row whether or not it has run out, with who decided it: an extension is applied from the grant's own expiry and
   * only to a row the auditor decided.
   */
  grantFor(host: string, effect: NetworkGrant['effect']): (NetworkGrant & { by: Admitter }) | undefined {
    const row = this.grants.get(grantKey(host, effect));
    return row ? { ...row.grant, by: row.by } : undefined;
  }
  /**
   * Remember a destination the user refused and have the live runner refuse it in every mode, like the deny list. There
   * is no expiry: it goes with the session. A failed send is dropped; the next launch delivers the list.
   */
  denyNetwork(host: string): void {
    if (normalizeHost(host) !== host) throw new Error('Invalid denied destination');
    if (this.denied.has(host)) return;
    this.denied.add(host);
    if (this.state === 'ready' && this.runner?.connected) this.runner.send({ type: 'deny', host, scope: 'host' } satisfies DenyMessage, () => {});
  }
  /** Refuse only sending to a destination: reads stay admitted where the mode or the list admits them. */
  denyNetworkSend(host: string): void {
    if (normalizeHost(host) !== host) throw new Error('Invalid denied destination');
    if (this.deniedSend.has(host)) return;
    this.deniedSend.add(host);
    if (this.state === 'ready' && this.runner?.connected) this.runner.send({ type: 'deny', host, scope: 'send' } satisfies DenyMessage, () => {});
  }
  private readQuery(now: number): Omit<ReadQuery, 'path'> {
    return {
      config: this.config, cwd: this.cwd, configPath: this.configPath, agentDir: this.agentDir,
      privatePaths: [...(this.directory ? [this.directory] : []), ...this.privateFiles],
      writable: this.writable, opened: this.readOnly.filter(isRealPath), grants: [...this.reads.values()], denied: [...this.deniedReads], now,
    };
  }
  /** What the rules say of reading a directory now, with this session's grants and refusals. */
  readVerdict(path: string, now = Date.now()): ReadVerdict { return readVerdict({ ...this.readQuery(now), path }); }
  /** Open a directory for reading, from the next command on. The caller has asked the rules and, where they need it, the user. */
  grantRead(path: string, expiresAt: number): void {
    if (!isAbsolute(path) || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('Invalid read grant');
    this.reads.set(path, { path, expiresAt });
  }
  /** Remember a directory the user refused, for the rest of the session. */
  denyRead(path: string): void { this.deniedReads.add(path); }
  /** The read grants still in force. */
  activeReads(now = Date.now()): ReadGrant[] { return [...this.reads.values()].filter(grant => grant.expiresAt > now); }
  /**
   * What the next command may read besides the writable roots, and what to tell the agent about grants that ended.
   * `told` drops those once the agent has read it.
   */
  private startReads(): { reads: readonly string[]; ended: string; told: () => void } {
    const now = Date.now();
    const query = this.readQuery(now), configured = query.opened;
    if (this.stopped()) return { reads: configured, ended: this.activeReads(now).length ? '[Hiraishi: the user stopped everything with /hiraishi off, so the read grants open nothing until /hiraishi on.]' : '', told: () => {} };
    const { binds, closed } = openReads(query);
    const lines = [
      ...[...this.reads.values()].filter(grant => grant.expiresAt <= now).map(({ path }) => ({ path, why: 'the read grant for it has expired. Ask hiraishi_request for it again if it is still needed.' })),
      ...closed.map(({ path, code }) => ({ path, why: `the read grant for it was dropped: ${readDenialActions[code]}` })),
    ];
    const rows = lines.map(({ path }) => this.reads.get(path));
    return {
      reads: [...configured, ...binds], ended: lines.map(({ path, why }) => `[Hiraishi: ${JSON.stringify(path)}: ${why}]`).join('\n'),
      told: () => { for (const row of rows) if (row && this.reads.get(row.path) === row) this.reads.delete(row.path); },
    };
  }
  /** The destinations the user refused in this session. */
  deniedHosts(): string[] { return [...this.denied]; }
  /** The destinations the user refused to send to in this session. */
  deniedSendHosts(): string[] { return [...this.deniedSend]; }
  private sendNetworkState(child: ChildProcess) {
    // Every row, expired ones too: the new runner needs them to tell an expired grant from a destination never granted.
    for (const { grant } of this.grants.values()) child.send({ type: 'grant', grant } satisfies GrantMessage, () => {});
    for (const host of this.denied) child.send({ type: 'deny', host, scope: 'host' } satisfies DenyMessage, () => {});
    for (const host of this.deniedSend) child.send({ type: 'deny', host, scope: 'send' } satisfies DenyMessage, () => {});
  }
  private async failedTransition(error: unknown): Promise<never> {
    // Cleanup can run the event loop, and a runner that is still shutting down may report its own failure in the
    // meantime: the error that started the transition is the one the caller must see.
    let failure = String((error as Error).message);
    this.state = 'failed'; this.failure = failure;
    try { await this.disposeRunner(); }
    catch (cleanup) { failure += `; cleanup failed: ${(cleanup as Error).message}`; }
    this.failure = failure;
    throw new Error(failure);
  }
  private fatal(error: Error) {
    this.state = 'failed'; this.fail(error);
    if (!this.transition && !this.stopping) {
      void this.stop().then(() => { this.state = 'failed'; this.failure = error.message; }, cleanup => {
        this.state = 'failed'; this.failure = `${error.message}; cleanup failed: ${cleanup.message}`;
      });
    }
  }
  private async launch(mode: NetworkMode) {
    const resolved = realpathSync(this.cwd);
    if (resolved !== this.cwd) throw new Error(`Working directory does not resolve to itself: ${this.cwd} (resolves to ${resolved})`);
    this.directory = realpathSync(mkdtempSync(join(tmpdir(), 'hiraishi-')));
    const temp = join(this.directory, 'work'); const home = join(this.directory, 'home'); const runtime = join(this.directory, 'runtime');
    for (const p of [temp, home, runtime]) mkdirSync(p, { mode: 0o700 });
    const lookup = [dirname(process.execPath), '/usr/bin', '/bin', ...pathEntries()];
    // SRT finds bwrap, socat and ripgrep through this PATH and runs them outside the sandbox.
    const reach = sandboxReach(this.config, this.cwd);
    const host = hostPath(lookup, reach);
    const socat = this.config.socatPath && reachedAt(this.config.socatPath, reach);
    if (socat) throw new Error(`socatPath ${this.config.socatPath} goes through ${socat}, which an agent can write (the working directory, readWrite, maxReadWrite, or the same of the session that started this one), so an agent may have replaced it. Use a socat outside those directories`);
    // A program found in the sandbox gains nothing there, so its commands lose only what they can write themselves.
    const inside = [...new Set(lookup.filter(isAbsolute))].filter(entry => {
      try { const path = realpathSync(entry); return ![this.cwd, ...this.config.readWrite].some(root => within(path, root)); } catch { return false; }
    });
    const env: NodeJS.ProcessEnv = {
      PATH: host.kept.join(':'),
      HOME: homedir(), TMPDIR: runtime, CLAUDE_CODE_TMPDIR: temp, LANG: 'C.UTF-8', TERM: 'xterm-256color',
      // SRT starts bwrap through a bash whose stdin is a socket. At shell level 1 bash takes that for a remote shell and
      // reads the user's startup files, which would decide the PATH above and what the sandbox's commands see.
      SHLVL: '1',
    };
    const init: Omit<RunnerInit, 'paths'> = {
      cwd: this.cwd, configPath: this.configPath, config: this.config, mode, runtimeRoot, srtRoot: srtPackageRoot,
      temp, home, agentDir: this.agentDir, delegated: this.delegated,
      path: inside.join(':'),
    };
    // The session boundary, HOME and writable-ancestor checks in sandboxPaths run before SRT is forked. The result is
    // handed to the runner unchanged, so the runner's SRT policy is built from these binds.
    const paths = sandboxPaths({
      cwd: init.cwd, config: init.config, temp: init.temp, home: init.home, agentDir: init.agentDir,
      srtRoot: init.srtRoot, runtimeRoot: init.runtimeRoot, configPath: init.configPath,
    });
    this.writable = paths.binds.write;
    this.readOnly = paths.readOnly;
    linkHomeGrants([...this.config.readOnly, ...this.config.readWrite], home);
    const child = fork(join(runtimeRoot, 'runner.ts'), [], { cwd: this.cwd, env, execArgv: [], detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    this.runner = child;
    let diagnostic = '';
    child.stderr!.on('data', data => { diagnostic = (diagnostic + data.toString()).slice(-2000); });
    child.stdout!.resume();
    const generation = this.generation;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('SRT initialization timed out')), 20000);
      const cancel = () => finish(new Error('Sandbox session ended'));
      this.cancelLaunch = cancel;
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (this.cancelLaunch === cancel) this.cancelLaunch = undefined;
        error ? reject(error) : resolve();
      };
      child.once('error', error => { this.fail(error); finish(error); });
      child.once('exit', (code, signal) => {
        let error = new Error(`Sandbox runner exited (${signal ?? code}): ${diagnostic}`);
        try { this.killToolProcesses(); }
        catch (cleanup) { error = new Error(`${error.message}; cleanup failed: ${(cleanup as Error).message}`); this.cleanupFailure = error; }
        if (this.runner === child && this.state === 'ready') this.fatal(error);
        finish(error);
      });
      child.on('message', raw => {
        if (this.runner !== child) return;
        const message = raw as Response;
        if (message.type === 'spawned') { this.processes.set(message.id, message.pid); return; }
        if (message.type === 'reaped') { this.processes.delete(message.id); return; }
        if (message.type === 'fatal') {
          const error = new Error(startFailure(message.error, host.dropped)); this.fatal(error); finish(error); return;
        }
        // Before the session is published as ready: a request can only be sent after this, so the runner's table and
        // this grant list agree at every point a request exists.
        if (message.type === 'ready') { this.sendNetworkState(child); finish(); return; }
        // A refusal is reported whenever it happens; results of a replaced runner are not.
        if (message.type !== 'denial' && generation !== this.generation) return;
        // A refusal is reported whenever it happens, so it reaches the record even for a runner that has just been
        // replaced; the results of a replaced runner never get here, and a mode change empties the pending requests, so a
        // refusal has no live request to be attached to either.
        routeRunnerMessage(message, { pending: this.pending, processes: this.processes, delegated: this.delegated, ...(this.onDenial ? { onDenial: this.onDenial } : {}) });
      });
      child.send({ ...init, paths });
      this.runnerInitialized = true;
    });
  }
  private killGroup(pid: number) {
    try { process.kill(-pid, 'SIGKILL'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
  }
  private killToolProcesses() {
    const failures: string[] = [];
    for (const [id, pid] of this.processes) {
      try { process.kill(-pid, 'SIGKILL'); this.processes.delete(id); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') this.processes.delete(id); else failures.push(String(e)); }
    }
    if (failures.length) throw new Error(failures.join('; '));
  }
  private async disposeRunner() {
    const child = this.runner;
    this.cleanupFailure = undefined;
    try { this.killToolProcesses(); } catch (error) { this.cleanupFailure = error as Error; }
    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        // A runner that never received its init message is not waiting for a shutdown request; stop its group instead
        // of letting the graceful path time out.
        if (child.connected && this.runnerInitialized) child.send({ id: ++this.nextId, op: 'shutdown' }, () => {});
        else if (child.pid) this.killGroup(child.pid);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([exited, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Sandbox shutdown timed out')), 5000); })]);
        } finally {
          if (timer) clearTimeout(timer);
          if (child.pid) this.killGroup(child.pid);
        }
      }
      // SRT's host-side relay children belong to the runner's process group.
      if (child.pid) this.killGroup(child.pid);
      if (this.cleanupFailure) throw this.cleanupFailure;
      this.runner = undefined;
      this.runnerInitialized = false;
    }
    if (this.cleanupFailure) throw this.cleanupFailure;
    if (this.directory) { rmSync(this.directory, { recursive: true, force: true }); this.directory = undefined; }
  }
  request(request: Omit<Extract<Request, {op: 'bash'}>, 'id'> | FileRequest, options: { signal?: AbortSignal; onData?: (data: Buffer) => void; onDenials?: (denials: DenialCount[]) => void; onUses?: (uses: NetworkUse[]) => void } = {}) {
    if (this.state !== 'ready') return Promise.reject(this.notReadyError());
    if (options.signal?.aborted) return Promise.reject(new Error('Tool execution cancelled'));
    if (request.op === 'bash' && request.timeout !== undefined && (!Number.isFinite(request.timeout) || request.timeout <= 0 || request.timeout > 3600)) return Promise.reject(new Error('Invalid timeout'));
    const id = ++this.nextId; const child = this.runner!;
    const { reads, ended, told } = this.startReads();
    // A command prints the note before its own output; a file tool can only show it in the error of a call that fails.
    if (ended && request.op === 'bash' && options.onData) { options.onData(Buffer.from(`${ended}\n`)); told(); }
    return new Promise<ResultMessage>((resolve, reject) => {
      const cancel = () => { if (child.connected) child.send({ id: ++this.nextId, op: 'cancel', target: id }, () => {}); };
      const cleanup = () => options.signal?.removeEventListener('abort', cancel);
      options.signal?.addEventListener('abort', cancel, { once: true });
      const fail = (error: Error) => {
        if (!ended || request.op === 'bash') { reject(error); return; }
        told();
        reject(new Error(`${error.message}\n${ended}`));
      };
      this.pending.set(id, { resolve, reject: fail, onData: options.onData, onDenials: options.onDenials, onUses: options.onUses, unattributed: new Map(), cleanup });
      child.send({ ...request, ...(reads.length ? { reads } : {}), id }, error => { if (error) { this.pending.delete(id); cleanup(); reject(error); } });
    });
  }
}
