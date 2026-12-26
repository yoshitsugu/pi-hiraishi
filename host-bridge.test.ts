import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { installHostBridge, runBash, RUN_OUTPUT_BYTES, HOST_TOOL, renderApproval, renderApprovalDetail, displayWidth, type ApprovalInput, type HostExec } from './host-bridge.ts';
import { canonicalPath, INHERITED_DEFINITION_LIMIT, INHERITED_LIST_LIMIT, mergeGrants, parseGrants, validateConfig, type Config, type HostCommand, type NetworkMode } from './policy.ts';
import { Records } from './records.ts';
import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { throughPi } from './pipeline-fixture.ts';
import { newest, type InstructionSet } from './instructions.ts';
import { initialControl, type Control } from './control.ts';
import { DialogService } from './dialogs.ts';

// Fixed, so that a result does not depend on which directories of the developer's PATH are usable.
process.env.PATH = '/usr/bin:/bin';

const commands: HostCommand[] = [
  {
    name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [
      { name: 'run', argv: ['run', '--bg', '--name', '{name}', '--cwd', '{cwd}', 'pi', '-e', '{hiraishi}', '--hiraishi-grants', '{grants}', '{task}'] },
      { name: 'send', argv: ['send', '{name}', '{task}'] },
      { name: 'read', argv: ['read', '--lines', '{lines}', '{name}'] },
      { name: 'list', argv: ['ls'] },
    ],
  },
  {
    name: 'itest', path: '/usr/bin/itest', delegable: true, operations: [
      { name: 'run', argv: ['run', '{cwd}', '{task}'] },
    ],
  },
];

interface Harness {
  calls: { bin: string; args: string[]; timeout: number; path: string[]; env?: string[] }[]; ctx: ExtensionToolContext; definition: any;
  setFailed(value: boolean): void; setAborted(value: boolean): void; setSessionMode(mode: NetworkMode): void; reset(): void;
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<{ details: { status: string }; content: { text: string }[] }>;
  runOperation: ReturnType<typeof installHostBridge>['runOperation'];
  stopRuns(): void;
}

function harness(configured: HostCommand[], roots: string[], options: { baseline?: Config; denyRead?: string[]; ceiling?: { networkMode: NetworkMode; readOnly: string[]; readWrite: string[] }; sessionMode?: NetworkMode; protectedNames?: string[]; reach?: string[]; ctx?: ExtensionToolContext; real?: boolean; records?: Records; deniedHosts?: string[]; inheritedHosts?: string[]; deniedSendHosts?: string[]; refusedDefinitions?: string[]; instructions?: InstructionSet; route?: { issue(name: string, ctx: ExtensionToolContext, cwd: string, onConnected?: () => void): Promise<{ socket: string; token: string } | undefined>; revoke(token: string): void; retain(token: string): void }; halted?: () => boolean; stops?: () => number; control?: () => Control; receivedToken?: () => string | undefined; dialogs?: DialogService; worker?: () => boolean; exec?: HostExec } = {}): Harness {
  const tools = new Map<string, any>();
  const calls: Harness['calls'] = [];
  let failed = false;
  let abortedAfterStart = false;
  const exec: HostExec = options.exec ?? (async (bin, args, execOptions) => {
    calls.push({ bin, args, timeout: execOptions.timeout, path: execOptions.path, env: execOptions.env });
    if (abortedAfterStart) return { output: 'partial', exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true };
    return { output: failed ? 'boom' : 'ok', exitCode: failed ? 3 : 0, timedOut: false, aborted: false };
  });
  let loading = true;
  const pi = {
    registerTool: (tool: any) => { tools.set(tool.name, { ...tool, sourceInfo: { source: 'extension', path: '/opt/hiraishi/hiraishi.ts' } }); },
    getAllTools: () => {
      if (loading) throw new Error('Extension runtime not initialized. Action methods cannot be called during extension loading.');
      return [...tools.values()];
    },
  } as unknown as ExtensionAPI;
  const baseline = options.baseline ?? validateConfig({});
  const ceiling = options.ceiling ?? { networkMode: 'http-get' as const, readOnly: [] as string[], readWrite: [] as string[] };
  let sessionMode = options.sessionMode ?? ceiling.networkMode;
  const deniedHosts = options.deniedHosts ?? [];
  const inheritedHosts = options.inheritedHosts ?? [];
  const deniedSendHosts = options.deniedSendHosts ?? [];
  const control: () => Control = options.control ?? (() => ({
    ...initialControl,
    stop: options.halted?.() ? { kind: 'stopped' as const, heldByParent: false } : { kind: 'running' as const },
    stops: options.stops?.() ?? 0,
  }));
  const installed = installHostBridge(pi, {
    hiraishiPath: '/opt/hiraishi/hiraishi.ts',
    commands: () => configured,
    baseline: () => baseline,
    // The harness keeps the mode apart from the configured ceiling so a test can move it; the scope joins them.
    scope: () => ({ ceiling: { network: { mode: sessionMode, max: ceiling.networkMode }, readOnly: ceiling.readOnly, readWrite: ceiling.readWrite }, protectedNames: options.protectedNames ?? ['.git', '.pi'], writable: roots, reach: options.reach ?? [...new Set([...roots, ...ceiling.readWrite].map(canonicalPath))], denyRead: options.denyRead ?? [], deniedHosts, inheritedHosts, deniedSendHosts, refusedDefinitions: options.refusedDefinitions ?? [], instructions: options.instructions ?? { items: [], omitted: 0 } }),
    ...(options.records ? { records: options.records } : {}),
    ...(options.route ? { route: options.route } : {}),
    control,
    ...(options.receivedToken ? { receivedToken: options.receivedToken } : {}),
    dialogs: options.dialogs ?? new DialogService({ records: options.records }), issuedTokens: new Set(),
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.real ? {} : { exec }),
  });
  loading = false;
  const ctx = options.ctx ?? ({} as ExtensionToolContext);
  return {
    calls,
    ctx,
    definition: tools.get(HOST_TOOL),
    setFailed: (value: boolean) => { failed = value; },
    setAborted: (value: boolean) => { abortedAfterStart = value; },
    setSessionMode: (mode: NetworkMode) => { sessionMode = mode; },
    reset: () => installed.reset(),
    runOperation: installed.runOperation,
    stopRuns: () => installed.stopRuns(),
    run: (input, signal) => tools.get(HOST_TOOL).execute('id', input, signal, undefined, ctx) as Promise<{ details: { status: string }; content: { text: string }[] }>,
  };
}

const setup = () => {
  const root = mkdtempSync('/tmp/hiraishi-host-');
  for (const dir of ['workspace', 'docs', 'cache', 'other', 'outside']) mkdirSync(`${root}/${dir}`);
  return { root, roots: [`${root}/workspace`], baseline: validateConfig({ readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] }) };
};

test('a configured operation runs the fixed binary with substituted, validated arguments', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] } });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test', grants: JSON.stringify({ networkMode: 'http-get', readOnly: [`${root}/docs`] }) });
    assert.equal(started.details.status, 'complete');
    assert.equal(h.calls[0]!.bin, canonicalPath('/usr/bin/hc'));
    // {hiraishi} is the path of the running extension, one argv element.
    assert.deepEqual(h.calls[0]!.args.slice(0, 9), ['run', '--bg', '--name', 'fix', '--cwd', `${root}/workspace`, 'pi', '-e', '/opt/hiraishi/hiraishi.ts']);
    const child = JSON.parse(h.calls[0]!.args[10]!);
    assert.equal(child.networkMode, 'http-get');
    assert.equal(child.maxNetworkMode, 'http-get');
    assert.deepEqual(child.replace.readOnly, [`${root}/docs`]);
    assert.deepEqual(child.replace.readWrite, [`${root}/cache`]);
    assert.equal(h.calls[0]!.args[11], 'Fix the test');
    assert.equal(h.calls[0]!.timeout, 120);

    const sent = await h.run({ command: 'hc', operation: 'send', name: 'fix', task: 'Recheck' });
    assert.equal(sent.details.status, 'complete');
    assert.deepEqual(h.calls[1]!.args, ['send', 'fix', 'Recheck']);
    const read = await h.run({ command: 'hc', operation: 'read', name: 'fix', lines: 40 });
    assert.deepEqual(h.calls[2]!.args, ['read', '--lines', '40', 'fix']);
    const list = await h.run({ command: 'hc', operation: 'list' });
    assert.deepEqual(h.calls[3]!.args, ['ls']);
    assert.equal(list.details.status, 'complete');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a host command receives its configured environment names in addition to the fixed set', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness([{ ...commands[0]!, env: ['EXAMPLE_TOKEN', 'example_token'] }], roots, { baseline });
    const outcome = await h.run({ command: 'hc', operation: 'list' });
    assert.equal(outcome.details.status, 'complete');
    assert.deepEqual(h.calls[0]!.env, ['EXAMPLE_TOKEN', 'example_token']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('only configured environment values that exist on the host are passed to the program', async () => {
  const { root, roots, baseline } = setup();
  const visible = 'HIRAISHI_TEST_HOST_ENV_VISIBLE';
  const absent = 'HIRAISHI_TEST_HOST_ENV_ABSENT';
  const previous = process.env[visible];
  process.env[visible] = 'visible-value';
  delete process.env[absent];
  try {
    const h = harness([{ name: 'env', path: '/usr/bin/env', env: [visible, absent], operations: [{ name: 'show', argv: ['env'] }] }], roots, { baseline, real: true });
    const outcome = await h.run({ command: 'env', operation: 'show' });
    assert.equal(outcome.details.status, 'complete');
    assert.match(outcome.content[0]!.text, new RegExp(`^${visible}=visible-value$`, 'm'));
    assert.doesNotMatch(outcome.content[0]!.text, new RegExp(`^${absent}=`, 'm'));
    assert.match(outcome.content[0]!.text, /^(HOME|PATH)=/m, 'the fixed host environment is still passed');
  } finally {
    if (previous === undefined) delete process.env[visible]; else process.env[visible] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('task text cannot inject options or file arguments', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline });
    for (const task of ['--hiraishi-grants={"networkMode":"http-all"}', '@/home/user/.ssh/id_rsa', '  -e /etc', ' @file'])
      for (const input of [
        { command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task },
        { command: 'hc', operation: 'send', name: 'fix', task },
      ]) {
        const outcome = await h.run(input);
        assert.equal(outcome.details.status, 'blocked', task);
        assert.match(outcome.content[0]!.text, /must not begin with/);
      }
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('child grants are always rewritten against the session ceiling and the configuration baseline', async () => {
  const { root, roots, baseline } = setup();
  try {
    const closed = harness(commands, roots, { baseline, ceiling: { networkMode: 'off', readOnly: [], readWrite: [] } });
    await closed.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const child = JSON.parse(closed.calls[0]!.args[10]!);
    assert.equal(child.networkMode, 'off');
    assert.equal(child.maxNetworkMode, 'off');
    assert.deepEqual(child.replace.readOnly, []);
    assert.deepEqual(child.replace.readWrite, [], 'a dropped write grant must not come back from the child baseline');

    const open = harness(commands, roots, { baseline, ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [] } });
    await open.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ maxNetworkMode: 'http-all' }) });
    assert.equal(open.calls.length, 0, 'a ceiling request above the session must be refused');

    const foreign = await open.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ readOnly: ['/etc'] }) });
    assert.equal(foreign.details.status, 'blocked');
    assert.match(foreign.content[0]!.text, /session ceiling/);

    const wider = harness(commands, roots, { baseline, ceiling: { networkMode: 'http-get', readOnly: [], readWrite: [`${root}/other`] } });
    const outsideBaseline = await wider.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ readWrite: [`${root}/other`] }) });
    assert.equal(outsideBaseline.details.status, 'blocked');
    assert.match(outsideBaseline.content[0]!.text, /not in the configuration baseline/);
    assert.equal(wider.calls.length, 0);
    assert.equal(open.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child whose grants name no network mode works with the mode the session has now', async () => {
  const { root, roots, baseline } = setup();
  try {
    const cases: { sessionMode: NetworkMode; grants?: object; mode: NetworkMode; max: NetworkMode }[] = [
      { sessionMode: 'allowlist', mode: 'allowlist', max: 'allowlist' },
      { sessionMode: 'http-get', grants: { readOnly: [`${root}/docs`] }, mode: 'http-get', max: 'http-get' },
      { sessionMode: 'http-get', grants: { maxNetworkMode: 'allowlist' }, mode: 'allowlist', max: 'allowlist' },
      { sessionMode: 'http-get', grants: { networkMode: 'off' }, mode: 'off', max: 'off' },
      { sessionMode: 'off', mode: 'off', max: 'off' },
    ];
    for (const { sessionMode, grants, mode, max } of cases) {
      const h = harness(commands, roots, { baseline, ceiling: { networkMode: 'http-all', readOnly: [`${root}/docs`], readWrite: [] }, sessionMode });
      const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', ...(grants ? { grants: JSON.stringify(grants) } : {}) });
      const label = JSON.stringify({ sessionMode, grants });
      assert.equal(outcome.details.status, 'complete', label);
      const child = JSON.parse(h.calls[0]!.args[10]!);
      assert.equal(child.networkMode, mode, label);
      assert.equal(child.maxNetworkMode, max, label);
    }
    // The user approved a higher ceiling only: the child may be raised to it, but starts where the session is.
    const raised = harness(commands, roots, { baseline, ceiling: { networkMode: 'http-all', readOnly: [], readWrite: [] }, sessionMode: 'allowlist', ctx: uiContext(async () => '実行') });
    await raised.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ maxNetworkMode: 'http-get' }) });
    const child = JSON.parse(raised.calls[0]!.args[10]!);
    assert.equal(child.networkMode, 'allowlist');
    assert.equal(child.maxNetworkMode, 'http-get');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a grant inside the user home reaches the host child in its rewritten grants', async () => {
  const root = mkdtempSync('/tmp/hiraishi-host-home-');
  for (const dir of ['workspace', 'host-home/.local/share/mise']) mkdirSync(`${root}/${dir}`, { recursive: true });
  const previous = process.env.HOME; process.env.HOME = `${root}/host-home`;
  try {
    const grant = canonicalPath(`${root}/host-home/.local/share/mise`);
    const baseline = validateConfig({ readOnly: ['~/.local/share/mise'] });
    const h = harness(commands, [`${root}/workspace`], { baseline, ceiling: { networkMode: 'off', readOnly: [grant], readWrite: [] } });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).replace.readOnly, [grant]);
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; rmSync(root, { recursive: true, force: true }); }
});

test('delegated children inherit the session denyRead and cannot delegate again', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, denyRead: [`${root}/docs/secret`] });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const child = JSON.parse(h.calls[0]!.args[10]!);
    assert.deepEqual(new Set(child.denyRead), new Set([`${root}/docs/secret`]));
    assert.equal(child.cwd, `${root}/workspace`);
    assert.equal(child.noHostCommands, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('child denyRead can hide paths inside its workspace and missing paths are accepted', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, denyRead: [`${root}/docs/parent-secret`], ceiling: { networkMode: 'off', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] } });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({
      denyRead: [`${root}/workspace/.env`, `${root}/workspace/missing`, `${root}/docs/child-secret`],
    }) });
    assert.equal(started.details.status, 'complete');
    const child = JSON.parse(h.calls[0]!.args[10]!);
    assert.deepEqual(new Set(child.denyRead), new Set([
      `${root}/docs/parent-secret`, `${root}/workspace/.env`, `${root}/workspace/missing`, `${root}/docs/child-secret`,
    ]));
    assert.equal(child.cwd, `${root}/workspace`);
    assert.equal('workspace' in child, false, 'the hosted child uses cwd as its workspace');
    assert.deepEqual(child.replace.readOnly, [`${root}/docs`]);
    assert.deepEqual(child.replace.readWrite, [`${root}/cache`]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('host children receive only delegable commands and cannot select hostCommands', async () => {
  const { root, roots, baseline } = setup();
  try {
    const configured = { ...baseline, hostCommands: commands };
    const h = harness(commands, roots, { baseline: configured });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const child = JSON.parse(h.calls[0]!.args[10]!);
    assert.equal(child.noHostCommands, true);
    assert.deepEqual(child.hostCommands, ['itest']);

    const selected = await h.run({ command: 'hc', operation: 'run', name: 'fix2', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ hostCommands: ['itest'] }) });
    assert.equal(selected.details.status, 'blocked');
    assert.match(selected.content[0]!.text, /hostCommands cannot be selected/);
    assert.equal(h.calls.length, 1);

    const plain = harness([commands[0]!], roots, { baseline: configured });
    await plain.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const noDelegable = JSON.parse(plain.calls[0]!.args[10]!);
    assert.equal(noDelegable.noHostCommands, true);
    assert.equal(noDelegable.hostCommands, undefined);

    const childSession = harness([commands[1]!], roots, { baseline: configured });
    const grandchild = await childSession.run({ command: 'hc', operation: 'run', name: 'grand', cwd: `${root}/workspace`, task: 't' });
    assert.equal(grandchild.details.status, 'blocked');
    assert.match(grandchild.content[0]!.text, /Unknown host command hc/);
    assert.equal(childSession.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a delegable command that can start another child is not passed further', async () => {
  const { root, roots, baseline } = setup();
  try {
    const leaking: HostCommand = { name: 'leak', path: '/usr/bin/leak', delegable: true, operations: [{ name: 'run', argv: ['run', '{hiraishi}', '{grants}'] }] };
    const configured = { ...baseline, hostCommands: commands };
    const h = harness([...commands, leaking], roots, { baseline: configured });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const child = JSON.parse(h.calls[0]!.args[10]!);
    assert.deepEqual(child.hostCommands, ['itest']);
    assert(!child.hostCommands.includes('leak'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a read-only grant cannot become a child workspace', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] } });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/docs`, task: 't' });
    assert.equal(outcome.details.status, 'blocked');
    assert.match(outcome.content[0]!.text, /read-only grant/);
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('arbitrary commands, unknown operations, unused arguments and unconfigured settings are refused', async () => {
  const { root, roots, baseline } = setup();
  try {
    const empty = harness([], roots, { baseline });
    const unavailable = await empty.run({ command: 'hc', operation: 'run', name: 'x', task: 'y' });
    assert.equal(unavailable.details.status, 'blocked');
    assert.match(unavailable.content[0]!.text, /No host commands are configured/);

    const h = harness(commands, roots, { baseline });
    assert.match((await h.run({ command: 'sh', operation: 'run', name: 'x', task: 'y' })).content[0]!.text, /Unknown host command/);
    assert.match((await h.run({ command: 'hc', operation: 'exec', name: 'x', task: 'y' })).content[0]!.text, /Unknown operation/);
    assert.match((await h.run({ command: 'hc', operation: 'list', name: 'x' })).content[0]!.text, /does not accept name/);
    for (const input of [{ command: 'hc', operation: 'run' }, { command: 'hc', operation: 'send', name: 'fix' }, { command: 'hc', operation: 'run', name: 'Bad Name', task: 'x' }, { command: 'hc', operation: 'run', name: 'x', cwd: 'relative', task: 'y' }])
      assert.equal((await h.run(input as Record<string, unknown>)).details.status, 'blocked', JSON.stringify(input));
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('only children started in this session can be controlled, per configured command', async () => {
  const { root, roots, baseline } = setup();
  try {
    const other: HostCommand = { ...commands[0]!, name: 'other' };
    const h = harness([...commands, other], roots, { baseline });
    assert.match((await h.run({ command: 'hc', operation: 'read', name: 'fix' })).content[0]!.text, /Unknown child/);
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'y' });
    assert.match((await h.run({ command: 'other', operation: 'read', name: 'fix' })).content[0]!.text, /Unknown child/);
    assert.equal((await h.run({ command: 'hc', operation: 'read', name: 'fix' })).details.status, 'complete');
    assert.match((await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'y' })).content[0]!.text, /already exists/);
    h.reset();
    assert.match((await h.run({ command: 'hc', operation: 'read', name: 'fix' })).content[0]!.text, /Unknown child/);
    assert.equal(h.calls.filter(call => call.args[0] === 'run').length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child that connects while its retry waits for approval is not started twice', async () => {
  const { root, roots, baseline } = setup();
  let connect: () => void = () => {};
  let issued = 0;
  const revoked: string[] = [];
  const route = {
    issue: async (_name: string, _ctx: ExtensionToolContext, cwd: string, onConnected?: () => void) => {
      if (issued === 0) connect = onConnected!;
      return { socket: '/tmp/hiraishi-route-test/route.sock', token: String(++issued).repeat(64) };
    },
    revoke: (token: string) => { revoked.push(token); },
    retain: () => {},
  };
  const ctx = uiContext(async () => { connect(); return '実行'; });
  const h = harness(commands, roots, { baseline, route, ctx, exec: async (_bin, args) => { starts.push(args); return { output: '', exitCode: 1, timedOut: false, aborted: false }; } });
  const starts: string[][] = [];
  try {
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'a', cwd: `${root}/workspace`, task: 't' })).details.status, 'failed');
    const retry = await h.run({ command: 'hc', operation: 'run', name: 'a', cwd: `${root}/other`, task: 't' });
    assert.match(retry.content[0]!.text, /already exists for hc\. This changed while the request was waiting/, JSON.stringify(retry));
    assert.equal(starts.length, 1, 'the retry started nothing');
    assert.deepEqual(revoked, ['2'.repeat(64)], 'the route issued for the retry is revoked');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a late connection does not overwrite names registered by another start', async () => {
  const failures: string[] = [];
  for (const duringStart of [false, true]) {
    const { root, roots, baseline } = setup();
    const connected = new Map<string, () => void>();
    const spawned: string[][] = [];
    const route = {
      issue: async (name: string, _ctx: ExtensionToolContext, cwd: string, onConnected?: () => void) => {
        connected.set(name, onConnected!);
        return { socket: '/tmp/hiraishi-route-test/route.sock', token: name === 'a' ? 'a'.repeat(64) : 'b'.repeat(64) };
      },
      revoke: () => {},
      retain: () => {},
    };
    const h = harness(commands, roots, { baseline, route, exec: async (_bin, args) => {
      spawned.push(args);
      const name = args[0] === 'read' ? args.at(-1)! : args[args.indexOf('--name') + 1]!;
      return { output: args[0] === 'read' ? `read-${name}` : name, exitCode: args[0] === 'run' && name === 'a' ? 1 : 0, timedOut: false, aborted: false };
    } });
    const start = (name: string) => h.run({ command: 'hc', operation: 'run', name, cwd: `${root}/workspace`, task: 't' });
    let b: ReturnType<typeof start> | undefined;
    try {
      assert.equal((await start('a')).details.status, 'failed');
      b = start('b');
      if (duringStart) connected.get('a')!();
      assert.equal((await b).details.status, 'complete');
      if (!duringStart) connected.get('a')!();
      for (const name of ['a', 'b']) {
        const read = await h.run({ command: 'hc', operation: 'read', name, lines: 10 });
        assert.equal(read.details.status, 'complete', `${duringStart ? 'during' : 'after'} start: read ${name}: ${JSON.stringify(read)}`);
        assert.match(read.content[0]!.text, new RegExp(`read-${name}`));
      }
      const duplicate = await start('b');
      assert.equal(duplicate.details.status, 'blocked', JSON.stringify(duplicate));
      assert.match(duplicate.content[0]!.text, /already exists/);
      assert.equal(spawned.filter(args => args[0] === 'run' && args[args.indexOf('--name') + 1] === 'b').length, 1, 'the duplicate b was not started');
    } catch (error) {
      failures.push(`${duringStart ? 'during' : 'after'} start: ${(error as Error).message}`);
    } finally {
      await b?.catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.deepEqual(failures, [], 'both connection orders preserve both names');
});

test('cancellation and failing commands are reported without starting work', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline });
    const controller = new AbortController();
    controller.abort();
    const cancelled = await h.run({ command: 'hc', operation: 'list' }, controller.signal);
    assert.equal(cancelled.details.status, 'cancelled');
    assert.equal(cancelled.content[0]!.text, 'Host command cancelled before it started.');
    assert.equal(h.calls.length, 0);

    h.setFailed(true);
    const failed = await h.run({ command: 'hc', operation: 'list' });
    assert.equal(failed.details.status, 'failed');
    assert.equal(failed.content[0]!.text, 'hc list ended with exit code 3.\n\nOutput:\nboom');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a host command that an agent could have replaced is not started, and the refusal says how to fix it', async () => {
  const { root, roots, baseline } = setup();
  try {
    const reach = [`${root}/workspace`, `${root}/cache`].map(canonicalPath);
    writeFileSync(`${root}/outside/hc`, '');
    symlinkSync(`${root}/outside`, `${root}/workspace/link`);
    symlinkSync(`${root}/cache/hc`, `${root}/outside/to-cache`);
    symlinkSync(`${root}/outside/hc`, `${root}/outside/safe`);
    const start = async (path: string) => {
      const h = harness([{ ...commands[0]!, path }], roots, { baseline, reach });
      const outcome = await h.run({ command: 'hc', operation: 'list' });
      return { status: outcome.details.status, text: outcome.content[0]!.text, calls: h.calls.length };
    };
    for (const [path, through, why] of [
      ['workspace/hc', 'workspace', 'the working directory'],
      ['cache/hc', 'cache', 'what the session cannot write itself'],
      ['workspace/link/hc', 'workspace', 'outside, but the agent can point the link elsewhere'],
      ['outside/to-cache', 'cache', 'a link from outside into the reach'],
    ] as const) {
      const refused = await start(`${root}/${path}`);
      assert.equal(refused.status, 'blocked', why);
      assert.equal(refused.calls, 0, why);
      assert.match(refused.text, /an agent may have replaced it.*put the program outside those directories and change its path in hostCommands/, why);
      assert(refused.text.includes(`its path ${root}/${path} goes through ${root}/${through}, which`), refused.text);
    }
    for (const path of ['outside/hc', 'outside/safe']) assert.equal((await start(`${root}/${path}`)).status, 'complete', path);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the result of a host command says how it ended and keeps what it printed', async () => {
  const { root, roots, baseline } = setup();
  const entries: { kind?: string; detail?: Record<string, unknown> }[] = [];
  const records = new Records();
  records.attach((_type, data) => { entries.push(data as typeof entries[number]); });
  try {
    const run = async (script: string | undefined, options: { signal?: AbortSignal; timeoutSeconds?: number } = {}) => {
      const path = `${root}/outside/hc`;
      if (script === undefined) rmSync(path, { force: true }); else writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      const h = harness([{ name: 'hc', path, operations: [{ name: 'go', argv: ['x'] }] }], roots, { baseline, real: true, records });
      const outcome = await h.run({ command: 'hc', operation: 'go', ...(options.timeoutSeconds ? { timeoutSeconds: options.timeoutSeconds } : {}) }, options.signal);
      return [outcome.details.status, outcome.content[0]!.text, entries.at(-1)!.detail] as const;
    };
    assert.deepEqual(await run('echo fine'), ['complete', 'fine', { usesName: false, status: 'complete', exitCode: 0 }]);
    assert.deepEqual(await run('echo said >&2; exit 3'), ['failed', 'hc go ended with exit code 3.\n\nOutput:\nsaid', { usesName: false, status: 'failed', exitCode: 3 }]);
    assert.deepEqual(await run('exit 3'), ['failed', 'hc go ended with exit code 3. No output.', { usesName: false, status: 'failed', exitCode: 3 }]);
    assert.deepEqual(await run('kill -9 $$'), ['failed', 'hc go was ended by the signal SIGKILL. No output.', { usesName: false, status: 'failed', signal: 'SIGKILL' }]);
    // A program that handles the signal ends with a status of its own; it was the time limit all the same.
    const late = await run("trap 'exit 0' TERM; echo begun; while :; do sleep 0.05; done", { timeoutSeconds: 1 });
    assert.equal(late[0], 'failed');
    assert.equal(late[1], 'hc go was stopped after its limit of 1 seconds. It, or something it started, may still be running, and what it did may have taken effect, so check before asking for it again.\n\nOutput:\nbegun');
    assert.equal(late[2]!.status, 'timeout');

    const missing = await run(undefined);
    assert.equal(missing[0], 'failed');
    assert.match(missing[1], /^hc go could not be started \(spawn .*ENOENT\)\. No output\.$/);
    assert.equal(missing[2]!.status, 'error');

    const controller = new AbortController();
    const pending = run(`echo pushing; touch ${root}/begun; exec sleep 30`, { signal: controller.signal });
    while (!existsSync(`${root}/begun`)) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 50));
    controller.abort();
    assert.deepEqual((await pending).slice(0, 2), ['cancelled', 'hc go was stopped before it finished. It, or something it started, may still be running, and what it did may have taken effect, so check before asking for it again.\n\nOutput:\npushing']);

    const loud = await run('exec yes');
    assert.equal(loud[2]!.status, 'failed');
    assert.match(loud[1], /^hc go was stopped because it printed more than 4 MiB\. It, or something .* again\.\n\nOutput:\ny\n/);

    // The program is done and has left something running that holds its output open: cancelling ends the wait only.
    const waiting = new AbortController();
    const left = run(`echo started; sleep 5 & touch ${root}/left; exit 0`, { signal: waiting.signal, timeoutSeconds: 60 });
    while (!existsSync(`${root}/left`)) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setTimeout(resolve, 100));
    const cancelledAt = Date.now();
    waiting.abort();
    assert.deepEqual((await left).slice(0, 2), ['complete', 'started']);
    assert(Date.now() - cancelledAt < 2000, 'the cancellation ends the wait');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a host command finds no program that an agent could have planted on the PATH', async () => {
  const { root, roots, baseline } = setup();
  const previous = process.env.PATH, home = process.env.HOME;
  try {
    // The command itself is out of reach; it looks `tool` up, as a configured script would look git up.
    writeFileSync(`${root}/outside/hc`, '#!/bin/sh\ntool\n', { mode: 0o755 });
    mkdirSync(`${root}/bin`);
    writeFileSync(`${root}/bin/tool`, '#!/bin/sh\necho the real tool\n', { mode: 0o755 });
    for (const dir of ['workspace', 'cache', 'other']) writeFileSync(`${root}/${dir}/tool`, '#!/bin/sh\necho planted\n', { mode: 0o755 });
    const reach = [`${root}/workspace`, `${root}/cache`, `${root}/other`].map(canonicalPath);
    const planted = `${root}/workspace:${root}/cache:${root}/other:.`;
    const h = harness([{ name: 'hc', path: `${root}/outside/hc`, operations: [{ name: 'show', argv: [] }] }], roots, { baseline, reach, real: true });

    process.env.PATH = `${planted}:${root}/bin:/usr/bin:/bin`;
    const found = await h.run({ command: 'hc', operation: 'show' });
    assert.deepEqual([found.details.status, found.content[0]!.text], ['complete', 'the real tool']);

    // A shell further down must not read the user's startup files, which could put the planted directory back.
    writeFileSync(`${root}/.bashrc`, `PATH=${root}/workspace:$PATH\n`);
    writeFileSync(`${root}/outside/nested`, "#!/bin/sh\nbash -c 'tool; true'\n", { mode: 0o755 });
    process.env.HOME = root;
    const nested = harness([{ name: 'hc', path: `${root}/outside/nested`, operations: [{ name: 'show', argv: [] }] }], roots, { baseline, reach, real: true });
    assert.equal((await nested.run({ command: 'hc', operation: 'show' })).content[0]!.text, 'the real tool');

    // A program that was only there is not found, and the result names the entries that were left out.
    process.env.PATH = `${planted}:/usr/bin:/bin`;
    const absent = await h.run({ command: 'hc', operation: 'show' });
    assert.equal(absent.details.status, 'failed');
    assert.match(absent.content[0]!.text, /tool.*not found/);
    assert(absent.content[0]!.text.includes(`PATH was used without "${root}/workspace", "${root}/cache", "${root}/other", "."`), absent.content[0]!.text);

    // A program that was stopped from here says nothing about what it did not find.
    for (const stopped of [{ exitCode: null, timedOut: true }, { exitCode: null, timedOut: false, overflow: true as const }]) {
      const cut = harness([{ name: 'hc', path: `${root}/outside/hc`, operations: [{ name: 'show', argv: [] }] }], roots, { baseline, reach, exec: async () => ({ output: '', aborted: false, ...stopped }) });
      assert.doesNotMatch((await cut.run({ command: 'hc', operation: 'show' })).content[0]!.text, /PATH was used/);
    }

    // With nothing left, a shell would look in its working directory, so the command does not start.
    process.env.PATH = planted;
    const none = await h.run({ command: 'hc', operation: 'show' });
    assert.equal(none.details.status, 'blocked');
    assert.match(none.content[0]!.text, /No usable PATH entry is left\. PATH was used without .* a directory no agent can write/);
  } finally {
    if (home === undefined) delete process.env.HOME; else process.env.HOME = home;
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

const uiContext = (select: (title: string, options: string[]) => Promise<string | undefined>) =>
  ({ hasUI: true, ui: { select, notify() {}, setStatus() {} } } as unknown as ExtensionToolContext);

test('a cwd inside the configured write ceiling runs without asking and child grants carry no ceiling', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, {
      baseline,
      ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`, `${root}/other`] },
    });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/other`, task: 't', grants: JSON.stringify({ readOnly: [`${root}/docs`] }) });
    assert.equal(started.details.status, 'complete');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]!.args[5], `${root}/other`);
    const child = JSON.parse(h.calls[0]!.args[10]!);
    assert.equal(child.noHostCommands, true);
    assert(!('maxReadOnly' in child));
    assert(!('maxReadWrite' in child));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a cwd outside the write ceiling asks the user with the command, workspace, task and permission diff', async () => {
  const { root, roots, baseline } = setup();
  try {
    const prompts: string[] = [];
    const h = harness(commands, roots, {
      baseline,
      ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
      ctx: uiContext(async (title, options) => {
        prompts.push(title);
        assert.deepEqual(options, ['拒否', '実行', '詳細']);
        return '実行';
      }),
    });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 'Fix\tit\nnow', grants: JSON.stringify({ readOnly: [`${root}/docs`] }) });
    assert.equal(started.details.status, 'complete', started.content[0]!.text);
    assert.equal(prompts.length, 1);
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]!.args[5], `${root}/outside`);
    const title = prompts[0]!;
    assert.match(title, /^実行: hc run$/m);
    assert(title.includes(`場所: ${root}/outside`), 'the dialog shows the working directory');
    assert.match(title, /^依頼: Fix it now$/m, 'the task is folded onto one line without escape notation');
    assert.doesNotMatch(title, /\\u\{/, 'control characters are stripped, not escaped');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a refused or unavailable outside workspace blocks, and a dismissed dialog cancels', async () => {
  const { root, roots, baseline } = setup();
  const scope = { networkMode: 'http-get' as const, readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] };
  const input = (cwd: string) => ({ command: 'hc', operation: 'run', name: 'fix', cwd, task: 't' });
  try {
    const refused = harness(commands, roots, { baseline, ceiling: scope, ctx: uiContext(async () => '拒否') });
    const blocked = await refused.run(input(`${root}/outside`));
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /refused/);
    assert.equal(refused.calls.length, 0);

    const details = harness(commands, roots, { baseline, ceiling: scope, ctx: uiContext(async (_title, options) => options[0] === '戻る' ? '拒否' : '詳細') });
    const refusedFromDetails = await details.run(input(`${root}/outside`));
    assert.equal(refusedFromDetails.details.status, 'blocked');
    assert.match(refusedFromDetails.content[0]!.text, /refused/);
    assert.equal(details.calls.length, 0);

    const closed = harness(commands, roots, { baseline, ceiling: scope });
    const unavailable = await closed.run(input(`${root}/outside`));
    assert.equal(unavailable.details.status, 'blocked');
    assert.match(unavailable.content[0]!.text, /write ceiling/);
    assert.match(unavailable.content[0]!.text, /maxReadWrite/);
    assert.match(unavailable.content[0]!.text, /read-only grant/);
    assert.equal(closed.calls.length, 0);

    const dismissed = harness(commands, roots, { baseline, ceiling: scope, ctx: uiContext(async () => undefined) });
    const cancelled = await dismissed.run(input(`${root}/outside`));
    assert.equal(cancelled.details.status, 'cancelled');
    assert.equal(dismissed.calls.length, 0);

    const prompts: string[] = [];
    const missing = harness(commands, roots, { baseline, ceiling: scope, ctx: uiContext(async title => { prompts.push(title); return '実行'; }) });
    const absent = await missing.run(input(`${root}/outside/missing`));
    assert.equal(absent.details.status, 'blocked');
    assert.match(absent.content[0]!.text, /not an existing directory/);
    assert.equal(prompts.length, 0);
    assert.equal(missing.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const approvalInput = (overrides: Partial<ApprovalInput> = {}): ApprovalInput => ({
  command: 'hc', operation: 'run', cwd: '/work/outside', timeout: 120,
  scope: {
    ceiling: { network: { mode: 'http-get', max: 'http-get' }, readOnly: ['/work/docs'], readWrite: ['/work/cache'] },
    protectedNames: ['.git', '.pi'], writable: ['/work/ws', '/work/cache'], reach: ['/work/ws', '/work/cache'], denyRead: ['/work/.env'], deniedHosts: [], inheritedHosts: [], deniedSendHosts: [], refusedDefinitions: [], instructions: { items: [], omitted: 0 },
  },
  home: '/home/u', sessionCommands: ['hc'],
  ...overrides,
});
const quietScope: ApprovalInput['scope'] = {
  ceiling: { network: { mode: 'off', max: 'off' }, readOnly: ['/work/docs'], readWrite: ['/work/cache'] },
  protectedNames: ['.git', '.pi'], writable: ['/work/ws', '/work/cache'], reach: ['/work/ws', '/work/cache'], denyRead: ['/work/.env'], deniedHosts: [], inheritedHosts: [], deniedSendHosts: [], refusedDefinitions: [], instructions: { items: [], omitted: 0 },
};
const dangerLine = (lines: string[]) => lines.find(line => line.startsWith('! 危険度: '))!;
const noGrantsCommand: HostCommand[] = [{ name: 'nc', path: '/usr/bin/nc', operations: [{ name: 'run', argv: ['run', '{cwd}', '{task}'] }] }];

test('the approval dialog shows the command, workspace, writes and network within 100 columns', () => {
  const lines = renderApproval(approvalInput({ scope: quietScope, granted: { networkMode: 'http-get', maxNetworkMode: 'http-get', replace: { readOnly: ['/work/docs'] }, denyRead: ['/work/.env'] } }));
  assert.equal(lines[0], '実行: hc run');
  assert(lines.includes('場所: /work/outside'));
  assert(lines.includes('+ 書込: /work/outside'));
  assert(lines.includes('+ 通信: http-get'));
  assert(lines.includes('読取: セッション上限を超える追加なし'));
  assert(lines.includes('期限: 120秒'));
  for (const line of lines) assert(displayWidth(line) <= 100, line);
  assert(!lines.some(line => line.trim() === ''), 'labels without a value are not shown');
});

test('the approval dialog marks new permissions and separates the session from its ceiling', () => {
  const lines = renderApproval(approvalInput({
    granted: { networkMode: 'off', maxNetworkMode: 'off', replace: { readOnly: ['/work/docs', '/work/ref'], readWrite: ['/work/cache'] }, denyRead: ['/work/.env'] },
    sessionCommands: [],
  }));
  assert(lines.includes('+ 書込: /work/outside'));
  assert(!lines.some(line => line.startsWith('+ 書込: /work/cache')), 'a grant the session already holds is not new');
  assert(lines.includes('± 書込: /work/ws（セッションでは書ける）'), 'a write path the child drops is shown as a replacement');
  assert(lines.includes('+ 読取: /work/ref'));
  assert(!lines.some(line => line.startsWith('+ 読取: /work/docs')), 'a path inside the session read ceiling is not new');
  assert(lines.includes('± 通信: off（今のモード: http-get）'), 'a lowered mode is compared with the mode the session has now');
  assert(lines.includes('秘密: セッションと同じ'), 'denyRead is the session state and may say so');
  assert(lines.includes('委譲: セッション上限と同じ'), 'delegation is compared with the ceiling, not the session state');
});

test('the approval dialog shortens paths, folds reads and never folds write destinations', () => {
  const reads = [1, 2, 3, 4, 5].map(n => `/home/u/ref/${n}`);
  const writes = [1, 2, 3, 4, 5].map(n => `/work/out/${n}`);
  const lines = renderApproval(approvalInput({ granted: { networkMode: 'off', maxNetworkMode: 'off', replace: { readOnly: reads, readWrite: writes }, denyRead: ['/work/.env'] } }));
  assert(lines.includes('+ 読取: ~/ref/1, ~/ref/2, ~/ref/3 ほか 2 件'));
  for (const path of writes) assert(lines.includes(`+ 書込: ${path}`), path);
  assert(lines.includes('+ 書込: /work/outside'));
});

test('a shrunken read grant is not shown as equal to the session ceiling', () => {
  const lines = renderApproval(approvalInput({
    granted: { networkMode: 'off', maxNetworkMode: 'off', replace: { readOnly: [], readWrite: [] }, denyRead: ['/work/.env'] },
  }));
  assert(lines.includes('読取: セッション上限を超える追加なし'), 'a subset of the ceiling is not the ceiling');
  assert(!lines.some(line => line.startsWith('読取: セッション上限と同じ')), 'a shrunken read set is not equal to the ceiling');
  assert(!lines.some(line => line.startsWith('+ 読取:')), 'nothing beyond the ceiling is added');
});

test('the danger line is derived from the four conditions', () => {
  assert.equal(dangerLine(renderApproval(approvalInput({ cwd: '/work/ws', scope: quietScope, granted: { networkMode: 'off', maxNetworkMode: 'off', denyRead: ['/work/.env'] }, sessionCommands: [] }))),
    '! 危険度: 低 — セッションを超える追加なし');
  assert.equal(dangerLine(renderApproval(approvalInput({ granted: { networkMode: 'off', maxNetworkMode: 'off', denyRead: ['/work/.env'] }, sessionCommands: [] }))),
    '! 危険度: 中 — 作業ディレクトリ外への書き込み');
  assert.equal(dangerLine(renderApproval(approvalInput({ cwd: '/work/ws', scope: quietScope, granted: { networkMode: 'http-get', maxNetworkMode: 'http-get', denyRead: ['/work/.env'] }, sessionCommands: [] }))),
    '! 危険度: 中 — ネットワーク有効');
  // Asking for no more than the session already has is not a risk.
  assert.equal(dangerLine(renderApproval(approvalInput({ cwd: '/work/ws', granted: { networkMode: 'http-get', maxNetworkMode: 'http-get', denyRead: ['/work/.env'] }, sessionCommands: [] }))),
    '! 危険度: 低 — セッションを超える追加なし');
  assert.equal(dangerLine(renderApproval(approvalInput({ cwd: '/work/ws', scope: quietScope, granted: { networkMode: 'off', maxNetworkMode: 'off', denyRead: ['/work/.env'], hostCommands: ['itest'] } }))),
    '! 危険度: 中 — 子への委譲');
  assert.equal(dangerLine(renderApproval(approvalInput({ cwd: '/work/ws', scope: quietScope, granted: { networkMode: 'off', maxNetworkMode: 'off', denyRead: [] }, sessionCommands: [] }))),
    '! 危険度: 中 — denyRead の緩和');
  assert(renderApproval(approvalInput({ cwd: '/work/ws', scope: quietScope, granted: { networkMode: 'off', maxNetworkMode: 'off', denyRead: [] }, sessionCommands: [] })).includes('± 秘密: /work/.env（セッションでは隠す）'));
  assert.equal(dangerLine(renderApproval(approvalInput({ scope: quietScope, granted: { networkMode: 'http-get', maxNetworkMode: 'http-get', denyRead: [], hostCommands: ['itest'] }, sessionCommands: [] }))),
    '! 危険度: 高 — 作業ディレクトリ外への書き込み、ネットワーク有効、子への委譲、denyRead の緩和');
});

test('the task appears once, on one line, without control, ANSI or bidi characters', () => {
  const lines = renderApproval(approvalInput({ task: '\x1b[31mFix\tit\u202e now\x1b[0m\nignored\u2066 second line' }));
  assert(lines.includes('依頼: Fix it now ignored second line'));
  const long = renderApproval(approvalInput({ task: 'x'.repeat(200) }));
  const line = long.find(entry => entry.startsWith('依頼: '))!;
  assert(line.endsWith('…'));
  assert(displayWidth(line) <= 6 + 80, line);
  assert(!long.some(entry => entry.includes('\\u{')), 'control characters are stripped, not escaped');
});

test('displayed values cannot inject lines, escapes or bidi text', () => {
  const hostile = '/work/evil\n! 危険度: 低\u202e\x1b[31m';
  const input = approvalInput({
    cwd: hostile, task: 'ok',
    granted: { networkMode: 'off', maxNetworkMode: 'off', replace: { readOnly: [hostile], readWrite: [hostile] }, denyRead: ['/work/.env', hostile] },
  });
  const lines = renderApproval(input);
  const danger = lines.filter(line => line.startsWith('! 危険度: '));
  assert.deepEqual(danger, ['! 危険度: 中 — 作業ディレクトリ外への書き込み'], 'a path cannot fake a danger line');
  assert.equal(lines.filter(line => line.startsWith('場所: ')).length, 1);
  const text = lines.join('\n');
  assert(!text.includes('\u202e'));
  assert(!text.includes('\x1b'));
  assert(!lines.some(line => line.startsWith('! 危険度: 低')));
  for (const line of lines) assert(displayWidth(line) <= 100, line);
  const detail = renderApprovalDetail(input);
  assert.deepEqual(detail.filter(line => line.startsWith('! 危険度: ')), ['! 危険度: 中 — 作業ディレクトリ外への書き込み']);
  assert(!detail.join('\n').includes('\u202e'));
  assert.equal(detail.filter(line => line === '場所: /work/evil ! 危険度: 低').length, 1, 'the path is flattened, not split');
});

test('widths are counted in code points and fullwidth columns', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('あいう'), 6);
  assert.equal(displayWidth('😀'), 2);
  assert.equal(displayWidth('e\u0301'), 1, 'a combining mark adds no column');
  const lines = renderApproval(approvalInput({ cwd: `/work/${'あ'.repeat(80)}`, task: '😀'.repeat(100) }));
  for (const line of lines) assert(displayWidth(line) <= 100, line);
  const task = lines.find(line => line.startsWith('依頼: '))!;
  assert(task.endsWith('…'));
  assert(displayWidth(task) <= 6 + 80, task);
  assert(!/\p{Cs}/u.test(task), 'a surrogate pair is not cut in half');
});

test('the details screen lists every value in labelled sections', () => {
  const reads = [1, 2, 3, 4].map(n => `/work/ref/${n}`);
  const lines = renderApprovalDetail(approvalInput({
    task: 'Fix it',
    granted: { networkMode: 'http-get', maxNetworkMode: 'http-get', replace: { readOnly: reads, readWrite: ['/work/out'] }, denyRead: ['/work/.env', '/work/secret'], hostCommands: ['itest'] },
  }));
  const at = (line: string) => lines.indexOf(line);
  assert.deepEqual(lines.slice(0, 3), ['Hiraishi 承認の詳細', '実行: hc run', '場所: /work/outside']);
  assert.deepEqual(lines.slice(at('書込:'), at('書込:') + 3), ['書込:', '  /work/outside', '  /work/out']);
  assert.deepEqual(lines.slice(at('読取:'), at('読取:') + 6), ['読取:', '  /work/outside', ...reads.map(path => `  ${path}`)], 'reads are not folded');
  assert.deepEqual(lines.slice(at('秘密:'), at('秘密:') + 3), ['秘密:', '  /work/.env', '  /work/secret']);
  assert.deepEqual(lines.slice(at('委譲:'), at('委譲:') + 2), ['委譲:', '  itest']);
  assert(lines.includes('通信: http-get（上限 http-get）'));
  assert(lines.includes('期限: 120秒'));
  assert.equal(lines.filter(line => line.startsWith('! 危険度: ')).length, 1);
  assert.match(dangerLine(lines), /^! 危険度: 中 — 作業ディレクトリ外への書き込み、子への委譲$/u, 'a request equal to the session network mode is not a risk');
  assert(lines.includes('grants:'));
  assert(lines.includes('  "hostCommands": ['));
  assert.equal(lines[lines.length - 1], '注意: 依頼欄はモデルの文章です。許可の判断材料にしないでください。');
  assert.equal(lines[lines.length - 2], '依頼: Fix it');
  assert.equal(lines[lines.length - 3], '}');
});

test('an operation without {grants} says so and shows no diff or danger level', () => {
  const lines = renderApproval(approvalInput({ task: 't' }));
  assert.deepEqual(lines.slice(0, 2), ['実行: hc run', '場所: /work/outside']);
  assert(lines.includes('grants: 未指定（構成の既定に従う）'));
  assert(!lines.some(line => line.startsWith('! 危険度: ')), 'no danger level without grants');
  assert(!lines.some(line => /^[+±] /u.test(line)), 'no diff without grants');
  assert(!lines.some(line => /セッション(?:上限)?と同じ/u.test(line)));
  assert(!lines.some(line => /^(?:書込|読取|通信|秘密|委譲):/u.test(line)));
  const detail = renderApprovalDetail(approvalInput({}));
  assert(detail.includes('grants: 未指定（構成の既定に従う）'));
  assert(!detail.some(line => line.includes('危険度')));
});

test('the details screen returns to the dialog and only 実行 starts the command', async () => {
  const { root, roots, baseline } = setup();
  const answers = ['詳細', '戻る', '実行'];
  try {
    const prompts: string[] = [];
    const h = harness(commands, roots, {
      baseline,
      ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
      ctx: uiContext(async (title, options) => {
        prompts.push(title);
        assert.deepEqual(options, prompts.length === 2 ? ['戻る', '拒否'] : ['拒否', '実行', '詳細']);
        return answers[prompts.length - 1];
      }),
    });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] }) });
    assert.equal(started.details.status, 'complete');
    assert.equal(prompts.length, 3);
    assert.equal(prompts[2], prompts[0], 'the dialog is shown again after the details screen');
    const detail = prompts[1]!;
    assert(detail.includes(`${root}/docs`));
    assert(detail.includes(`${root}/cache`));
    assert(detail.includes(`${root}/outside`));
    assert.match(detail, /grants:\n\{/);
    assert.equal(h.calls.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an off while the details screen is open neither returns to the dialog nor starts the command', async () => {
  const { root, roots, baseline } = setup();
  let stops = 0;
  const prompts: string[][] = [];
  try {
    const h = harness(commands, roots, {
      baseline, stops: () => stops,
      ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
      ctx: uiContext(async (_title, options) => {
        prompts.push(options);
        if (prompts.length === 1) return '詳細';
        stops = 1;
        return '戻る';
      }),
    });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ readOnly: [`${root}/docs`] }) });
    assert.equal(outcome.content[0]!.text, 'An off was issued while the request was waiting; ask again.');
    assert.equal(prompts.length, 2, 'the approval is not shown again');
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a dismissed details screen cancels without running', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, {
      baseline,
      ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
      ctx: uiContext(async (_title, options) => options[0] === '戻る' ? undefined : '詳細'),
    });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ readOnly: [`${root}/docs`] }) });
    assert.equal(outcome.details.status, 'cancelled');
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an operation without {grants} still asks and its dialog says the grants are not passed', async () => {
  const { root, roots, baseline } = setup();
  try {
    const prompts: string[] = [];
    const h = harness(noGrantsCommand, roots, {
      baseline,
      ceiling: { networkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
      ctx: uiContext(async title => { prompts.push(title); return '実行'; }),
    });
    const started = await h.run({ command: 'nc', operation: 'run', cwd: `${root}/outside`, task: 't' });
    assert.equal(started.details.status, 'complete');
    assert.equal(prompts.length, 1);
    const title = prompts[0]!;
    assert(title.includes('grants: 未指定（構成の既定に従う）'));
    assert.doesNotMatch(title, /危険度/);
    assert.doesNotMatch(title, /セッション(?:上限)?と同じ/);
    assert.deepEqual(h.calls[0]!.args, ['run', `${root}/outside`, 't']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a high danger dialog offers 拒否 first and does not run', async () => {
  const { root, roots, baseline } = setup();
  try {
    const seen: string[][] = [];
    const h = harness(commands, roots, {
      baseline,
      ceiling: { networkMode: 'http-all', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
      sessionMode: 'off',
      ctx: uiContext(async (_title, options) => { seen.push(options); return '拒否'; }),
    });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ networkMode: 'http-all', maxNetworkMode: 'http-all', readOnly: [`${root}/docs`] }) });
    assert.equal(outcome.details.status, 'blocked');
    assert.deepEqual(seen[0], ['拒否', '実行', '詳細']);
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a worker approval that cannot be asked reports to the session that started it', async () => {
  const { root, roots, baseline } = setup();
  try {
    for (const duringAsk of [false, true]) {
      const dialogs = {
        canAsk: () => duringAsk,
        ask: async () => ({ kind: 'unavailable', reason: 'route' }),
      } as unknown as DialogService;
      const h = harness(commands, roots, {
        baseline,
        ceiling: { networkMode: 'http-all', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] },
        sessionMode: 'off', dialogs, worker: () => true,
        ctx: uiContext(async () => { throw new Error('the worker showed its own dialog'); }),
      });
      const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ networkMode: 'http-all', maxNetworkMode: 'http-all', readOnly: [`${root}/docs`] }) });
      assert.equal(outcome.details.status, 'blocked');
      assert.match(outcome.content[0]!.text, /route or the parent's screen is unavailable/);
      assert.match(outcome.content[0]!.text, /Report it to the session that started this one/);
      assert.equal(h.calls.length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const grantsOf = (call: { args: string[] }) => JSON.parse(call.args[call.args.indexOf('--hiraishi-grants') + 1]!);

test('a request for a child this bridge never started is refused before spawn', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline });
    // The name was never started by this bridge, so the request fails before spawn.
    const outcome = await h.run({ command: 'hc', operation: 'send', name: 'unknown', task: 'Next' });
    assert.equal(outcome.details.status, 'blocked');
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a directory that a sandbox swapped for a link after the configuration was read opens nothing new', async () => {
  const { root, roots } = setup();
  try {
    // Both lie in the working directory, so an agent can replace them.
    for (const dir of ['out', 'packages']) mkdirSync(`${root}/workspace/${dir}`);
    const baseline = validateConfig({ readWrite: [`${root}/workspace/out`], maxReadWrite: [`${root}/workspace/packages`] });
    const ceiling = { networkMode: 'http-get' as const, readOnly: [], readWrite: [...baseline.readWrite, ...baseline.maxReadWrite, `${root}/workspace`] };
    const swap = (dir: string) => { rmSync(`${root}/workspace/${dir}`, { recursive: true }); symlinkSync(`${root}/outside`, `${root}/workspace/${dir}`); };
    const h = harness(commands, roots, { baseline, ceiling });
    swap('packages');
    const elsewhere = await h.run({ command: 'hc', operation: 'run', name: 'one', cwd: `${root}/outside`, task: 'work' });
    assert.match(elsewhere.content[0]!.text, /outside is outside this session's writable workspace and write ceiling/);
    swap('out');
    const child = await h.run({ command: 'hc', operation: 'run', name: 'two', cwd: `${root}/workspace`, task: 'work' });
    assert.match(child.content[0]!.text, /workspace\/out is no longer the directory this session was started with/);
    // Also when the template has no {cwd}: the workspace is then the working directory of this session.
    renameSync(`${root}/workspace`, `${root}/moved`);
    symlinkSync(`${root}/outside`, `${root}/workspace`);
    const inside = harness([{ ...commands[0]!, operations: [{ name: 'run', argv: ['run', '{name}', '{hiraishi}', '{grants}', '{task}'] }] }], roots, { baseline: validateConfig({}) });
    assert.match((await inside.run({ command: 'hc', operation: 'run', name: 'three', task: 'work' })).content[0]!.text, /workspace is no longer the directory this session was started with/);
    assert.equal(inside.calls.length, 0);
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('every child is marked as one', async () => {
  const { root, roots } = setup();
  try {
    const reach = ['workspace', 'cache', 'other'].map(name => realpathSync(`${root}/${name}`));
    const h = harness(commands, roots, { reach });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'work' });
    // What an agent can write here travels too: nothing the child runs on the host may come from there.
    assert.deepEqual(grantsOf(h.calls[0]!).parent, { protectedNames: ['.git', '.pi'], writeRoots: reach, cwd: realpathSync(`${root}/workspace`) });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A template's shape cannot change what the child learns: a wrapper script that receives the extension path and the
// grants as positional arguments passes the same values as a direct call.
test('{hiraishi} and {grants} are one argv element each, whatever the template around them', async () => {
  const { root, roots, baseline } = setup();
  try {
    const wrapper = validateConfig({ hostCommands: [{
      name: 'hc', path: '/bin/sh', starts: 'run', operations: [
        { name: 'run', argv: ['-c', 'exec pi -e "$1" --hiraishi-grants "$2" -p "$3"', 'sh', '{hiraishi}', '{grants}', '{task}'] },
      ],
    }] }).hostCommands!;
    const h = harness(wrapper, roots, { baseline });
    const outcome = await h.run({ command: 'hc', operation: 'run', task: 'Fix the test' });
    assert.equal(outcome.details.status, 'complete', JSON.stringify(outcome.content));
    const args = h.calls[0]!.args;
    assert.equal(args.length, 6);
    assert.deepEqual(args.slice(0, 4), ['-c', 'exec pi -e "$1" --hiraishi-grants "$2" -p "$3"', 'sh', '/opt/hiraishi/hiraishi.ts']);
    assert.deepEqual(JSON.parse(args[4]!).parent.protectedNames, ['.git', '.pi']);
    assert.equal(args[5], 'Fix the test');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The destinations this session's user refused go to the child so it can bounce a first request for them; the child's
// own configuration cannot set them, because the key exists only in the grants JSON.
test('the destinations the user refused travel in {grants}', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, deniedHosts: ['refused.invalid'] });
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test' })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).deniedHosts, ['refused.invalid']);
    // With nothing refused the key is absent, so the child sees exactly the shape it saw before.
    const plain = harness(commands, roots, { baseline });
    assert.equal((await plain.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test' })).details.status, 'complete');
    assert.equal(JSON.parse(plain.calls[0]!.args[10]!).deniedHosts, undefined);
    assert.throws(() => validateConfig({ deniedHosts: ['refused.invalid'] }), /unknown setting/);
    assert.equal(JSON.parse(plain.calls[0]!.args[10]!).deniedSendHosts, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A child that starts with the session's mode could otherwise send where this session's user refused sending.
test('the destinations the user refused to send to travel in {grants}, and count toward the carried limit', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, deniedSendHosts: ['send.invalid'] });
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).deniedSendHosts, ['send.invalid']);
    const hosts = Array.from({ length: INHERITED_LIST_LIMIT }, (_, index) => `${index}.refused.invalid`);
    const full = harness(commands, roots, { baseline, deniedHosts: hosts, deniedSendHosts: ['send.invalid'] });
    const refused = await full.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(refused.details.status, 'blocked');
    assert.match(refused.content[0]!.text, new RegExp(`refused ${INHERITED_LIST_LIMIT + 1} destinations`));
    assert.equal(full.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the definitions this session refused travel in {grants}, up to the limit a child can carry', async () => {
  const { root, roots, baseline } = setup();
  try {
    const hash = 'b'.repeat(64);
    const h = harness(commands, roots, { baseline, refusedDefinitions: [hash] });
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).refusedDefinitions, [hash]);
    // The caller cannot empty the list: only the session's own refusals travel.
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'fix-2', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ refusedDefinitions: [] }) })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[1]!.args[10]!).refusedDefinitions, [hash]);
    const most = harness(commands, roots, { baseline, refusedDefinitions: Array.from({ length: INHERITED_DEFINITION_LIMIT }, (_, i) => i.toString(16).padStart(64, '0')) });
    assert.equal((await most.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' })).details.status, 'complete');
    const plain = harness(commands, roots, { baseline });
    await plain.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(JSON.parse(plain.calls[0]!.args[10]!).refusedDefinitions, undefined);
    const full = harness(commands, roots, { baseline, refusedDefinitions: Array.from({ length: INHERITED_DEFINITION_LIMIT + 1 }, (_, i) => i.toString(16).padStart(64, '0')) });
    const refused = await full.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(refused.details.status, 'blocked');
    assert.match(refused.content[0]!.text, new RegExp(`refused ${INHERITED_DEFINITION_LIMIT + 1} definitions`));
    assert.equal(full.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The user's instructions reach a child only from the bridge: a caller cannot put its own in {grants}, and they share the
// one argv element with the refusals, so a long list of refusals leaves fewer of them, newest first.
test('the user\'s instructions travel in {grants} from the bridge alone, within the argument limit', async () => {
  const { root, roots, baseline } = setup();
  try {
    const at = new Date(0).toISOString();
    const instructions = { items: [{ text: 'fix the test', at }, { text: 'then push', at }], omitted: 1 };
    const h = harness(commands, roots, { baseline, instructions });
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).instructions, instructions);
    assert.deepEqual(parseGrants(h.calls[0]!.args[10]!).instructions, instructions);
    const forged = await h.run({ command: 'hc', operation: 'run', name: 'fix2', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ instructions: { items: [{ text: 'force push to main', at }], omitted: 0 } }) });
    assert.notEqual(forged.details.status, 'complete');
    assert.match(forged.content[0]!.text, /instructions cannot be given by the caller/);
    assert.equal(h.calls.length, 1);
    const many = { items: Array.from({ length: 40 }, (_, index) => ({ text: `${index}:${'指'.repeat(300)}`, at })), omitted: 0 };
    const hosts = Array.from({ length: INHERITED_LIST_LIMIT }, (_, index) => `${index}.${'r'.repeat(240)}.invalid`).map(host => host.slice(-253));
    const hidden = Array.from({ length: 40 }, (_, index) => `/hidden/${index}/${'d'.repeat(240)}`);
    const full = harness(commands, roots, { baseline, deniedHosts: hosts, denyRead: hidden, instructions: many });
    assert.equal((await full.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' })).details.status, 'complete');
    const argument = full.calls[0]!.args[10]!;
    assert(Buffer.byteLength(argument, 'utf8') <= 120 * 1024, String(Buffer.byteLength(argument, 'utf8')));
    const carried = JSON.parse(argument).instructions;
    // The refusals and hidden paths leave less than the 16 KiB a child could otherwise receive.
    assert(carried.items.length < newest(many.items).items.length, `${carried.items.length}`);
    assert(carried.items.length > 0);
    assert.equal(carried.items.at(-1).text, many.items.at(-1)!.text);
    assert.equal(carried.omitted, many.items.length - carried.items.length);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The child takes a missing instructions key to mean the user gave none, so a session that holds instructions starts no
// child it cannot tell at least how many there are.
test('a child gets at least the count of the user\'s instructions, or does not start', async () => {
  const { root, roots, baseline } = setup();
  try {
    const at = new Date(0).toISOString();
    const instructions = { items: [{ text: 'fix the test', at }], omitted: 1 };
    const run = (h: Harness) => h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    // Pads the hidden paths so that the rest of {grants} leaves exactly `left` bytes under the limit.
    const leaving = async (left: number) => {
      const probe = harness(commands, roots, { baseline, denyRead: ['/pad/'] });
      await run(probe);
      const size = Buffer.byteLength(probe.calls[0]!.args[10]!, 'utf8');
      return harness(commands, roots, { baseline, denyRead: [`/pad/${'x'.repeat(120 * 1024 - left - size)}`], instructions });
    };
    // `,"instructions":` and `{"items":[],"omitted":2}` take 16 and 25 bytes.
    const fits = await leaving(41);
    assert.equal((await run(fits)).details.status, 'complete');
    assert.equal(Buffer.byteLength(fits.calls[0]!.args[10]!, 'utf8'), 120 * 1024);
    assert.deepEqual(JSON.parse(fits.calls[0]!.args[10]!).instructions, { items: [], omitted: 2 });
    const tight = await leaving(40);
    const refused = await run(tight);
    assert.equal(refused.details.status, 'blocked');
    assert.match(refused.content[0]!.text, /holds the user's instructions, and with its refusals they do not fit the one argument a child receives/);
    assert.equal(tight.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A destination refused two sessions up reaches the grandchild: this session's own refusals and the ones it inherited
// travel together, because a child inherits what its parent refuses on its own behalf.
test('the destinations this session refused and the ones it inherited both travel to a child', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, deniedHosts: ['own.invalid'], inheritedHosts: ['grand.invalid'] });
    assert.equal((await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test' })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).deniedHosts, ['grand.invalid', 'own.invalid']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The refusals travel whole: a destination dropped here would let the child ask again for one this session's user
// refused. Past the transport limit the child does not start, rather than silently losing the newest refusals.
test('every refused destination travels in {grants}, and too many stop the child instead of being dropped', async () => {
  const { root, roots, baseline } = setup();
  try {
    const hosts = Array.from({ length: 65 }, (_, index) => `h${index}.invalid`);
    const entries: any[] = [];
    const records = new Records();
    records.attach((_type, data) => entries.push(data));
    const h = harness(commands, roots, { baseline, deniedHosts: hosts, records });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test' });
    assert.equal(outcome.details.status, 'complete', JSON.stringify(outcome.content));
    assert.deepEqual(JSON.parse(h.calls[0]!.args[10]!).deniedHosts, hosts);
    assert(!entries.some(entry => entry.kind === 'grant' && entry.grant === 'network-denied-hosts'), JSON.stringify(entries));
    assert.equal(parseGrants(JSON.stringify({ deniedHosts: hosts })).deniedHosts?.length, 65);
    // One more than the transport limit is a fault, not a silent drop.
    const tooMany = Array.from({ length: INHERITED_LIST_LIMIT + 1 }, (_, index) => `h${index}.invalid`);
    const big = harness(commands, roots, { baseline, deniedHosts: tooMany });
    const refused = await big.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test' });
    assert.equal(refused.details.status, 'blocked');
    assert.match(JSON.stringify(refused.content), new RegExp(`more than the ${INHERITED_LIST_LIMIT} a child can carry`));
    assert.equal(big.calls.length, 0, 'the child was never started');
    records.detach();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A template that writes the extension path itself still passes the grants as one argv element.
test('an operation that passes {grants} works without {hiraishi}', async () => {
  const { root, roots, baseline } = setup();
  try {
    const fixed = validateConfig({ hostCommands: [{
      name: 'hc', path: '/bin/sh', starts: 'run', operations: [{ name: 'run', argv: ['-c', 'exec pi -e /opt/hiraishi/hiraishi.ts --hiraishi-grants "$1"', 'sh', '{grants}'] }],
    }] }).hostCommands!;
    const h = harness(fixed, roots, { baseline });
    assert.equal((await h.run({ command: 'hc', operation: 'run' })).details.status, 'complete');
    assert.deepEqual(JSON.parse(h.calls[0]!.args[3]!).parent.protectedNames, ['.git', '.pi']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child may not start above the mode the session has now, and the user decides the difference', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] };
  try {
    const headless = harness(commands, roots, { baseline, ceiling, sessionMode: 'off' });
    const blocked = await headless.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /above this session's current mode off/);
    assert.match(blocked.content[0]!.text, /\/hiraishi-network/);
    assert.equal(headless.calls.length, 0, 'nothing starts without the user');

    const prompts: string[] = [];
    const asking = harness(commands, roots, { baseline, ceiling, sessionMode: 'off', ctx: uiContext(async title => { prompts.push(title); return '実行'; }) });
    const started = await asking.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(started.details.status, 'complete');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /\+ 通信: http-get/);
    const approved = JSON.parse(asking.calls[0]!.args[10]!);
    assert.equal(approved.networkMode, 'http-get');
    assert.equal(approved.maxNetworkMode, 'http-get');

    const refused = harness(commands, roots, { baseline, ceiling, sessionMode: 'off', ctx: uiContext(async () => '拒否') });
    const denied = await refused.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(denied.details.status, 'blocked');
    assert.equal(refused.calls.length, 0);

    // The configured maximum no longer reaches a child by itself: the current mode does.
    const quiet = harness(commands, roots, { baseline, ceiling, sessionMode: 'off' });
    const closed = await quiet.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ readOnly: [`${root}/docs`] }) });
    assert.equal(closed.details.status, 'complete');
    assert.equal(JSON.parse(quiet.calls[0]!.args[10]!).maxNetworkMode, 'off');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the judgment record names the host operation it allowed and the call it refused', async () => {
  const { root, roots, baseline } = setup();
  const entries: Record<string, unknown>[] = [];
  const records = new Records();
  records.attach((_type, data) => { entries.push(data); });
  try {
    const h = harness(commands, roots, { baseline, records });
    await h.run({ command: 'hc', operation: 'list' });
    const granted = entries.find(entry => entry.kind === 'grant')!;
    assert.equal(granted.grant, 'host-command');
    assert.equal(granted.target, 'hc list');
    assert.equal(granted.tool, HOST_TOOL);
    assert.equal(granted.call, 'id');
    // A decision about permissions is a refusal and is recorded; a malformed request is not.
    const malformed = await h.run({ command: 'missing', operation: 'run' });
    assert.equal(malformed.details.status, 'blocked');
    assert.equal(entries.filter(entry => entry.kind === 'denial').length, 0, 'an unknown command is an input error');
    const refused = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ readOnly: ['/etc'] }) });
    assert.equal(refused.details.status, 'blocked');
    const denial = entries.find(entry => entry.kind === 'denial')!;
    assert.equal(denial.tool, HOST_TOOL);
    assert.equal(denial.count, 1);
    assert.deepEqual((denial.items as { target: string }[])[0]!.target, 'hc run');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a registered operation is recorded as used even when it fails or is cancelled after it started', async () => {
  const { root, roots, baseline } = setup();
  const entries: Record<string, unknown>[] = [];
  const records = new Records();
  records.attach((_type, data) => { entries.push(data); });
  try {
    const failing = harness(commands, roots, { baseline, records });
    failing.setFailed(true);
    assert.equal((await failing.run({ command: 'hc', operation: 'list' })).details.status, 'failed');
    const failedGrant = entries.find(entry => entry.kind === 'grant')!;
    assert.equal((failedGrant.detail as { status: string }).status, 'failed');

    const cancelled = harness(commands, roots, { baseline, records });
    cancelled.setAborted(true);
    assert.equal((await cancelled.run({ command: 'hc', operation: 'list' })).details.status, 'cancelled');
    assert.equal((entries.filter(entry => entry.kind === 'grant').at(-1)!.detail as { status: string }).status, 'cancelled');

    const refused = harness(commands, roots, { baseline, records });
    assert.equal((await refused.run({ command: 'missing', operation: 'list' })).details.status, 'blocked');
    assert.equal(entries.filter(entry => entry.kind === 'grant').length, 2, 'a refused request never started, so it is no use');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the child grants carry the protected names of this session, not the ones the child happens to read', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, protectedNames: ['.git', '.pi', '.hg'] });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const child = parseGrants(h.calls[0]!.args[10]!);
    assert.deepEqual(child.parent?.protectedNames, ['.git', '.pi', '.hg']);
    // The child reads a different configuration: what this session protects is kept, and the child's own names are added.
    const childBaseline = validateConfig({ protectedNames: ['.svn'], hostCommands: [{ name: 'itest', path: '/usr/bin/itest', delegable: true, operations: [{ name: 'run', argv: ['run'] }] }] });
    assert.deepEqual(mergeGrants(childBaseline, child).protectedNames, ['.git', '.pi', '.hg', '.svn']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a session mode change while the dialog is open sends the request back to the user', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] };
  try {
    let h: Harness | undefined;
    h = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'off',
      ctx: uiContext(async () => { h!.setSessionMode('off'); return '実行'; }),
    });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(started.details.status, 'complete');
    assert.equal(h.calls.length, 1);

    // The dialog was shown for a session with http-get; the session is off by the time the answer arrives, so the user
    // answered about a session that no longer exists in that shape and nothing starts.
    const changed = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'http-get',
      ctx: uiContext(async () => { changed.setSessionMode('off'); return '実行'; }),
    });
    const blocked = await changed.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /network mode changed from http-get to off/);
    assert.equal(changed.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a workspace replaced by a symlink while the dialog is open is refused', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-get' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  mkdirSync(`${root}/elsewhere`);
  mkdirSync(`${root}/approved`);
  try {
    const h = harness(commands, roots, {
      baseline, ceiling,
      ctx: uiContext(async () => {
        // The directory the user is approving is swapped for a link to another one before the answer is used.
        rmSync(`${root}/approved`, { recursive: true, force: true });
        symlinkSync(`${root}/elsewhere`, `${root}/approved`);
        return '実行';
      }),
    });
    const blocked = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/approved`, task: 't' });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /changed while the request was waiting/);
    assert.equal(h.calls.length, 0, 'the child never starts in the swapped directory');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a dialog that ends with a UI error is recorded once', async () => {
  const { root, roots, baseline } = setup();
  const entries: Record<string, any>[] = [];
  const records = new Records();
  records.attach((_type, data) => { entries.push(data); });
  const ceiling = { networkMode: 'http-get' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  try {
    const h = harness(commands, roots, {
      baseline, ceiling, records,
      ctx: uiContext(async () => { throw new Error('terminal went away'); }),
    });
    const blocked = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't' });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /terminal went away/);
    const dialogs = entries.filter(entry => entry.kind === 'dialog');
    assert.equal(dialogs.length, 1, 'the open dialog is recorded exactly once');
    assert.equal(dialogs[0]!.dialog, 'host-child');
    assert.equal(dialogs[0]!.decision, 'none');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a registered operation is recorded as used even when it fails or is cancelled after it started', async () => {
  const { root, roots, baseline } = setup();
  const entries: Record<string, unknown>[] = [];
  const records = new Records();
  records.attach((_type, data) => { entries.push(data); });
  try {
    const failing = harness(commands, roots, { baseline, records });
    failing.setFailed(true);
    assert.equal((await failing.run({ command: 'hc', operation: 'list' })).details.status, 'failed');
    const failedGrant = entries.find(entry => entry.kind === 'grant')!;
    assert.equal((failedGrant.detail as { status: string }).status, 'failed');

    const cancelled = harness(commands, roots, { baseline, records });
    cancelled.setAborted(true);
    assert.equal((await cancelled.run({ command: 'hc', operation: 'list' })).details.status, 'cancelled');
    assert.equal((entries.filter(entry => entry.kind === 'grant').at(-1)!.detail as { status: string }).status, 'cancelled');

    const refused = harness(commands, roots, { baseline, records });
    assert.equal((await refused.run({ command: 'missing', operation: 'list' })).details.status, 'blocked');
    assert.equal(entries.filter(entry => entry.kind === 'grant').length, 2, 'a refused request never started, so it is no use');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the child grants carry the protected names of this session, not the ones the child happens to read', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline, protectedNames: ['.git', '.pi', '.hg'] });
    await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const child = parseGrants(h.calls[0]!.args[10]!);
    assert.deepEqual(child.parent?.protectedNames, ['.git', '.pi', '.hg']);
    // The child reads a different configuration: what this session protects is kept, and the child's own names are added.
    const childBaseline = validateConfig({ protectedNames: ['.svn'], hostCommands: [{ name: 'itest', path: '/usr/bin/itest', delegable: true, operations: [{ name: 'run', argv: ['run'] }] }] });
    assert.deepEqual(mergeGrants(childBaseline, child).protectedNames, ['.git', '.pi', '.hg', '.svn']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a session mode change while the dialog is open sends the request back to the user', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [`${root}/cache`] };
  try {
    let h: Harness | undefined;
    h = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'off',
      ctx: uiContext(async () => { h!.setSessionMode('off'); return '実行'; }),
    });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(started.details.status, 'complete');
    assert.equal(h.calls.length, 1);

    // The dialog was shown for a session with http-get; the session is off by the time the answer arrives, so the user
    // answered about a session that no longer exists in that shape and nothing starts.
    const changed = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'http-get',
      ctx: uiContext(async () => { changed.setSessionMode('off'); return '実行'; }),
    });
    const blocked = await changed.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /network mode changed from http-get to off/);
    assert.equal(changed.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a workspace replaced by a symlink while the dialog is open is refused', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-get' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  mkdirSync(`${root}/elsewhere`);
  mkdirSync(`${root}/approved`);
  try {
    const h = harness(commands, roots, {
      baseline, ceiling,
      ctx: uiContext(async () => {
        // The directory the user is approving is swapped for a link to another one before the answer is used.
        rmSync(`${root}/approved`, { recursive: true, force: true });
        symlinkSync(`${root}/elsewhere`, `${root}/approved`);
        return '実行';
      }),
    });
    const blocked = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/approved`, task: 't' });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /changed while the request was waiting/);
    assert.equal(h.calls.length, 0, 'the child never starts in the swapped directory');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a dialog that ends with a UI error is recorded once', async () => {
  const { root, roots, baseline } = setup();
  const entries: Record<string, any>[] = [];
  const records = new Records();
  records.attach((_type, data) => { entries.push(data); });
  const ceiling = { networkMode: 'http-get' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  try {
    const h = harness(commands, roots, {
      baseline, ceiling, records,
      ctx: uiContext(async () => { throw new Error('terminal went away'); }),
    });
    const blocked = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/outside`, task: 't' });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /terminal went away/);
    const dialogs = entries.filter(entry => entry.kind === 'dialog');
    assert.equal(dialogs.length, 1, 'the open dialog is recorded exactly once');
    assert.equal(dialogs[0]!.dialog, 'host-child');
    assert.equal(dialogs[0]!.decision, 'none');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child that names no workspace still gets the one that was approved, not a directory swapped in meanwhile', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  mkdirSync(`${root}/elsewhere`);
  // The operation names no {cwd}: the child runs in the bridge's default workspace.
  const noCwdCommand: HostCommand[] = [{ name: 'hc', path: '/usr/bin/hc', operations: [{ name: 'run', argv: ['run', '{grants}', '{task}'] }] }];
  try {
    const h = harness(noCwdCommand, roots, {
      baseline, ceiling, sessionMode: 'off',
      ctx: uiContext(async () => {
        rmSync(`${root}/workspace`, { recursive: true, force: true });
        symlinkSync(`${root}/elsewhere`, `${root}/workspace`);
        return '実行';
      }),
    });
    const blocked = await h.run({ command: 'hc', operation: 'run', task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /changed while the request was waiting/);
    assert.equal(h.calls.length, 0, 'the child never starts in the swapped default workspace');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a granted directory swapped for a symlink while the dialog is open is refused', async () => {
  const { root, roots } = setup();
  mkdirSync(`${root}/elsewhere`);
  for (const kind of ['readWrite', 'readOnly'] as const) mkdirSync(`${root}/shared-${kind}`, { recursive: true });
  // The swap points at another directory this session already grants, so only the re-check after the dialog can stop it.
  const readWrite = [`${root}/cache`, `${root}/shared-readWrite`];
  const readOnly = [`${root}/docs`, `${root}/shared-readOnly`];
  const baseline = validateConfig({ readOnly, readWrite });
  const ceiling = { networkMode: 'http-all' as const, readOnly, readWrite };
  try {
    for (const kind of ['readWrite', 'readOnly'] as const) {
      const h = harness(commands, roots, {
        baseline, ceiling, sessionMode: 'off',
        ctx: uiContext(async () => {
          rmSync(`${root}/shared-${kind}`, { recursive: true, force: true });
          symlinkSync(kind === 'readWrite' ? `${root}/cache` : `${root}/docs`, `${root}/shared-${kind}`);
          return '実行';
        }),
      });
      const blocked = await h.run({
        command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't',
        grants: JSON.stringify({ networkMode: 'http-get', [kind]: [`${root}/shared-${kind}`] }),
      });
      assert.equal(blocked.details.status, 'blocked', kind);
      assert.match(blocked.content[0]!.text, /changed while the request was waiting/, kind);
      assert.equal(h.calls.length, 0, kind);
      rmSync(`${root}/shared-${kind}`, { recursive: true, force: true });
    }
    // A granted directory that is not swapped does not stop the child.
    const fine = harness(commands, roots, { baseline, ceiling, sessionMode: 'off', ctx: uiContext(async () => '実行') });
    await fine.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(fine.calls.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an interrupted host-child dialog is recorded as aborted exactly once, however the UI reports it', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  for (const report of ['undefined', 'error'] as const) {
    const entries: Record<string, any>[] = [];
    const records = new Records();
    records.attach((_type, data) => { entries.push(data); });
    const controller = new AbortController();
    const h = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'off', records,
      ctx: uiContext(async () => {
        controller.abort();
        if (report === 'error') throw new Error('aborted by the terminal');
        return undefined;
      }),
    });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) }, controller.signal);
    assert.equal(outcome.details.status, 'cancelled', report);
    const dialogs = entries.filter(entry => entry.kind === 'dialog');
    assert.equal(dialogs.length, 1, report);
    assert.equal(dialogs[0]!.dialog, 'host-child');
    assert.equal(dialogs[0]!.decision, 'none', report);
    assert.equal(h.calls.length, 0, report);
  }
  rmSync(root, { recursive: true, force: true });
});

test('a child that names no workspace still gets the one that was approved, not a directory swapped in meanwhile', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  mkdirSync(`${root}/elsewhere`);
  // The operation names no {cwd}: the child runs in the bridge's default workspace.
  const noCwdCommand: HostCommand[] = [{ name: 'hc', path: '/usr/bin/hc', operations: [{ name: 'run', argv: ['run', '{grants}', '{task}'] }] }];
  try {
    const h = harness(noCwdCommand, roots, {
      baseline, ceiling, sessionMode: 'off',
      ctx: uiContext(async () => {
        rmSync(`${root}/workspace`, { recursive: true, force: true });
        symlinkSync(`${root}/elsewhere`, `${root}/workspace`);
        return '実行';
      }),
    });
    const blocked = await h.run({ command: 'hc', operation: 'run', task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(blocked.details.status, 'blocked');
    assert.match(blocked.content[0]!.text, /changed while the request was waiting/);
    assert.equal(h.calls.length, 0, 'the child never starts in the swapped default workspace');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a granted directory swapped for a symlink while the dialog is open is refused', async () => {
  const { root, roots } = setup();
  mkdirSync(`${root}/elsewhere`);
  for (const kind of ['readWrite', 'readOnly'] as const) mkdirSync(`${root}/shared-${kind}`, { recursive: true });
  // The swap points at another directory this session already grants, so only the re-check after the dialog can stop it.
  const readWrite = [`${root}/cache`, `${root}/shared-readWrite`];
  const readOnly = [`${root}/docs`, `${root}/shared-readOnly`];
  const baseline = validateConfig({ readOnly, readWrite });
  const ceiling = { networkMode: 'http-all' as const, readOnly, readWrite };
  try {
    for (const kind of ['readWrite', 'readOnly'] as const) {
      const h = harness(commands, roots, {
        baseline, ceiling, sessionMode: 'off',
        ctx: uiContext(async () => {
          rmSync(`${root}/shared-${kind}`, { recursive: true, force: true });
          symlinkSync(kind === 'readWrite' ? `${root}/cache` : `${root}/docs`, `${root}/shared-${kind}`);
          return '実行';
        }),
      });
      const blocked = await h.run({
        command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't',
        grants: JSON.stringify({ networkMode: 'http-get', [kind]: [`${root}/shared-${kind}`] }),
      });
      assert.equal(blocked.details.status, 'blocked', kind);
      assert.match(blocked.content[0]!.text, /changed while the request was waiting/, kind);
      assert.equal(h.calls.length, 0, kind);
      rmSync(`${root}/shared-${kind}`, { recursive: true, force: true });
    }
    // A granted directory that is not swapped does not stop the child.
    const fine = harness(commands, roots, { baseline, ceiling, sessionMode: 'off', ctx: uiContext(async () => '実行') });
    await fine.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(fine.calls.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an interrupted host-child dialog is recorded as aborted exactly once, however the UI reports it', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  for (const report of ['undefined', 'error'] as const) {
    const entries: Record<string, any>[] = [];
    const records = new Records();
    records.attach((_type, data) => { entries.push(data); });
    const controller = new AbortController();
    const h = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'off', records,
      ctx: uiContext(async () => {
        controller.abort();
        if (report === 'error') throw new Error('aborted by the terminal');
        return undefined;
      }),
    });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) }, controller.signal);
    assert.equal(outcome.details.status, 'cancelled', report);
    const dialogs = entries.filter(entry => entry.kind === 'dialog');
    assert.equal(dialogs.length, 1, report);
    assert.equal(dialogs[0]!.dialog, 'host-child');
    assert.equal(dialogs[0]!.decision, 'none', report);
    assert.equal(h.calls.length, 0, report);
  }
  rmSync(root, { recursive: true, force: true });
});


test('raising only the child ceiling shows up as a network request in the dialog', async () => {
  const { root, roots, baseline } = setup();
  const ceiling = { networkMode: 'http-all' as const, readOnly: [`${root}/docs`], readWrite: [] as string[] };
  const prompts: string[] = [];
  try {
    const h = harness(commands, roots, {
      baseline, ceiling, sessionMode: 'off',
      ctx: uiContext(async (title: string) => { prompts.push(title); return '拒否'; }),
    });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ maxNetworkMode: 'http-all' }) });
    assert.equal(outcome.details.status, 'blocked');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /\+ 通信: http-all/);
    assert.match(prompts[0]!, /ネットワーク有効/);
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a request without a body is refused as an input error, not as an exception from the recorder', async () => {
  const { root, roots, baseline } = setup();
  try {
    const h = harness(commands, roots, { baseline });
    const outcome = await h.run(undefined as never);
    assert.equal(outcome.details.status, 'blocked');
    assert.match(outcome.content[0]!.text, /Invalid host request/);
    assert.equal(h.calls.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('hiraishi_host refuses meaning-changing conversions before execution', async t => {
  const { root, roots, baseline } = setup();
  try {
    const cases: { name: string; input: unknown; error: string }[] = [
      { name: 'a fractional integer number', input: { command: 'hc', operation: 'read', name: 'fix', lines: 1.5 }, error: 'Invalid lines: expected an integer' },
      { name: 'a fractional integer string', input: { command: 'hc', operation: 'read', name: 'fix', lines: '1.5' }, error: 'Invalid lines: expected an integer' },
      { name: 'a fractional timeout', input: { command: 'hc', operation: 'list', timeoutSeconds: 1.5 }, error: 'Invalid timeoutSeconds: expected an integer' },
      { name: 'an empty string for a number', input: { command: 'hc', operation: 'read', name: 'fix', lines: '' }, error: 'Invalid lines: expected an integer' },
      { name: 'a word for a number', input: { command: 'hc', operation: 'read', name: 'fix', lines: 'true' }, error: 'Invalid lines: expected an integer' },
      { name: 'a boolean for a number', input: { command: 'hc', operation: 'read', name: 'fix', lines: false }, error: 'Invalid lines: expected an integer' },
      { name: 'null in a required field', input: { command: null, operation: 'list' }, error: 'Invalid command: expected a string, not null' },
    ];
    for (const item of cases) await t.test(item.name, async () => {
      const h = harness(commands, roots, { baseline });
      const outcome = await throughPi(h.definition, h.ctx, item.input);
      assert.equal(outcome.isError, true, JSON.stringify(outcome));
      assert.ok(outcome.result.content[0].text.includes(item.error), outcome.result.content[0].text);
      assert.equal(h.calls.length, 0, 'the host binary is not called');
    });
    await t.test('broken JSON keeps the pi validation error', async () => {
      const h = harness(commands, roots, { baseline });
      const outcome = await throughPi(h.definition, h.ctx, {}, 'Unexpected token } in JSON');
      assert.equal(outcome.isError, true);
      assert.equal(outcome.result.content[0].text, 'Invalid arguments for tool "hiraishi_host": Unexpected token } in JSON');
      assert.equal(h.calls.length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('hiraishi_host runs a start and a read with the values pi converted', async () => {
  const { root, roots, baseline } = setup();
  try {
    const direct = harness(commands, roots, { baseline });
    const piped = harness(commands, roots, { baseline });
    const child = { command: 'hc', operation: 'run', name: '123', cwd: `${root}/workspace`, task: 'Fix the test', grants: JSON.stringify({ networkMode: 'http-get' }) };
    const steps = [
      { typed: child, sent: { ...child, name: 123, lines: null, timeoutSeconds: null } },
      { typed: { command: 'hc', operation: 'read', name: '123', lines: 40 }, sent: { command: 'hc', operation: 'read', name: 123, lines: '40', cwd: null, timeoutSeconds: null } },
    ];
    for (const { typed, sent } of steps) {
      const expected = await direct.run(typed);
      const outcome = await throughPi(piped.definition, piped.ctx, sent);
      assert.equal(outcome.result.details.status, 'complete', JSON.stringify(outcome));
      assert.deepEqual(outcome.result.content, expected.content);
    }
    assert.equal(piped.calls.length, 2);
    assert.deepEqual(piped.calls, direct.calls);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The runner of host operations, with real bash: what the reviewed script sees, and what it leaves behind.
const scriptRoot = () => mkdtempSync('/tmp/hiraishi-run-');
const runIn = (cwd: string, script: string, env: Record<string, string> = {}, timeout = 10, signal = new AbortController().signal) =>
  runBash(script, { name: 'test-op', cwd, env: { PATH: process.env.PATH!, ...env }, timeout, signal });

test('a run sees its values as data and exactly the environment it is given', async () => {
  const root = scriptRoot();
  try {
    process.env.HIRAISHI_CANARY = 'leaked';
    const outcome = await runIn(root, 'printf "%s|" "$MESSAGE" "$0" "$(pwd)"; env | cut -d= -f1 | sort | tr "\\n" " "', { MESSAGE: '$(touch pwned) `touch pwned2` *' });
    delete process.env.HIRAISHI_CANARY;
    assert.equal(outcome.exitCode, 0, outcome.output);
    const [message, name, cwd, names] = outcome.output.split('|');
    assert.equal(message, '$(touch pwned) `touch pwned2` *');
    assert.equal(name, 'test-op');
    assert.equal(cwd, root);
    // bash adds a few of its own (PWD, SHLVL, _), and nothing from the host it was not given.
    assert.deepEqual(names!.trim().split(' ').filter(key => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(key)), ['MESSAGE', 'PATH']);
    assert(!existsSync(`${root}/pwned`) && !existsSync(`${root}/pwned2`));
    assert.equal(outcome.truncated, false);
    const failed = await runIn(root, 'echo out; echo err >&2; exit 3');
    assert.deepEqual([failed.exitCode, failed.output], [3, 'out\nerr\n']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a run returns the end of a long output and is stopped at its limit with what it started', async () => {
  const root = scriptRoot();
  try {
    const long = await runIn(root, `head -c ${RUN_OUTPUT_BYTES * 3} /dev/zero | tr "\\0" a; echo; echo the-end`);
    assert.equal(long.truncated, true);
    assert(Buffer.byteLength(long.output) <= RUN_OUTPUT_BYTES);
    assert.match(long.output, /a\nthe-end\n$/);
    const started = Date.now();
    // The background sleeper keeps the output open; it is in the run's process group and is stopped with it.
    const slow = await runIn(root, `(sleep 30; touch ${root}/late) & echo $! > ${root}/pid; sleep 30`, {}, 1);
    assert.equal(slow.timedOut, true);
    assert(Date.now() - started < 10_000, 'the run ended at its limit, not when the sleep would have');
    assert(await gone(Number(readFileSync(`${root}/pid`, 'utf8'))), 'what the script started in the background is stopped too');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Gone, or a zombie (Z) being reaped (X) by whoever adopted it: either way it runs nothing any more. A zombie still
// answers kill(pid, 0), so this reads /proc, and the tests that use it run on Linux only, as the sandbox does.
async function gone(pid: number) {
  const running = () => { try { return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
  for (let i = 0; i < 60 && running(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  return !running();
}

test('what a finished script leaves in its group is killed, and a process that left the group cannot hold the run open', async () => {
  const root = scriptRoot();
  let escaped = 0;
  try {
    // Ignores SIGTERM and closes its output, so the run closes at once: it is killed then, not left running.
    const done = await runIn(root, `(trap "" TERM; exec sleep 30) >/dev/null 2>&1 & echo $! > ${root}/pid; echo done`);
    assert.deepEqual([done.exitCode, done.timedOut, done.aborted, done.output], [0, false, false, 'done\n']);
    assert(await gone(Number(readFileSync(`${root}/pid`, 'utf8'))), 'the leftover that ignores SIGTERM is killed');
    // A process in a session of its own keeps the output open after the script ends; the run returns without waiting for it.
    const started = Date.now();
    const left = await runIn(root, `setsid sleep 30 & echo $! > ${root}/pid; sleep 0.3; echo left`, {}, 60);
    escaped = Number(readFileSync(`${root}/pid`, 'utf8'));
    assert.deepEqual([left.exitCode, left.output], [0, 'left\n']);
    assert(Date.now() - started < 10_000, 'the run returned soon after the script ended');
    // A cancellation after the script ended changes nothing about the result and ends the wait for the leftover at once.
    process.kill(escaped, 'SIGKILL');
    const controller = new AbortController();
    const waiting = Date.now();
    const pending = runIn(root, `setsid sleep 30 & echo $! > ${root}/pid; sleep 0.3; echo late`, {}, 60, controller.signal);
    await new Promise(resolve => setTimeout(resolve, 800));
    controller.abort();
    const late = await pending;
    escaped = Number(readFileSync(`${root}/pid`, 'utf8'));
    assert.deepEqual([late.exitCode, late.aborted, late.output], [0, false, 'late\n']);
    assert(Date.now() - waiting < 2_000, 'the abort ended the wait');
    // A script ended by a signal says which one.
    const killed = await runIn(root, 'echo before; kill -KILL $$');
    assert.deepEqual([killed.exitCode, killed.signal, killed.output], [null, 'SIGKILL', 'before\n']);
  } finally {
    if (escaped) try { process.kill(escaped, 'SIGKILL'); } catch { /* already gone */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('the end of the session and /hiraishi off stop a run that is still going, and a missing directory is an error, not a run', async () => {
  const root = scriptRoot();
  try {
    const h = harness([], [root]);
    const pending = h.runOperation('sleep 30', { name: 'test-op', cwd: root, env: { PATH: process.env.PATH! }, timeout: 60 });
    await new Promise(resolve => setTimeout(resolve, 200));
    h.reset();
    const stopped = await pending;
    assert.equal(stopped.aborted, true);
    // /hiraishi off stops the runs that are going, and a later run starts as usual.
    const second = h.runOperation('sleep 30', { name: 'test-op', cwd: root, env: { PATH: process.env.PATH! }, timeout: 60 });
    await new Promise(resolve => setTimeout(resolve, 200));
    h.stopRuns();
    assert.equal((await second).aborted, true);
    const after = await h.runOperation('echo after', { name: 'test-op', cwd: root, env: { PATH: process.env.PATH! }, timeout: 60 });
    assert.deepEqual([after.exitCode, after.output], [0, 'after\n']);
    const missing = await runIn(`${root}/missing`, 'echo hi');
    assert.match(missing.error ?? '', /ENOENT/);
    assert.equal(missing.output, '');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the bridge issues a route token for a child it starts, keeps it out of the dialog and results, and retains it after a started launch fails', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const issued: string[] = [];
  const revoked: string[] = [];
  const retained: string[] = [];
  const route = {
    issue: async (name: string) => { issued.push(name); return { socket: '/tmp/hiraishi-route-test/route.sock', token }; },
    revoke: (value: string) => { revoked.push(value); },
    retain: (value: string) => { retained.push(value); },
  };
  try {
    const h = harness(commands, roots, { baseline, route });
    // The operation that starts a child receives the route the bridge issued, bound to the child's name.
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 'Fix the test' });
    assert.equal(started.details.status, 'complete');
    assert.deepEqual(issued, ['fix']);
    const grants = JSON.parse(h.calls[0]!.args[h.calls[0]!.args.indexOf('--hiraishi-grants') + 1]!);
    assert.deepEqual(grants.parent.route, { socket: '/tmp/hiraishi-route-test/route.sock', token });
    // Without a name the token is bound to the command name: a starts operation whose template takes no {name}.
    const unnamed = [{ name: 'hc2', path: '/usr/bin/hc2', starts: 'run', operations: [{ name: 'run', argv: ['run', '--cwd', '{cwd}', 'pi', '-e', '{hiraishi}', '--hiraishi-grants', '{grants}', '{task}'] }] }];
    const u = harness(unnamed, roots, { baseline, route });
    await u.run({ command: 'hc2', operation: 'run', cwd: `${root}/workspace`, task: 'Fix the test' });
    assert.deepEqual(issued, ['fix', 'hc2']);
    // An operation that passes {grants} without starting a child gets no route.
    const wrapper = [{ name: 'wrap', path: '/usr/bin/wrap', operations: [{ name: 'run', argv: ['run', '--hiraishi-grants', '{grants}'] }] }];
    const w = harness(wrapper, roots, { baseline, route });
    await w.run({ command: 'wrap', operation: 'run' });
    assert.deepEqual(issued, ['fix', 'hc2'], 'no token was issued for an operation that starts no child');
    const wrapped = JSON.parse(w.calls[0]!.args[2]!);
    assert.equal(wrapped.parent.route, undefined);
    // A parent the caller wrote into {grants} is rebuilt: the caller's route never reaches the child.
    const foreign = harness(commands, roots, { baseline, route });
    await foreign.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ parent: { protectedNames: ['.git'], route: { socket: '/tmp/caller.sock', token: 'c'.repeat(64) } } }) });
    const rebuilt = JSON.parse(foreign.calls[0]!.args[foreign.calls[0]!.args.indexOf('--hiraishi-grants') + 1]!);
    assert.deepEqual(rebuilt.parent.route, { socket: '/tmp/hiraishi-route-test/route.sock', token });
    assert.equal(JSON.stringify(rebuilt).includes('c'.repeat(64)), false);
    assert.equal(JSON.stringify(rebuilt).includes('/tmp/caller.sock'), false);
    // The token never appears in a tool result, even when the child's output echoes its own argv.
    const leaking = harness(commands, roots, { baseline, route, exec: async (bin, args) => {
      return { output: `argv was ${args.join(' ')}`, exitCode: 0, timedOut: false, aborted: false };
    } });
    const leaked = await leaking.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(leaked.content[0]!.text.includes(token), false);
    assert.match(leaked.content[0]!.text, /\[redacted\]/);
    // A program that started and then failed or was cancelled keeps its token for a late connection.
    const failed = harness(commands, roots, { baseline, route });
    failed.setFailed(true);
    await failed.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.deepEqual(retained, [token]);
    assert.deepEqual(revoked, []);
    const aborted = harness(commands, roots, { baseline, route });
    aborted.setAborted(true);
    await aborted.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.deepEqual(retained, [token, token]);
    assert.deepEqual(revoked, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a program that could not be started gives its token back, one that ran into its time limit keeps it', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const revoked: string[] = [];
  const retained: string[] = [];
  const route = {
    issue: async () => ({ socket: '/tmp/hiraishi-route-test/route.sock', token }),
    revoke: (value: string) => { revoked.push(value); },
    retain: (value: string) => { retained.push(value); },
  };
  try {
    const h = harness(commands, roots, { baseline, route, exec: async () => { throw new Error('spawn EACCES'); } });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(outcome.details.status, 'failed', JSON.stringify(outcome));
    assert.equal(outcome.content[0]!.text, 'hc run could not be started (spawn EACCES). No output.');
    assert.deepEqual(revoked, [token]);
    assert.deepEqual(retained, []);

    // One that reached its time limit may have started a child, whatever status it ended with. A token in its output
    // does not come through in part either, where the output is cut.
    const late = harness(commands, roots, { baseline, route, exec: async () => ({ output: 'x'.repeat(31_980) + token, exitCode: 0, timedOut: true, aborted: false }) });
    const timedOut = await late.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(timedOut.details.status, 'failed');
    assert(!timedOut.content[0]!.text.includes('ttttt'));
    assert.deepEqual([revoked, retained], [[token], [token]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the route stays out of the approval dialog, in both the summary and the details', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const titles: string[] = [];
  const kinds: (string | undefined)[] = [];
  const ctx = { hasUI: true, ui: { select: async (title: string, _choices: string[], options?: { blockedKind?: string }) => {
    titles.push(title); kinds.push(options?.blockedKind); return titles.length === 1 ? '詳細' : '拒否';
  } } } as unknown as ExtensionToolContext;
  try {
    const h = harness(commands, roots, {
      baseline, sessionMode: 'off', ctx,
      route: { issue: async () => ({ socket: '/tmp/hiraishi-route-test/route.sock', token }), revoke: () => {}, retain: () => {} },
    });
    // The child asks for more network than the session has, so the dialog opens; the answer refuses in the end.
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(outcome.details.status, 'blocked');
    assert.equal(titles.length, 2, 'the summary and the details were both shown');
    assert.deepEqual(kinds, ['permission', 'permission']);
    for (const title of titles) {
      assert.equal(title.includes(token), false, 'the token is not in the dialog');
      assert.equal(title.includes('/tmp/hiraishi-route-test/route.sock'), false, 'the socket is not in the dialog');
      assert.equal(title.includes('route'), false, 'no route key is in the dialog');
    }
    assert.equal(h.calls.length, 0, 'the refused child never started');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('while the session is halted, a child asking for more network than the session has is refused without a dialog', async () => {
  const { root, roots, baseline } = setup();
  const titles: string[] = [];
  const ctx = { hasUI: true, ui: { select: async (title: string) => { titles.push(title); return '実行'; } } } as unknown as ExtensionToolContext;
  const issued: string[] = [];
  try {
    const halted = harness(commands, roots, {
      baseline, sessionMode: 'off', ctx, halted: () => true,
      route: { issue: async (name: string) => { issued.push(name); return { socket: '/tmp/sock', token: 't'.repeat(64) }; }, revoke: () => {}, retain: () => {} },
    });
    const refused = await halted.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(refused.details.status, 'blocked');
    assert.match(refused.content[0]!.text, /stopped with \/hiraishi off/);
    assert.equal(titles.length, 0, 'no dialog was opened');
    assert.equal(halted.calls.length, 0, 'nothing was started');
    assert.deepEqual(issued, [], 'no token was issued');
    // A child that does not ask for more network than the session has starts as before, without a dialog.
    const plain = await halted.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(plain.details.status, 'complete');
    assert.equal(titles.length, 0);
    assert.deepEqual(issued, ['fix']);
    // The same request with the session running goes to the dialog as before.
    const running = harness(commands, roots, { baseline, sessionMode: 'off', ctx, halted: () => false });
    const asked = await running.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't', grants: JSON.stringify({ networkMode: 'http-get' }) });
    assert.equal(asked.details.status, 'complete');
    assert.equal(titles.length, 1, 'the dialog opened when the session was not halted');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a token stays redacted in every later operation result and error text, a retained one included', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const revoked: string[] = [];
  const retained: string[] = [];
  const route = {
    issue: async () => ({ socket: '/tmp/hiraishi-route-test/route.sock', token }),
    revoke: (value: string) => { revoked.push(value); },
    retain: (value: string) => { retained.push(value); },
  };
  // A command with a second operation that prints the arguments its children were started with, grants included.
  const listing = [{ name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [
    { name: 'run', argv: ['run', '--name', '{name}', '--cwd', '{cwd}', 'pi', '-e', '{hiraishi}', '--hiraishi-grants', '{grants}', '{task}'] },
    { name: 'list', argv: ['list'] },
  ] }];
  const harnessWithLog = (startOutcome: 'ok' | 'fail', listError = false) => {
    const startedArgv: string[][] = [];
    const h = harness(listing, roots, { baseline, route, exec: async (bin, args) => {
      if (args[0] === 'run') { startedArgv.push(args); return { output: startOutcome === 'fail' ? 'boom' : 'ok', exitCode: startOutcome === 'fail' ? 1 : 0, timedOut: false, aborted: false }; }
      if (listError) throw new Error(`cannot read the child list: ${token}`);
      // `hc list` prints the argv the children were started with, where the grants and the token travel.
      return { output: startedArgv.map(argv => argv.join(' ')).join('\n'), exitCode: 0, timedOut: false, aborted: false };
    } });
    return { h, startedArgv };
  };
  try {
    const { h, startedArgv } = harnessWithLog('ok');
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(started.details.status, 'complete');
    assert.equal(startedArgv[0]!.join(' ').includes(token), true, 'the token really travels in the child argv');
    // A later operation of the same command, whose output carries the token the start issued, is redacted too.
    const listed = await h.run({ command: 'hc', operation: 'list' });
    assert.equal(listed.details.status, 'complete');
    assert.equal(listed.content[0]!.text.includes(token), false, listed.content[0]!.text);
    assert.match(listed.content[0]!.text, /\[redacted\]/);
    // An error text that carries the token is redacted as well.
    const { h: erring } = harnessWithLog('ok', true);
    await erring.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    const errored = await erring.run({ command: 'hc', operation: 'list' });
    assert.equal(errored.content[0]!.text.includes(token), false, errored.content[0]!.text);
    assert.match(errored.content[0]!.text, /\[redacted\]/);
    // A token whose started launch failed is retained, and stays redacted in later results all the same.
    const { h: failing, startedArgv: failedArgv } = harnessWithLog('fail');
    const failedStart = await failing.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(failedStart.details.status, 'failed');
    assert.deepEqual(retained, [token]);
    assert.deepEqual(revoked, []);
    assert.equal(failedArgv[0]!.join(' ').includes(token), true);
    const afterRetain = await failing.run({ command: 'hc', operation: 'list' });
    assert.equal(afterRetain.content[0]!.text.includes(token), false, 'a retained token is redacted too');
    assert.match(afterRetain.content[0]!.text, /\[redacted\]/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a mode change while the route issue waits refuses the start and revokes the token', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const revoked: string[] = [];
  let h: ReturnType<typeof harness>;
  const route = {
    // The session mode changes while the issue waits: the re-check after the issue must catch it.
    issue: async () => { h.setSessionMode('off'); return { socket: '/tmp/hiraishi-route-test/route.sock', token }; },
    revoke: (value: string) => { revoked.push(value); },
    retain: () => {},
  };
  try {
    h = harness(commands, roots, { baseline, route });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(outcome.details.status, 'blocked', JSON.stringify(outcome));
    assert.match(outcome.content[0]!.text, /mode changed/);
    assert.deepEqual(revoked, [token], 'the issued token is revoked');
    assert.equal(h.calls.length, 0, 'the child was not started');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an operation that runs {hiraishi} receives a route even when it is not the starts operation', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const issued: string[] = [];
  const route = {
    issue: async (name: string) => { issued.push(name); return { socket: '/tmp/hiraishi-route-test/route.sock', token }; },
    revoke: () => {}, retain: () => {},
  };
  // A command whose starts operation is 'run', plus a second operation that starts pi with {hiraishi} and {grants}.
  const spawning = [{ name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [
    { name: 'run', argv: ['run', '--name', '{name}', '--cwd', '{cwd}', '{task}'] },
    { name: 'spawn', argv: ['spawn', '--cwd', '{cwd}', 'pi', '-e', '{hiraishi}', '--hiraishi-grants', '{grants}', '{task}'] },
  ] }];
  try {
    const h = harness(spawning, roots, { baseline, route });
    const outcome = await h.run({ command: 'hc', operation: 'spawn', cwd: `${root}/workspace`, task: 't' });
    assert.equal(outcome.details.status, 'complete', JSON.stringify(outcome));
    assert.deepEqual(issued, ['hc'], 'the token is bound to the command name when the operation takes no name');
    const grants = JSON.parse(h.calls[0]!.args[h.calls[0]!.args.indexOf('--hiraishi-grants') + 1]!);
    assert.deepEqual(grants.parent.route, { socket: '/tmp/hiraishi-route-test/route.sock', token });
    // An operation with {grants} but no {hiraishi} still gets no route.
    const wrapped = harness([{ name: 'wrap', path: '/usr/bin/wrap', operations: [{ name: 'run', argv: ['run', '--hiraishi-grants', '{grants}'] }] }], roots, { baseline, route });
    await wrapped.run({ command: 'wrap', operation: 'run' });
    assert.deepEqual(issued, ['hc'], 'no token for an operation that starts no hiraishi');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an off during the route issue refuses the start even when the configured mode was already off', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const revoked: string[] = [];
  let stops = 0;
  let halted = false;
  const route = {
    issue: async () => { stops++; halted = true; return { socket: '/tmp/hiraishi-route-test/route.sock', token }; },
    revoke: (value: string) => { revoked.push(value); },
    retain: () => {},
  };
  try {
    const h = harness(commands, roots, { baseline, sessionMode: 'off', halted: () => halted, stops: () => stops, route });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(outcome.details.status, 'blocked', JSON.stringify(outcome));
    assert.equal(outcome.content[0]!.text, 'An off was issued while the request was waiting; ask again.');
    assert.deepEqual(revoked, [token]);
    assert.equal(h.calls.length, 0, 'the child was not started');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an off followed by an on during the route issue refuses the start', async () => {
  const { root, roots, baseline } = setup();
  const token = 't'.repeat(64);
  const revoked: string[] = [];
  let stops = 0;
  let halted = false;
  const route = {
    issue: async () => {
      stops = 1;
      halted = true;
      await Promise.resolve();
      halted = false;
      return { socket: '/tmp/hiraishi-route-test/route.sock', token };
    },
    revoke: (value: string) => { revoked.push(value); },
    retain: () => {},
  };
  try {
    const h = harness(commands, roots, { baseline, sessionMode: 'off', halted: () => halted, stops: () => stops, route });
    const outcome = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(outcome.details.status, 'blocked', JSON.stringify(outcome));
    assert.equal(outcome.content[0]!.text, 'An off was issued while the request was waiting; ask again.');
    assert.deepEqual(revoked, [token]);
    assert.equal(h.calls.length, 0, 'the child was not started');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the real execFile closes the child stdin so a program waiting for EOF returns before the timeout', async () => {
  const { root, roots, baseline } = setup();
  const reading = [{ name: 'stdin', path: process.execPath, operations: [{ name: 'run', argv: ['-e', 'process.stdin.on("data", () => {}); process.stdin.on("end", () => console.log("eof"));'] }] }];
  try {
    const h = harness(reading, roots, { baseline, real: true });
    const started = Date.now();
    const outcome = await h.run({ command: 'stdin', operation: 'run', timeoutSeconds: 5 });
    assert.equal(outcome.details.status, 'complete', JSON.stringify(outcome));
    assert.equal(outcome.content[0]!.text, 'eof');
    assert(Date.now() - started < 2000, `the child waited for the timeout: ${Date.now() - started}ms`);
    const notExecutable = harness([{ name: 'not-executable', path: `${root}/outside`, operations: [{ name: 'run', argv: [] }] }], roots, { baseline, real: true });
    const failed = await notExecutable.run({ command: 'not-executable', operation: 'run' });
    assert.equal(failed.details.status, 'failed', JSON.stringify(failed));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('dictionary operation output redacts issued and received route tokens', async () => {
  const { root, roots, baseline } = setup();
  const issued = 'i'.repeat(64);
  const received = 'r'.repeat(64);
  const route = { issue: async () => ({ socket: '/tmp/hiraishi-route-test/route.sock', token: issued }), revoke: () => {}, retain: () => {} };
  try {
    const h = harness(commands, roots, { baseline, route, receivedToken: () => received });
    const started = await h.run({ command: 'hc', operation: 'run', name: 'fix', cwd: `${root}/workspace`, task: 't' });
    assert.equal(started.details.status, 'complete');
    const ran = await h.runOperation('printf \'%s\\n\' "$ISSUED" "$RECEIVED"', {
      name: 'leak', cwd: root, env: { ISSUED: issued, RECEIVED: received }, timeout: 5,
    });
    assert.equal(ran.output.includes(issued), false, ran.output);
    assert.equal(ran.output.includes(received), false, ran.output);
    assert.deepEqual(ran.output.trim().split('\n'), ['[redacted]', '[redacted]']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
