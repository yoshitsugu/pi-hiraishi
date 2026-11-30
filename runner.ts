import { spawn, type ChildProcess } from 'node:child_process';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { countRefusals, networkVerdict, runtimePolicy, networkDenialGuidance } from './policy.ts';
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
const active = new Map<number, () => void>();
let init: RunnerInit | undefined;
let policy: SandboxRuntimeConfig;
let closing = false;
let networkDenials = 0;
// Only the destination host is kept: a scheme, a path or a query string can carry what the sandbox was trying to send,
// and the host check reports a name without any of them, so both guards record the same shape.
const requestHost = (url: string) => { try { return new URL(url).host.slice(0, 200); } catch { return ''; } };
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
  const key = `${denial.kind}\t${denial.target}`;
  const counted = refusals.get(key) ?? { ...denial, count: 0 };
  counted.count += 1;
  refusals.set(key, counted);
};
// The grants the session handed over. Expired rows are dropped when the hooks look at the table; there is no timer,
// because a grant must stop admitting new connections and new requests, not cut a transfer that is under way.
const grants = new Map<string, { expiresAt: number; connections: number; lastUsedAt: number }>();
const activeGrants = (now: number) => {
  for (const [host, grant] of grants) if (grant.expiresAt <= now) grants.delete(host);
  return [...grants].map(([host, grant]) => ({ host, expiresAt: grant.expiresAt }));
};
// Which grants the command that is running used. Usage travels with that command's result, so it carries the command it
// belongs to; connections are counted, requests only move the last-used time.
const usedGrants = new Map<number, Set<string>>();
// Destinations the user refused in this session. They are refused like the deny list, in every mode and with any
// grant, and there is no expiry: the runner lives no longer than the session.
const userDenied = new Set<string>();
const recordGrantUse = (host: string, stage: 'connect' | 'request') => {
  const now = Date.now();
  const row = grants.get(host);
  if (row) { if (stage === 'connect') row.connections += 1; row.lastUsedAt = now; }
  if (running.size === 1) {
    const id = [...running.keys()][0]!;
    const used = usedGrants.get(id) ?? new Set<string>();
    used.add(host); usedGrants.set(id, used);
  }
};
const usesOf = (id: number): NetworkUse[] => [...(usedGrants.get(id) ?? [])].flatMap(host => {
  const row = grants.get(host);
  return row ? [{ host, connections: row.connections, lastUsedAt: row.lastUsedAt }] : [];
});
const work = new Set<Promise<void>>();
const send = (message: Response) => { if (process.connected) process.send!(message); };

async function execute(request: Exclude<Request, { op: 'cancel' | 'shutdown' }>) {
  const state = init!;
  const initialDenials = networkDenials;
  const refusals = new Map<string, DenialCount>();
  const command = request.op === 'bash' ? request.command : [process.execPath, '--input-type=commonjs', '-e', FILE_WORKER].map(quote).join(' ');
  const environment = `/usr/bin/env HOME=${quote(state.home)} TMPDIR=${quote(state.temp)} `;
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
    const plan = await SandboxManager.wrapWithSandboxArgv(environment + `/bin/bash --noprofile --norc -c ${quote(command)}`, '/bin/bash', { filesystem: policy.filesystem, credentials: policy.credentials }, controller.signal, state.cwd);
    wrapped = true;
    if (closing || cancelled) throw new Error('Tool execution cancelled');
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
      child!.stdin!.end(request.op === 'bash' ? undefined : JSON.stringify({ ...request, content: request.op === 'write' ? request.content : undefined })); });
    if (cancelled) throw new Error('Tool execution cancelled or timed out');
    const text = Buffer.concat(output).toString();
    if (request.op !== 'bash' && code !== 0) throw new Error(text.slice(0, 2000) || 'Sandbox file operation failed');
    const data = request.op === 'bash' ? undefined : (JSON.parse(text) as { data?: string }).data;
    uses = usesOf(request.id);
    send({ type: 'result', id: request.id, exitCode: code, ...(data ? { data } : {}), networkDenied: networkDenials !== initialDenials, ...(refusals.size ? { denials: [...refusals.values()] } : {}), ...(uses.length ? { uses } : {}) });
  } catch (error) { uses = usesOf(request.id); send({ type: 'result', id: request.id, error: String((error as Error).message) + (networkDenials !== initialDenials ? `\n${networkDenialGuidance(state.delegated)}` : ''), networkDenied: networkDenials !== initialDenials, ...(refusals.size ? { denials: [...refusals.values()] } : {}), ...(uses.length ? { uses } : {}) }); }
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
      policy = runtimePolicy(init!, { grants: () => activeGrants(Date.now()), deniedHosts: () => [...userDenied], onGrantUse: (host, stage) => recordGrantUse(host, stage) });
      policy.network.filterRequest = countRefusals(policy.network.filterRequest!, request => denied({ kind: 'network', target: requestHost(request.url) }));
      await SandboxManager.initialize(policy, async ({ host, port }) => {
        const now = Date.now();
        const verdict = networkVerdict({ mode: init!.mode, stage: 'connect', host, port, allow: init!.config.networkAllow, deny: init!.config.networkDeny, deniedHosts: [...userDenied], inherited: init!.config.deniedHosts, grants: activeGrants(now), now, delegated: init!.delegated });
        if (verdict.allow) { if (verdict.by === 'grant') recordGrantUse(verdict.host, 'connect'); return true; }
        denied({ kind: 'network-host', target: host.slice(0, 200) });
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
    const host = (message as DenyMessage).host;
    if (typeof host === 'string' && host.length) userDenied.add(host);
    return;
  }
  if ((message as GrantMessage).type === 'grant') {
    const grant = (message as GrantMessage).grant;
    if (typeof grant.host !== 'string' || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now()) return;
    // A grant sent again for the same host keeps what was counted; the expiry is the one the session decided.
    const prior = grants.get(grant.host);
    grants.set(grant.host, { expiresAt: grant.expiresAt, connections: prior?.connections ?? 0, lastUsedAt: prior?.lastUsedAt ?? 0 });
    return;
  }
  const request = message as Request;
  if (request.op === 'shutdown') { void shutdown().then(() => process.exit(0), () => process.exit(1)); return; }
  if (request.op === 'cancel') { active.get(request.target)?.(); return; }
  if (closing) { send({ type: 'result', id: request.id, error: 'Runner is stopping' }); return; }
  const task = execute(request); work.add(task); void task.finally(() => work.delete(task));
});
