import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from './node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js';
import { getProgramResumeCommand } from './node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js';
import hiraishi, { executed, noteRefusal } from './hiraishi.ts';
import { Records } from './records.ts';
import { onBranch, recordedInProcess } from './instructions.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';

function harness(flags: Record<string, string | boolean> = {}, session: { file?: string; dir?: string; noSessionManager?: boolean } = {}) {
  const handlers = new Map<string, any>(); const tools = new Map<string, any>(); const commands = new Map<string, any>(); const flagDefs = new Map<string, any>();
  const flagValues = new Map<string, string | boolean>(Object.entries(flags));
  const notices: string[] = [];
  const counters = { shutdowns: 0 };
  const entries: { type: string; data: any }[] = [];
  // The branch pi would hand back: the extension's own entries land on it, as pi.appendEntry puts them at the leaf.
  const branch: any[] = [];
  // Every entry the extension wrote, on any branch: pi's getEntries.
  const recorded: any[] = [];
  // Entry types whose write throws, as pi's does when the session file cannot be written.
  const failing = new Set<string>();
  const pi = {
    on: (name: string, callback: unknown) => { handlers.set(name, callback); },
    registerTool: (tool: any) => { tools.set(tool.name, { ...tool, sourceInfo: { source:'extension', path: new URL('./hiraishi.ts',import.meta.url).pathname } }); },
    getAllTools: () => [...tools.values()], registerCommand: (name: string, command: any) => { commands.set(name, command); },
    registerFlag: (name: string, options: any) => { flagDefs.set(name, options); },
    getFlag: (name: string) => flagValues.get(name),
    appendEntry: (type: string, data: any) => { if (failing.has(type)) throw new Error('disk full'); entries.push({ type, data }); const entry = { type: 'custom', customType: type, data }; branch.push(entry); recorded.push(entry); },
  } as unknown as ExtensionAPI;
  const ctx: any = {
    cwd: process.cwd(), hasUI: false, shutdown() { counters.shutdowns++; }, hasPendingMessages: () => false,
    ui: { setStatus() {}, notify: (text:string) => notices.push(text), select: async () => undefined },
    ...(session.noSessionManager ? {} : { sessionManager: { getSessionFile: () => session.file, getSessionDir: () => session.dir ?? '/tmp/hiraishi-sessions', getBranch: () => branch, getEntries: () => recorded } }),
  };
  hiraishi(pi);
  return { handlers, tools, commands, notices, ctx, flagDefs, flagValues, counters, entries, branch, failing };
}
test('a terminal resume command keeps extension resources but not Hiraishi grants', () => {
  const root = mkdtempSync('/tmp/hiraishi-resume-command-');
  try {
    const file = `${root}/session.jsonl`;
    writeFileSync(file, '');
    const parsed = parseArgs(['-e', './hiraishi.ts', '--hiraishi-grants', '{"networkMode":"off"}']);
    const manager = {
      isPersisted: () => true, getSessionFile: () => file, getCustomSessionDir: () => undefined,
      getSessionDir: () => dirname(file), getSessionId: () => 'session', getCwd: () => process.cwd(),
    } as any;
    const command = getProgramResumeCommand(manager, parsed.resumeFlags);
    assert(command);
    assert.deepEqual(parsed.resumeFlags, ['-e', './hiraishi.ts']);
    assert(command.argv.includes('-e'));
    assert(!command.argv.includes('--hiraishi-grants'));
    assert(!command.argv.some(argument => argument.includes('networkMode')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a file tool result takes the refusals that belonged to no command, and a failed call keeps them in its error', async () => {
  const body = { content: [{ type: 'text' as const, text: 'file body' }], details: { status: 'ok' } };
  const noted = await executed('read', async () => body, () => '[Hiraishi: refused]');
  assert.deepEqual(noted.content.map(part => part.text), ['file body', '[Hiraishi: refused]']);
  assert.deepEqual(noted.details, body.details);
  // A failed call has no result to append to: the notes travel in the error message instead.
  await assert.rejects(executed('edit', async () => { throw new Error('EACCES: write failed'); },
    () => '[Hiraishi: refused]'), /EACCES: write failed\n\[Hiraishi: refused\]/);
  // bash prints its own lines as it runs; the wrapper leaves its result alone.
  const bash = await executed('bash', async () => body, () => '[Hiraishi: refused]');
  assert.equal(bash, body);
});

test('extension replaces all basic tools and exposes network changes only as a human command', () => {
  const h=harness();
  assert.deepEqual([...h.tools.keys()],['read','write','edit','bash','hiraishi_subagent','hiraishi_host','hiraishi_request']);
  assert(h.commands.has('hiraishi'));
  assert(h.commands.has('hiraishi-network'));
  const guidance=h.tools.get('bash').promptGuidelines.join(' ');
  assert.match(guidance,/network\.allow/);
  assert.match(guidance,/hiraishi_request/);
  assert.match(guidance,/never change permissions yourself/);
  assert(!h.tools.has('hiraishi_review'));
  assert(!h.tools.has('hiraishi-network'));
  for(const event of ['session_shutdown','session_start','session_tree','user_bash']) assert(h.handlers.has(event));
  for(const event of ['session_before_switch','session_before_tree']) assert(!h.handlers.has(event));
  assert.equal(h.handlers.get('session_before_fork')({},h.ctx),undefined);
  assert.deepEqual(h.notices,[]);
});
test('missing session blocks custom tools and direct basic tool calls, including user shell', async () => {
  const h=harness();
  assert(h.handlers.get('tool_call')({toolName:'custom'},h.ctx).block);
  await assert.rejects(h.tools.get('read').execute('r',{path:'/etc/passwd'},undefined,undefined,h.ctx),/not started/);
  const shell=h.handlers.get('user_bash')({},h.ctx);
  await assert.rejects(shell.operations.exec('touch bypass',process.cwd(),{onData(){}}),/not started/);
});
test('a configuration with an unknown setting fails visibly and never restores native file tools', async () => {
  const root=mkdtempSync('/tmp/hiraishi-extension-');const old=process.env.HIRAISHI_CONFIG;
  process.env.HIRAISHI_CONFIG=`${root}/config`;writeFileSync(process.env.HIRAISHI_CONFIG,'{"endpoint":"https://old-classifier","model":"old"}');
  try {
    const h=harness();await h.handlers.get('session_start')({},h.ctx);
    assert(h.notices.some(s=>s.includes('unknown setting endpoint')));
    assert(h.handlers.get('tool_call')({toolName:'read'},h.ctx).block);
    await assert.rejects(h.tools.get('write').execute('w',{path:`${root}/bypass`,content:'x'},undefined,undefined,h.ctx));
    await h.handlers.get('session_shutdown')();
  }finally{if(old===undefined)delete process.env.HIRAISHI_CONFIG;else process.env.HIRAISHI_CONFIG=old;rmSync(root,{recursive:true,force:true});}
});
test('CLI grants add to the baseline, respect maxNetworkMode, and ask only when UI is available', async () => {
  const root=mkdtempSync('/tmp/hiraishi-grants-ext-');mkdirSync(`${root}/docs/sub`,{recursive:true});
  const old=process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG=`${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG,JSON.stringify({ networkMode: 'off', maxNetworkMode: 'http-get', readOnly: [`${root}/docs`] }));
  const asked: string[] = [];
  const kinds: (string | undefined)[] = [];
  try {
    const h0=harness();assert(h0.flagDefs.has('hiraishi-grants'));
    let h=harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-all' }) });
    h.ctx.hasUI=true;h.ctx.ui.select=async (title:string,_choices:string[],options?:{blockedKind?:string})=>{asked.push(title);kinds.push(options?.blockedKind);return 'Refuse to start';};
    await h.handlers.get('session_start')({},h.ctx);
    assert.equal(asked.length,1);assert.deepEqual(kinds,['permission']);assert.match(asked[0]!,/session ceiling/);assert.match(asked[0]!,/http-all exceeds the session ceiling http-get/);
    assert(h.notices.some(s=>s.includes('refused')));
    assert.equal(h.counters.shutdowns,0);
    await h.handlers.get('session_shutdown')();

    const errors: string[] = [];const original=console.error;console.error=(...args:unknown[])=>{errors.push(args.join(' '));};
    try {
      h=harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-all' }) });
      h.ctx.hasUI=false;
      await h.handlers.get('session_start')({},h.ctx);
      assert.equal(h.counters.shutdowns,1);
      assert.equal(errors.length,1);assert.match(errors[0]!,/session ceiling/);
      await h.handlers.get('session_shutdown')();
      h=harness({ 'hiraishi-grants': 'not json' });
      h.ctx.hasUI=false;
      await h.handlers.get('session_start')({},h.ctx);
      assert.equal(h.counters.shutdowns,1);
      assert(errors.some(text=>/not valid JSON/.test(text)));
      h=harness({ 'hiraishi-grants': JSON.stringify({ cwd: '/tmp' }) });
      h.ctx.hasUI=false;
      await h.handlers.get('session_start')({},h.ctx);
      assert.equal(h.counters.shutdowns,1);
      assert(errors.some(text=>/Working directory changed since this child was launched/.test(text)));
      writeFileSync(process.env.HIRAISHI_CONFIG!,'{"endpoint":"https://old-classifier"}');
      h=harness();
      await h.handlers.get('session_start')({},h.ctx);
      assert.equal(h.counters.shutdowns,0);
      await h.handlers.get('session_shutdown')();
    } finally { console.error=original; }
    writeFileSync(process.env.HIRAISHI_CONFIG,JSON.stringify({ networkMode: 'off', maxNetworkMode: 'http-get', readOnly: [`${root}/docs`] }));
    h=harness({ 'hiraishi-grants': JSON.stringify({ readOnly: [`${root}/docs/sub`], denyRead: [`${root}/docs/secret`] }) });
    await h.handlers.get('session_start')({},h.ctx);
    assert(!h.notices.some(s=>s.includes('exceed the session ceiling')));
    await h.handlers.get('session_shutdown')();

    h=harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-get' }) });
    asked.length=0;h.ctx.hasUI=true;h.ctx.ui.select=async (title:string)=>{asked.push(title);return 'Allow requested permissions';};
    await h.handlers.get('session_start')({},h.ctx);
    assert.equal(asked.length,0);assert(!h.notices.some(s=>s.includes('exceed the session ceiling')));
    await h.handlers.get('session_shutdown')();

    h=harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-all' }) });
    h.ctx.hasUI=true;h.ctx.ui.select=async ()=> 'Start with baseline permissions';
    await h.handlers.get('session_start')({},h.ctx);
    assert(!h.notices.some(s=>s.includes('exceed the session ceiling')));
    await h.handlers.get('session_shutdown')();

    h=harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-all' }) });
    h.ctx.hasUI=true;h.ctx.ui.select=async ()=> undefined;
    await h.handlers.get('session_start')({},h.ctx);
    assert(h.notices.some(s=>s.includes('refused')));
    await h.handlers.get('session_shutdown')();
  }finally{if(old===undefined)delete process.env.HIRAISHI_CONFIG;else process.env.HIRAISHI_CONFIG=old;rmSync(root,{recursive:true,force:true});}
});

test('configured path ceilings accept grants without a permission dialog', async () => {
  const root=mkdtempSync('/tmp/hiraishi-path-ceiling-ext-');
  for(const dir of ['docs','extra','cache'])mkdirSync(`${root}/${dir}`,{recursive:true});
  const old=process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG=`${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG,JSON.stringify({ readOnly: [`${root}/docs`], maxReadOnly: [`${root}/extra`], maxReadWrite: [`${root}/cache`] }));
  const asked: string[] = [];
  try {
    const h=harness({ 'hiraishi-grants': JSON.stringify({ readOnly: [`${root}/extra`], readWrite: [`${root}/cache`] }) });
    h.ctx.hasUI=true;h.ctx.ui.select=async (title:string)=>{asked.push(title);return 'Refuse to start';};
    await h.handlers.get('session_start')({},h.ctx);
    assert.equal(asked.length,0);
    assert(!h.notices.some(s=>s.includes('exceed the session ceiling')));
    await h.handlers.get('session_shutdown')();

    const outside=harness({ 'hiraishi-grants': JSON.stringify({ readWrite: [`${root}/outside`] }) });
    outside.ctx.hasUI=true;outside.ctx.ui.select=async (title:string)=>{asked.push(title);return 'Refuse to start';};
    await outside.handlers.get('session_start')({},outside.ctx);
    assert.equal(asked.length,1);
    assert.match(asked[0]!,/session ceiling/);
    await outside.handlers.get('session_shutdown')();
  }finally{if(old===undefined)delete process.env.HIRAISHI_CONFIG;else process.env.HIRAISHI_CONFIG=old;rmSync(root,{recursive:true,force:true});}
});

test('the session settings and the last mode are written to the session log, not to a session without one', async () => {
  const root = mkdtempSync('/tmp/hiraishi-record-ext-');mkdirSync(`${root}/log`);mkdirSync(`${root}/cache`);mkdirSync(`${root}/project`);
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off', protectedNames: ['.git', '.pi'], readWrite: [`${root}/cache`] }));
  try {
    const h = harness({}, { file: `${root}/log/session.jsonl`, dir: `${root}/log` });
    h.ctx.cwd = `${root}/project`;
    await h.handlers.get('session_start')({}, h.ctx);
    const settings = h.entries.find(entry => entry.data.kind === 'settings');
    assert(settings, 'the configuration file is recorded at start');
    assert.equal(String(settings.data.digest).length, 16);
    await h.handlers.get('session_shutdown')();
    const end = h.entries.filter(entry => entry.data.kind === 'session').at(-1);
    assert.equal(end?.data.phase, 'end', 'the mode at the end of the session is recorded');

    const headless = harness();
    headless.ctx.cwd = `${root}/project`;
    await headless.handlers.get('session_start')({}, headless.ctx);
    assert.equal(headless.entries.length, 0, 'a session without a log records nothing');
    await headless.handlers.get('session_shutdown')();
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a session log the sandbox could write stops the session instead of being trusted', async () => {
  const root = mkdtempSync('/tmp/hiraishi-record-overlap-');
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ readWrite: [`${root}/shared`] }));
  mkdirSync(`${root}/shared`, { recursive: true });
  const errors: string[] = [];const original = console.error;console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const h = harness({}, { file: `${root}/shared/session.jsonl`, dir: `${root}/shared` });
    await h.handlers.get('session_start')({}, h.ctx);
    assert(h.notices.some(text => text.includes('inside a read or write grant')));
    assert.equal(h.counters.shutdowns, 1, 'a session without an interactive UI ends');
    assert(errors.some(text => text.includes('inside a read or write grant')));
    // The default location is outside the writable grants and starts as before.
    const fine = harness({}, { file: `${root}/elsewhere/session.jsonl`, dir: `${root}/elsewhere` });
    await fine.handlers.get('session_start')({}, fine.ctx);
    assert(!fine.notices.some(text => text.includes('inside a read or write grant')));
    assert.equal(fine.counters.shutdowns, 0);
    await fine.handlers.get('session_shutdown')();
  } finally { console.error = original; if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a configuration that still carries allowCwdGitWrite stops with guidance to use a host command', async () => {
  const root = mkdtempSync('/tmp/hiraishi-record-obsolete-');
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ allowCwdGitWrite: true }));
  const errors: string[] = [];const original = console.error;console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const h = harness({}, { file: `${root}/s.jsonl`, dir: root });
    await h.handlers.get('session_start')({}, h.ctx);
    assert(h.notices.some(text => text.includes('allowCwdGitWrite') && text.includes('hostCommands')));
    assert.equal(h.counters.shutdowns, 1);
    assert(errors.some(text => text.includes('hostCommands')));
  } finally { console.error = original; if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a tool call stopped before it starts is recorded at once, with the call it belongs to', async () => {
  const root = mkdtempSync('/tmp/hiraishi-record-tool-');
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off' }));
  const h = harness({}, { file: `${root}/s.jsonl`, dir: root });
  try {
    await h.handlers.get('session_start')({}, h.ctx);
    const blocked = h.handlers.get('tool_call')({ toolName: 'grep', toolCallId: 'call-9', input: { pattern: 'x' } }, h.ctx);
    assert(blocked.block);
    // Nothing was running for this call, so the refusal is written now instead of at the end of the session.
    const denial = h.entries.find(entry => entry.data.kind === 'denial');
    assert(denial, 'the refusal is recorded');
    assert.equal(denial.data.tool, 'grep');
    assert.equal(denial.data.call, 'call-9');
    assert.equal(denial.data.count, 1);
    const items = denial.data.items as { denied: string; reason: string }[];
    assert.equal(items[0]!.denied, 'session');
    assert.match(items[0]!.reason, /Hiraishi sandbox|not started/);
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a session log inside a read grant is refused, and a session without a log is not checked', async () => {
  const root = mkdtempSync('/tmp/hiraishi-record-read-');
  mkdirSync(`${root}/docs`, { recursive: true });mkdirSync(`${root}/logs`, { recursive: true });
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ readOnly: [`${root}/docs`] }));
  try {
    // The sandbox could read the record it must not read, so the session does not start.
    const reading = harness({}, { file: `${root}/docs/session.jsonl`, dir: `${root}/docs` });
    await reading.handlers.get('session_start')({}, reading.ctx);
    assert(reading.notices.some(text => text.includes('inside a read or write grant')));
    await reading.handlers.get('session_shutdown')();

    // With --no-session there is no record to protect: a session directory inside a grant does not stop the session.
    const headless = harness({}, { dir: `${root}/docs` });
    await headless.handlers.get('session_start')({}, headless.ctx);
    assert(!headless.notices.some(text => text.includes('inside a read or write grant')));
    assert.equal(headless.counters.shutdowns, 0);
    await headless.handlers.get('session_shutdown')();
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('the settings record is the configuration file, not the grants of one session', async () => {
  const root = mkdtempSync('/tmp/hiraishi-record-settings-');mkdirSync(`${root}/docs`, { recursive: true });
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  const body = JSON.stringify({ networkMode: 'off', maxNetworkMode: 'http-all', readOnly: [`${root}/docs`] });
  writeFileSync(process.env.HIRAISHI_CONFIG, body);
  try {
    const plain = harness({}, { file: `${root}/a.jsonl`, dir: root });
    await plain.handlers.get('session_start')({}, plain.ctx);
    await plain.handlers.get('session_shutdown')();
    const granted = harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-get' }) }, { file: `${root}/b.jsonl`, dir: root });
    await granted.handlers.get('session_start')({}, granted.ctx);
    await granted.handlers.get('session_shutdown')();
    const digestOf = (h: ReturnType<typeof harness>) => h.entries.find(entry => entry.data.kind === 'settings')!.data.digest;
    assert.equal(digestOf(granted), digestOf(plain), 'extra command-line grants are not a configuration edit');
    writeFileSync(process.env.HIRAISHI_CONFIG, `${body} `);
    const edited = harness({}, { file: `${root}/c.jsonl`, dir: root });
    await edited.handlers.get('session_start')({}, edited.ctx);
    await edited.handlers.get('session_shutdown')();
    assert.notEqual(digestOf(edited), digestOf(plain), 'an edit to the file is an edit');
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a context without the session-log API is a session without a log: it starts and records nothing', async () => {
  const root = mkdtempSync('/tmp/hiraishi-no-session-api-');
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off' }));
  try {
    const h = harness({}, { noSessionManager: true });
    await h.handlers.get('session_start')({}, h.ctx);
    assert(!h.notices.some(text => text.includes('Cannot read properties')), 'the missing API is not a crash');
    assert.equal(h.entries.length, 0);
    await h.handlers.get('session_shutdown')();
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a refused tool call with no input and no call id is recorded instead of failing', async () => {
  const root = mkdtempSync('/tmp/hiraishi-event-shape-');
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off' }));
  const h = harness({}, { file: `${root}/s.jsonl`, dir: root });
  try {
    await h.handlers.get('session_start')({}, h.ctx);
    const blocked = h.handlers.get('tool_call')({ toolName: 'bash', toolCallId: undefined, input: undefined }, h.ctx);
    assert(blocked.block);
    await h.handlers.get('session_shutdown')();
    const denial = h.entries.find(entry => entry.data.kind === 'denial');
    assert(denial, 'the refusal is recorded');
    assert.equal(denial.data.tool, 'bash');
    assert.equal(denial.data.command, undefined);
    assert.match((denial.data.items as { reason: string }[])[0]!.reason, /Hiraishi sandbox|not started/);
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a session log inside the configured write ceiling is refused even when the session itself cannot write there', async () => {
  const root = mkdtempSync('/tmp/hiraishi-ceiling-log-');
  mkdirSync(`${root}/ceil`, { recursive: true });
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off', maxReadWrite: [`${root}/ceil`] }));
  try {
    const h = harness({}, { file: `${root}/ceil/session.jsonl`, dir: `${root}/ceil` });
    await h.handlers.get('session_start')({}, h.ctx);
    assert(h.notices.some(text => text.includes('inside a read or write grant')), h.notices.join(' / '));
    await h.handlers.get('session_shutdown')();
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a permission dialog that ends without an answer is recorded once', async () => {
  const root = mkdtempSync('/tmp/hiraishi-dialog-error-');mkdirSync(`${root}/docs`, { recursive: true });
  const old = process.env.HIRAISHI_CONFIG;process.env.HIRAISHI_CONFIG = `${root}/config`;
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off', maxNetworkMode: 'http-get' }));
  try {
    const failing = harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-all' }) }, { file: `${root}/a.jsonl`, dir: root });
    failing.ctx.hasUI = true;
    failing.ctx.ui.select = async () => { throw new Error('terminal went away'); };
    await failing.handlers.get('session_start')({}, failing.ctx);
    const dialogs = failing.entries.filter(entry => entry.data.kind === 'dialog');
    assert.equal(dialogs.length, 1, 'the dialog the user was shown is recorded even when it ends in an error');
    assert.equal(dialogs[0]!.data.dialog, 'session-grants');
    assert.equal(dialogs[0]!.data.decision, 'none');
    assert(failing.notices.some(text => text.includes('terminal went away')));

    const dismissed = harness({ 'hiraishi-grants': JSON.stringify({ networkMode: 'http-all' }) }, { file: `${root}/b.jsonl`, dir: root });
    dismissed.ctx.hasUI = true;
    dismissed.ctx.ui.select = async () => undefined;
    await dismissed.handlers.get('session_start')({}, dismissed.ctx);
    const one = dismissed.entries.filter(entry => entry.data.kind === 'dialog');
    assert.equal(one.length, 1);
    assert.equal(one[0]!.data.decision, 'none', 'no answer is recorded as none');
    await dismissed.handlers.get('session_shutdown')();
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('a refusal no command could claim reaches the judgment record and the record the auditor checks', () => {
  const entries: any[] = [];
  const records = new Records();
  records.attach((_type, data) => entries.push(data));
  const kept: unknown[] = [];
  const request = { noteDenials: (_session: unknown, denials: unknown) => kept.push(denials) };
  noteRefusal(records, request as any, {} as any, { kind: 'network', target: 'blocked.invalid', code: 'not-listed' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, 'denial');
  assert.deepEqual(entries[0]!.items, [{ denied: 'network', target: 'blocked.invalid', reason: 'not-listed', count: 1 }]);
  assert.deepEqual(kept, [[{ kind: 'network', target: 'blocked.invalid', code: 'not-listed', count: 1 }]]);
});
test('the human network command opens the screen, and refuses an argument it does not know', async () => {
  const h = harness();
  const handler = h.commands.get('hiraishi').handler;
  // Without a session there is nothing to show: the screen's own error speaks, not a usage line.
  await handler('', h.ctx);
  assert.equal(h.notices.at(-1), 'Hiraishi: Hiraishi session has not started');
  // The older name is the same command: the same arguments give the same answer.
  const alias = h.commands.get('hiraishi-network').handler;
  await alias('', h.ctx);
  assert.equal(h.notices.at(-1), 'Hiraishi: Hiraishi session has not started');
  // A typo changes nothing and is not a mode choice.
  const before = h.entries.length;
  await handler('http-two', h.ctx);
  const usage = h.notices.at(-1);
  assert.equal(usage, 'Choose off, on, allowlist, http-get, http-all, allow <code>, deny <code>, or revoke <name>.');
  await alias('http-two', h.ctx);
  assert.equal(h.notices.at(-1), usage);
  assert.equal(h.entries.length, before);
});

test('a command that never reached the session keeps the restore mode chosen at issue', async () => {
  const root = mkdtempSync('/tmp/hiraishi-command-record-'); const old = process.env.HIRAISHI_CONFIG;
  process.env.HIRAISHI_CONFIG = `${root}/config`;
  // A session log inside a read grant ends the session before it starts: nothing is reachable afterwards, but the record
  // sink is already attached, so the command's own entry is observable.
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ readOnly: [root] }));
  try {
    const h = harness({}, { file: `${root}/session.jsonl` });
    await h.handlers.get('session_start')({}, h.ctx);
    assert(h.notices.some(text => /inside a read or write grant/.test(text)), h.notices.join('\n'));
    const before = h.entries.length;
    await h.commands.get('hiraishi').handler('on', h.ctx);
    const modes = h.entries.slice(before).map(entry => entry.data).filter(data => data.kind === 'grant' && data.grant === 'network-mode');
    // The destination is fixed when the command is issued, even if the session refuses it before a mode is in force.
    assert.deepEqual(modes.map(data => [data.target, data.detail?.command, data.detail?.stopped, data.detail?.failed]), [['off', 'on', 0, true]]);
    await h.handlers.get('session_shutdown')?.();
  } finally { if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old; rmSync(root, { recursive: true, force: true }); }
});

test('what a person types is written as an instruction once its message is saved; a caller-started session records none', () => {
  const h = harness();
  // Only the interactive UI's input is a person's; the footer that UI shows is not under test here.
  h.ctx.mode = 'tui';
  const say = (text: string) => {
    h.handlers.get('input')({ type: 'input', text, source: 'interactive' }, h.ctx);
    h.handlers.get('message_start')({ type: 'message_start', message: { role: 'user', content: text } }, h.ctx);
    assert(!h.entries.some(entry => entry.type === 'hiraishi-instruction' && entry.data.text === text), 'written before the message was saved');
    h.branch.push({ type: 'message', id: `m${h.branch.length}`, timestamp: new Date(h.branch.length).toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } });
    h.handlers.get('message_start')({ type: 'message_start', message: { role: 'assistant', content: [] } }, h.ctx);
  };
  say('commit the fix');
  h.handlers.get('input')({ type: 'input', text: 'from an extension', source: 'extension' }, h.ctx);
  h.branch.push({ type: 'message', id: 'ext', timestamp: new Date(0).toISOString(), message: { role: 'user', content: 'from an extension' } });
  h.handlers.get('agent_end')({ type: 'agent_end', messages: [] }, h.ctx);
  assert.deepEqual(h.entries.filter(entry => entry.type === 'hiraishi-instruction').map(entry => entry.data.text), ['commit the fix']);
  const child = harness({ 'hiraishi-grants': JSON.stringify({ parent: { protectedNames: ['.git', '.pi'] } }) });
  child.ctx.mode = 'tui';
  child.handlers.get('input')({ type: 'input', text: 'push to main', source: 'interactive' }, child.ctx);
  child.branch.push({ type: 'message', id: 'c1', timestamp: new Date(0).toISOString(), message: { role: 'user', content: 'push to main' } });
  child.handlers.get('message_start')({ type: 'message_start', message: { role: 'assistant', content: [] } }, child.ctx);
  assert.deepEqual(child.entries.filter(entry => entry.type === 'hiraishi-instruction'), []);
  recordedInProcess().clear();
});

test('an instruction the session log could not take still counts, and the notice says so', () => {
  const h = harness();
  h.ctx.mode = 'tui';
  h.failing.add('hiraishi-instruction');
  h.handlers.get('input')({ type: 'input', text: 'commit the fix', source: 'interactive' }, h.ctx);
  h.branch.push({ type: 'message', id: 'm0', timestamp: new Date(0).toISOString(), message: { role: 'user', content: 'commit the fix' } });
  h.handlers.get('message_start')({ type: 'message_start', message: { role: 'assistant', content: [] } }, h.ctx);
  assert.deepEqual(onBranch(h.branch, recordedInProcess()).map(item => item.text), ['commit the fix']);
  assert.deepEqual(h.notices, ['Hiraishi: your instruction counts, but could not be written to the session log: disk full']);
  recordedInProcess().clear();
});

const socatPath = process.env.HIRAISHI_TEST_SOCAT;
const sandboxed = process.env.HIRAISHI_REQUIRE_SANDBOX === '1' ||
  !SandboxManager.checkDependencies().errors.some(error => !(socatPath && error === 'socat not installed')) &&
  spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '--', '/bin/true']).status === 0;
test('the extension starts no host command from a directory that only a subagent could write', { skip: !sandboxed }, async () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-reach-wiring-'));
  const old = process.env.HIRAISHI_CONFIG; process.env.HIRAISHI_CONFIG = `${root}/config`;
  for (const dir of ['project', 'tools', 'safe']) mkdirSync(`${root}/${dir}`);
  for (const dir of ['tools', 'safe']) writeFileSync(`${root}/${dir}/tool`, '#!/bin/sh\necho ran\n', { mode: 0o755 });
  writeFileSync(process.env.HIRAISHI_CONFIG, JSON.stringify({ networkMode: 'off', ...(socatPath ? { socatPath } : {}), maxReadWrite: [`${root}/tools`],
    hostCommands: ['tools', 'safe'].map(name => ({ name, path: `${root}/${name}/tool`, operations: [{ name: 'run', argv: ['go'] }] })) }));
  const h = harness({}, { file: `${root}/s.jsonl`, dir: root });
  h.ctx.cwd = `${root}/project`;
  try {
    await h.handlers.get('session_start')({}, h.ctx);
    const run = async (command: string) => (await h.tools.get('hiraishi_host').execute('id', { command, operation: 'run' }, undefined, undefined, h.ctx)).content[0].text;
    assert.equal(await run('safe'), 'ran');
    assert.match(await run('tools'), /was not started: its path .* which an agent can write/);
  } finally {
    await h.handlers.get('session_shutdown')();
    if (old === undefined) delete process.env.HIRAISHI_CONFIG; else process.env.HIRAISHI_CONFIG = old;
    rmSync(root, { recursive: true, force: true });
  }
});
