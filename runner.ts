import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { getDefaultWritePaths, SandboxManager } from '@anthropic-ai/sandbox-runtime';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { canonicalPath, isRealPath, networkVerdict, overlaps, runtimePolicy, storeGrant, within, type NetworkGrant } from './policy.ts';
import type { DenialCount, DenyMessage, GrantMessage, NetworkDenial, NetworkUse, Request, Response, RunnerInit } from './protocol.ts';

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const FILE_WORKER = String.raw`
const fs = require('node:fs/promises');
let chunks=[], size=0;
process.stdin.on('data', chunk => { size += chunk.length; if(size>48*1024*1024) process.exit(1); chunks.push(chunk); });
process.stdin.on('end', async () => {
  try {
    const {op,path,content}=JSON.parse(Buffer.concat(chunks).toString());
    let data;
    if(op==='read'||op==='sample') {
      const handle=await fs.open(path,'r');
      try {
        const parts=[]; let total=0; const limit=op==='sample'?4100:32*1024*1024;
        for(;;) { const b=Buffer.alloc(Math.min(65536,limit+1-total)); const r=await handle.read(b,0,b.length,null); if(!r.bytesRead)break; total+=r.bytesRead; if(total>limit){if(op==='sample'){parts.push(b.subarray(0,r.bytesRead-1));break;}throw Error('File exceeds 32 MiB');} parts.push(b.subarray(0,r.bytesRead)); }
        data=Buffer.concat(parts).toString('base64');
      } finally {await handle.close();}
    } else if(op==='write') {const b=Buffer.from(content,'base64');if(b.length>32*1024*1024)throw Error('File exceeds 32 MiB');await fs.writeFile(path,b);}
    else if(op==='mkdir') await fs.mkdir(path,{recursive:true});
    else if(op==='access-read') await fs.access(path,4);
    else if(op==='access-edit') await fs.access(path,6);
    else throw Error('Unknown operation');
    process.stdout.write(JSON.stringify({data}));
  } catch(e) {process.stderr.write(String(e.message));process.exitCode=1;}
});`;
/** Whether anything is at this path, a link that leads nowhere included. What cannot be looked at counts as there. */
const isThere = (path: string): boolean => { try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return true; } };
/**
 * The directories in HOME that SRT makes writable where a read grant opens them (~/.npm/_logs, ~/.claude/debug), without
 * those the session may write. Asked for each command, because where a link there leads can change.
 */
const ownWrites = (writable: readonly string[]): string[] => getDefaultWritePaths().filter(path => within(path, resolve(homedir())) &&
  !writable.some(root => { try { return overlaps(path, root) || overlaps(canonicalPath(path), root); } catch { return false; } }));
const literal = (path: string) => ({ path, literal: true as const });
const active = new Map<number, () => void>();
let init: RunnerInit | undefined;
let policy: SandboxRuntimeConfig;
let closing = false;
let networkDenials = 0;
// The refusals of the command that is running, counted. They go back with that command's result, so the host never has to
// match an arriving refusal to a call by timing, and two commands running at once cannot take each other's refusals. A
// refusal with no single command to belong to is reported on its own and stays unattributed.
const running = new Map<number, Map<string, DenialCount>>();
const denied = (denial: NetworkDenial) => {
  ++networkDenials;
  if (running.size !== 1) {
    send({ type: 'denial', denial });
    return;
  }
  const refusals = [...running.values()][0]!;
  const key = `${denial.kind}\t${denial.target}\t${denial.code}`;
  const counted = refusals.get(key) ?? { ...denial, count: 0 };
  counted.count += 1;
  refusals.set(key, counted);
};
// The grants the session handed over, expired rows included: a row that is past its expiry admits nothing, and its
// presence is what lets a refusal say "expired" instead of "not listed". There is no timer, because a grant must stop
// admitting new connections and new requests, not cut a transfer that is under way.
const grants = new Map<string, NetworkGrant>();
// Usage is counted per destination, not per grant: at the connection stage the method is not known yet, so a host with a
// get and a send grant has one count for both, and the request stage is what tells them apart.
const usage = new Map<string, { connections: number; lastUsedAt: number }>();
const grantList = () => [...grants.values()];
// Which grants the command that is running used. Usage travels with that command's result, so it carries the command it
// belongs to; connections are counted, requests only move the last-used time.
const usedGrants = new Map<number, Set<string>>();
// Destinations the user refused in this session. They are refused like the deny list, in every mode and with any
// grant, and there is no expiry: the runner lives no longer than the session. The second set is the refusal to send,
// which closes only the methods other than GET and HEAD.
const userDenied = new Set<string>();
const userDeniedSend = new Set<string>();
const recordGrantUse = (host: string, stage: 'connect' | 'request') => {
  const now = Date.now();
  const row = usage.get(host) ?? { connections: 0, lastUsedAt: 0 };
  if (stage === 'connect') row.connections += 1;
  row.lastUsedAt = now;
  usage.set(host, row);
  // Every command that is running is told, because the host cannot attribute a use that happened while several commands
  // ran, and it merges the runner's running totals, so the same report twice counts once. A use with no command running
  // is not reported: no result is coming that could carry it.
  for (const id of running.keys()) {
    const used = usedGrants.get(id) ?? new Set<string>();
    used.add(host); usedGrants.set(id, used);
  }
};
const usesOf = (id: number): NetworkUse[] => [...(usedGrants.get(id) ?? [])].flatMap(host => {
  const row = usage.get(host);
  return row ? [{ host, connections: row.connections, lastUsedAt: row.lastUsedAt }] : [];
});
const work = new Set<Promise<void>>();
const send = (message: Response) => { if (process.connected) process.send!(message); };

async function execute(request: Exclude<Request, { op: 'cancel' | 'shutdown' }>) {
  const state = init!;
  const initialDenials = networkDenials;
  const refusals = new Map<string, DenialCount>();
  const command = request.op === 'bash' ? request.command : [process.execPath, '--input-type=commonjs', '-e', FILE_WORKER].map(quote).join(' ');
  const environment = `/usr/bin/env ${state.path === undefined ? '' : `PATH=${quote(state.path)} `}HOME=${quote(state.home)} TMPDIR=${quote(state.temp)} `;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let child: ChildProcess | undefined;
  let cancelled = false;
  let wrapped = false;
  const kill = () => {
    cancelled = true;
    controller.abort();
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; } }
  };
  active.set(request.id, kill);
  running.set(request.id, refusals);
  usedGrants.set(request.id, new Set());
  // The uses this command made, read after it ends: a grant used here is reported with the command it belongs to.
  let uses: NetworkUse[] = [];
  try {
    const reads = request.reads ?? [];
    const filesystem = { ...policy.filesystem, allowRead: [...(policy.filesystem.allowRead ?? []), ...reads.map(literal)],
      denyWrite: [...policy.filesystem.denyWrite, ...ownWrites(state.paths.binds.write).map(literal)] };
    const opened = [state.cwd, ...state.paths.binds.write, ...reads];
    const there = new Set(opened.filter(isThere));
    const plan = await SandboxManager.wrapWithSandboxArgv(environment + `/bin/bash --noprofile --norc -c ${quote(command)}`, '/bin/bash', { filesystem, credentials: policy.credentials }, controller.signal, state.cwd);
    wrapped = true;
    if (closing || cancelled) throw new Error('Tool execution cancelled');
    // SRT and bubblewrap follow a link that took the place of a directory, or of one above it. A path that was gone before
    // SRT looked opens nothing; one that went since may be about to become a link.
    const moved = opened.find(path => !isRealPath(path) && (there.has(path) || isThere(path)));
    if (moved !== undefined) throw new Error(`${moved} is no longer the path this session opened: it, or a directory above it, was removed, moved or replaced by a link. Nothing ran. Try again; if this stays, the path has to be put back`);
    child = spawn(plan.argv[0]!, plan.argv.slice(1), { cwd: state.cwd, env: plan.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid) send({ type: 'spawned', id: request.id, pid: child.pid });
    const output: Buffer[] = []; let bytes = 0;
    const timeout = request.op === 'bash' ? request.timeout ?? 120 : 30;
    timer = setTimeout(kill, timeout * 1000);
    const onData = (data: Buffer) => {
      if (request.op === 'bash') send({ type: 'data', id: request.id, data: data.toString('base64') });
      else { bytes += data.length; if (bytes > 48 * 1024 * 1024) kill(); else output.push(data); }
    };
    child.stdout!.on('data', onData); child.stderr!.on('data', onData);
    child.stdin!.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') kill(); });
    const code = await new Promise<number>((resolve, reject) => { child!.once('error', reject); child!.once('close', (code, signal) => resolve(code ?? (signal ? 137 : 1)));
      child!.stdin!.end(request.op === 'bash' ? undefined : JSON.stringify({ op: request.op, path: request.path, content: request.op === 'write' ? request.content : undefined })); });
    if (cancelled) throw new Error('Tool execution cancelled or timed out');
    const text = Buffer.concat(output).toString();
    if (request.op !== 'bash' && code !== 0) throw new Error(text.slice(0, 2000) || 'Sandbox file operation failed');
    const data = request.op === 'bash' ? undefined : (JSON.parse(text) as { data?: string }).data;
    uses = usesOf(request.id);
    send({ type: 'result', id: request.id, exitCode: code, ...(data ? { data } : {}), networkDenied: networkDenials !== initialDenials, ...(refusals.size ? { denials: [...refusals.values()] } : {}), ...(uses.length ? { uses } : {}) });
  } catch (error) { uses = usesOf(request.id); send({ type: 'result', id: request.id, error: String((error as Error).message), networkDenied: networkDenials !== initialDenials, ...(refusals.size ? { denials: [...refusals.values()] } : {}), ...(uses.length ? { uses } : {}) }); }
  finally {
    if (timer) clearTimeout(timer);
    // A completed shell can leave descendants behind; never let them retain a namespace or proxy connection.
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') send({ type: 'fatal', error: `Process cleanup failed: ${e}` }); } }
    send({ type: 'reaped', id: request.id });
    running.delete(request.id);
    usedGrants.delete(request.id);
    active.delete(request.id); if (wrapped) SandboxManager.cleanupAfterCommand();
  }
}
async function shutdown() {
  if (closing) return;
  closing = true;
  for (const kill of active.values()) kill();
  await Promise.all([...work]);
  await SandboxManager.reset();
  if (process.connected) process.disconnect();
}
process.on('disconnect', () => { void shutdown().then(() => process.exit(0), error => { process.stderr.write(String(error)); process.exit(1); }); });
process.on('message', (message: RunnerInit | Request | GrantMessage | DenyMessage) => {
  if (!init) {
    init = message as RunnerInit;
    void (async () => {
      if (process.platform !== 'linux') throw new Error('Hiraishi requires Linux');
      const dependencies = SandboxManager.checkDependencies();
      const missing = dependencies.errors.filter(e => !(init!.config.socatPath && e === 'socat not installed'));
      if (missing.length || dependencies.warnings.length) throw new Error([...missing, ...dependencies.warnings].join('; '));
      policy = runtimePolicy(init!, {
        grants: grantList, deniedHosts: () => [...userDenied], deniedSendHosts: () => [...userDeniedSend],
        onGrantUse: (host, stage) => recordGrantUse(host, stage),
        onRefusal: (code, target) => denied({ kind: 'network', target, code }),
      });
      await SandboxManager.initialize(policy, async ({ host, port }) => {
        const now = Date.now();
        const verdict = networkVerdict({ mode: init!.mode, stage: 'connect', host, port, allow: init!.config.networkAllow, deny: init!.config.networkDeny, deniedHosts: [...userDenied], deniedSend: [...userDeniedSend], inherited: init!.config.deniedHosts, grants: grantList(), now, delegated: init!.delegated });
        if (verdict.allow) { if (verdict.by === 'grant') recordGrantUse(verdict.host, 'connect'); return true; }
        denied({ kind: 'network-host', target: host.slice(0, 200), code: verdict.code });
        return { allow: false, reason: verdict.reason };
      }, false);
      // A root read deny also masks SRT's early socket mounts; re-expose only its own relay endpoints.
      const sockets = [SandboxManager.getLinuxHttpSocketPath(), SandboxManager.getLinuxSocksSocketPath()].filter((p): p is string => !!p);
      policy = { ...policy, credentials: { files: [...(policy.credentials?.files ?? []), { path: SandboxManager.getMitmCA()!.keyPath, mode: 'deny' }] }, filesystem: { ...policy.filesystem, allowRead: [...(policy.filesystem.allowRead ?? []), ...sockets.map(path => ({ path, literal: true as const }))] } };
      if (closing) return;
      send({ type: 'ready' });
    })().catch(error => { send({ type: 'fatal', error: String(error.message) }); void shutdown().finally(() => process.exit(1)); });
    return;
  }
  if ((message as DenyMessage).type === 'deny') {
    const denyMessage = message as DenyMessage;
    if (typeof denyMessage.host !== 'string' || !denyMessage.host.length) return;
    (denyMessage.scope === 'send' ? userDeniedSend : userDenied).add(denyMessage.host);
    return;
  }
  if ((message as GrantMessage).type === 'grant') {
    const grant = (message as GrantMessage).grant;
    // A past expiry is kept as well: the row admits nothing, and it is what makes a later refusal say "expired".
    // A grant sent again for the same destination and effect replaces that row; another effect keeps its own expiry.
    storeGrant(grants, grant);
    return;
  }
  const request = message as Request;
  if (request.op === 'shutdown') { void shutdown().then(() => process.exit(0), () => process.exit(1)); return; }
  if (request.op === 'cancel') { active.get(request.target)?.(); return; }
  if (closing) { send({ type: 'result', id: request.id, error: 'Runner is stopping' }); return; }
  const task = execute(request); work.add(task); void task.finally(() => work.delete(task));
});
