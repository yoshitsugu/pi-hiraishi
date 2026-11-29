import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { runtimePolicy as buildRuntimePolicy, allowsHost, hostDecision, validateConfig, parseJsonc, parseGrants, ceilingViolations, ceilingOf, mergeGrants, networkRank, expand, restrictGrants, validateWorkspace, sandboxPaths, authzDirectories, SandboxPathError } from './policy.ts';

// The runner always hands runtimePolicy the sets the session built; a policy test builds them the same way, from the same
// input, so what is asserted about the SRT policy is what a session would launch.
const runtimePolicy = (input: Omit<Parameters<typeof buildRuntimePolicy>[0], 'paths'> & { authzState?: { stateDir: string; auditPath: string } }) =>
  buildRuntimePolicy({ ...input, paths: sandboxPaths(input) });

// The runner used to pass its first message (a shutdown request) to runtimePolicy as if it were the session input, so
// realpathSync(undefined) resolved "undefined" against the child cwd and the ENOENT replaced the real refusal.
test('sandbox paths refuse a missing input with a typed error instead of resolving undefined against the cwd', () => {
  const root = mkdtempSync('/tmp/hiraishi-missing-input-');
  for (const d of ['project', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, srtRoot: '/usr/lib/srt', runtimeRoot: '/opt/hiraishi', configPath: `${root}/config`, config: validateConfig({}) };
    for (const field of ['cwd', 'config', 'temp', 'home', 'srtRoot', 'runtimeRoot', 'configPath'] as const) {
      for (const build of [() => sandboxPaths({ ...input, [field]: undefined } as any), () => runtimePolicy({ ...input, mode: 'off', [field]: undefined } as any)]) {
        assert.throws(build, (error: any) => error instanceof SandboxPathError && error.field === field && !/undefined'/.test(error.message) && !/lstat/.test(error.message), field);
      }
    }
    assert.deepEqual(sandboxPaths(input).roots.write, [input.cwd, input.temp, input.home]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('configuration rejects unknown settings and malformed grants', () => {
  for (const value of [null, [], { endpoint: 'https://classifier' }, { networkMode: 'all' }, { readOnly: ['relative'] }, { readWrite: ['/'] , unknown: true }, { denyRead: ['/tmp/*'] }, { socatPath: 'socat' }]) assert.throws(() => validateConfig(value));
  assert.deepEqual(validateConfig({}), { networkMode: 'off', maxNetworkMode: 'http-all', readOnly: [], readWrite: [], maxReadOnly: [], maxReadWrite: [], denyRead: [] });
  assert.deepEqual(parseJsonc('{/*comment*/ "url":"http://example.com", // comment\n"value":1}'), { url: 'http://example.com', value: 1 });
});
test('open HTTP sessions refuse literal IPs and localhost before the SRT DNS exemption', () => {
  for (const host of ['localhost','LOCALHOST.','a.localhost','127.0.0.1','127.1','2130706433','0x7f000001','169.254.169.254','[::1]','::ffff:127.0.0.1','[::ffff:169.254.169.254]','1.1.1.1']) assert.equal(allowsHost('http-all', host), false, host);
  assert.equal(allowsHost('http-get', 'example.com'), true);
  assert.equal(allowsHost('off', 'example.com'), false);
  const denied = hostDecision('off', 'example.com');
  const childDenied = hostDecision('off', 'example.com', true);
  assert.notEqual(childDenied, true);
  if (childDenied !== true) {
    assert.match(childDenied.reason, /permissions.networkMode/);
    assert(!childDenied.reason.includes('/hiraishi-network'));
  }
  assert.notEqual(denied, true);
  if (denied !== true) {
    assert.match(denied.reason, /network mode off/);
    assert.match(denied.reason, /pause the affected work/);
    assert.match(denied.reason, /continue offline/);
    assert.match(denied.reason, /Wait for their answer/);
  }
});
test('SRT policy combines method filtering with TLS and opaque tunnel refusal', async () => {
  const root = mkdtempSync('/tmp/hiraishi-policy-');
  for (const d of ['project','session','session/temp','session/home']) mkdirSync(`${root}/${d}`);
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt', config: validateConfig({}) };
    for (const mode of ['off', 'http-get', 'http-all'] as const) {
      const p = runtimePolicy({ ...input, mode });
      assert.equal(p.network.refuseOpaqueTunnels, true);
      assert.equal(p.network.requireHostMatch, true);
      assert.deepEqual(p.network.tlsTerminate?.excludeDomains, []);
      assert(p.network.deniedResolvedAddresses?.includes('10.0.0.0/8'));
      for (const method of ['GET','HEAD','POST','PUT','DELETE']) {
        const result = await p.network.filterRequest!(new Request('https://example.com', { method }));
        assert.equal(result.action, mode === 'http-all' || mode === 'http-get' && ['GET','HEAD'].includes(method) ? 'allow' : 'deny');
      }
      assert.equal((await p.network.filterRequest!(new Request('https://example.com', { headers: { Upgrade: 'websocket' } }))).action, 'deny');
    }
    const childPolicy = runtimePolicy({ ...input, mode: 'off', delegated: true });
    const childDenied = await childPolicy.network.filterRequest!(new Request('https://example.com'));
    assert.equal(childDenied.action, 'deny');
    if (childDenied.action === 'deny') {
      assert.match(childDenied.reason ?? '', /permissions.networkMode/);
      assert(!(childDenied.reason ?? '').includes('/hiraishi-network'));
    }
    assert.throws(() => runtimePolicy({ ...input, cwd: '/', mode: 'off' }));
    assert.throws(() => runtimePolicy({ ...input, cwd: '/usr/local', mode: 'off' }));
    assert.throws(() => runtimePolicy({ ...input, config: validateConfig({readOnly:['/tmp']}), mode: 'off' }));
    assert.throws(() => runtimePolicy({ ...input, configPath: `${root}/project/config`, mode: 'off' }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('readOnly ancestors are expanded around every writable root', () => {
  const root = mkdtempSync('/tmp/hiraishi-read-grants-');
  try {
    for (const dir of ['grant/project/nested', 'grant/project/other', 'grant/cache/sub', 'grant/cache/other', 'grant/read-only', 'outside', 'session/temp', 'session/home']) mkdirSync(`${root}/${dir}`, { recursive: true });
    const grant = `${root}/grant`;
    const config = validateConfig({ readOnly: [grant, `${grant}/read-only`, `${root}/outside`], readWrite: [`${grant}/cache/sub`] });
    const policy = runtimePolicy({ cwd: `${grant}/project/nested`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt', mode: 'off', config });
    const reads = policy.filesystem.allowRead!.map(entry => typeof entry === 'string' ? entry : entry.path);
    for (const path of [`${grant}/project/other`, `${grant}/cache/other`, `${grant}/read-only`, `${root}/outside`, `${grant}/project/nested`, `${grant}/cache/sub`]) assert(reads.includes(path), path);
    for (const path of [grant, `${grant}/project`, `${grant}/cache`]) assert(!reads.includes(path), path);
    assert.equal(reads.filter(path => path === `${grant}/read-only`).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('grants cannot expose session internals, HOME, or pi state, including aliases', async () => {
  const { homedir } = await import('node:os');
  const { symlinkSync } = await import('node:fs');
  const root=mkdtempSync('/tmp/hiraishi-policy-boundary-');
  for (const d of ['project','session','session/temp','session/home','agent','agent/skills','host-home']) mkdirSync(`${root}/${d}`);
  symlinkSync(`${root}/session`,`${root}/alias`);
  const previous=process.env.HOME;process.env.HOME=`${root}/host-home`;
  const input={cwd:`${root}/project`,temp:`${root}/session/temp`,home:`${root}/session/home`,configPath:`${root}/config`,runtimeRoot:'/opt/hiraishi',srtRoot:'/usr/lib/srt',agentDir:`${root}/agent`,mode:'off' as const,config:validateConfig({})};
  try {
    for (const path of [root,`${root}/session`,`${root}/session/temp`,`${root}/alias`]) {
      for (const grant of ['readOnly','readWrite']) assert.throws(()=>runtimePolicy({...input,config:validateConfig({[grant]:[path]})}),/private SRT/);
      assert.throws(()=>runtimePolicy({...input,cwd:path}),/private SRT|changed since it was validated/);
    }
    for (const path of [homedir(),`${root}/agent`]) assert.throws(()=>runtimePolicy({...input,config:validateConfig({readOnly:[path]})}),/HOME|pi state/);
    for (const path of [`${root}/agent`,`${root}/agent/skills`]) assert.throws(()=>runtimePolicy({...input,config:validateConfig({readWrite:[path]})}),/pi state/);
    const p=runtimePolicy({...input,config:validateConfig({readOnly:[`${root}/agent/skills`]})});
    assert(p.credentials?.files?.some(f=>f.path===`${root}/agent/models.json`));
    assert(p.credentials?.files?.some(f=>f.path===`${root}/agent/sessions`));
  } finally {if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;rmSync(root,{recursive:true,force:true});}
});

test('HOME grants remain refused when HOME names a symlink', async () => {
  const { symlinkSync } = await import('node:fs');
  const root=mkdtempSync('/tmp/hiraishi-home-alias-');
  for(const d of ['project','host-home','host-home/.ssh','session','session/temp','session/home'])mkdirSync(`${root}/${d}`);
  symlinkSync(`${root}/host-home`,`${root}/home-alias`);
  const previous=process.env.HOME;process.env.HOME=`${root}/home-alias`;
  const input={cwd:`${root}/project`,temp:`${root}/session/temp`,home:`${root}/session/home`,configPath:`${root}/config`,runtimeRoot:'/opt/hiraishi',srtRoot:'/usr',mode:'off' as const,config:validateConfig({})};
  try {
    for(const grant of ['readOnly','readWrite']) for(const path of [`${root}/home-alias`,`${root}/host-home`]) assert.throws(()=>runtimePolicy({...input,config:validateConfig({[grant]:[path]})}),/HOME|pi state/);
    assert.throws(()=>runtimePolicy({...input,cwd:`${root}/host-home`}),/HOME|pi state/);
    const p=runtimePolicy({...input,config:validateConfig({readOnly:[`${root}/home-alias/.ssh`]})});
    assert(p.credentials?.files?.some(f=>f.path===`${root}/host-home/.ssh`));
  } finally {if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;rmSync(root,{recursive:true,force:true});}
});

test('CLI grants add to the baseline, cap at maxNetworkMode, and never shrink denyRead', () => {
  const root = mkdtempSync('/tmp/hiraishi-grants-');
  try {
    mkdirSync(`${root}/docs`); mkdirSync(`${root}/docs/sub`); mkdirSync(`${root}/cache`); mkdirSync(`${root}/project`);
    const baseline = validateConfig({ networkMode: 'off', maxNetworkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`], denyRead: [`${root}/project/.env`] });
    const ceiling = ceilingOf(baseline);
    assert.throws(() => parseGrants('not json'), /not valid JSON/);
    assert.throws(() => parseGrants('[]'), /JSON object/);
    assert.throws(() => parseGrants('{"socatPath":"/usr/bin/socat"}'), /socatPath/);
    assert.throws(() => parseGrants('{"unknown":1}'));
    assert.throws(() => parseGrants('{"readOnly":null}'), /must be an array/);
    assert.throws(() => parseGrants('{"replace":{"denyRead":[]}}'), /replace accepts/);
    assert.deepEqual(parseGrants('{}'), {});
    assert.deepEqual(parseGrants('{"networkMode":"http-get"}'), { networkMode: 'http-get' });

    const within = parseGrants(JSON.stringify({ networkMode: 'http-get', readOnly: [`${root}/docs/sub`], denyRead: [`${root}/project/.secrets`] }));
    assert.deepEqual(ceilingViolations(within, ceiling), []);
    const merged = mergeGrants(baseline, within);
    assert.equal(merged.networkMode, 'http-get');
    assert.equal(merged.maxNetworkMode, 'http-get');
    assert.deepEqual(new Set(merged.readOnly), new Set([`${root}/docs`, `${root}/docs/sub`]));
    assert.deepEqual(merged.readWrite, [`${root}/cache`]);
    assert.deepEqual(new Set(merged.denyRead), new Set([`${root}/project/.env`, `${root}/project/.secrets`]));
    assert.equal(merged.socatPath, baseline.socatPath);

    const empty = mergeGrants(baseline, parseGrants('{"readOnly":[]}'));
    assert.deepEqual(new Set(empty.readOnly), new Set([`${root}/docs`]));

    const exact = mergeGrants(baseline, parseGrants(JSON.stringify({ replace: { readOnly: [`${root}/docs/sub`] } })));
    assert.deepEqual(exact.readOnly, [`${root}/docs/sub`]);
    assert.deepEqual(exact.readWrite, [`${root}/cache`]);

    const wide = parseGrants(JSON.stringify({ networkMode: 'http-all', readOnly: ['/etc'], readWrite: [`${root}/docs`] }));
    const violations = ceilingViolations(wide, ceiling);
    assert.equal(violations.length, 3);
    assert(violations.some(v => v.includes('http-all exceeds the session ceiling http-get')));
    assert(violations.some(v => v.includes('/etc')));
    assert(violations.some(v => v.includes(`${root}/docs`)));
    assert(ceilingViolations(parseGrants(JSON.stringify({ replace: { readOnly: ['/etc'] } })), ceiling).length === 1);
    const crossed = parseGrants(JSON.stringify({ readOnly: [`${root}/cache`] }));
    assert.equal(ceilingViolations(crossed, ceiling).length, 1);
    const home = parseGrants(JSON.stringify({ readOnly: ['~/reference'] }));
    assert.deepEqual(home.readOnly, [expand('~/reference')]);
    assert.equal(ceilingViolations(home, { networkMode: 'off', readOnly: [expand('~/reference')], readWrite: [] }).length, 0);
    assert(networkRank('off') < networkRank('http-get'));
    assert(networkRank('http-get') < networkRank('http-all'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the configuration rejects a startup mode above its ceiling', () => {
  assert.throws(() => validateConfig({ networkMode: 'http-all', maxNetworkMode: 'http-get' }), /cannot exceed/);
  assert.equal(validateConfig({ networkMode: 'http-get', maxNetworkMode: 'http-get' }).maxNetworkMode, 'http-get');
  assert.equal(validateConfig({ networkMode: 'off' }).maxNetworkMode, 'http-all');
});

test('an explicit grant mode caps the session ceiling unless the user approves it', () => {
  const baseline = validateConfig({ networkMode: 'off' });
  assert.equal(mergeGrants(baseline, parseGrants('{"networkMode":"off"}')).maxNetworkMode, 'off');
  assert.equal(mergeGrants(baseline, parseGrants('{"networkMode":"http-get"}')).maxNetworkMode, 'http-get');
  assert.equal(mergeGrants(baseline, parseGrants('{}')).maxNetworkMode, 'http-all');
  assert.equal(mergeGrants(baseline, parseGrants('{"networkMode":"off","maxNetworkMode":"http-get"}')).maxNetworkMode, 'http-get');
  const tight = validateConfig({ maxNetworkMode: 'http-get' });
  assert.equal(ceilingViolations(parseGrants('{"networkMode":"http-all"}'), ceilingOf(tight)).length, 1);
  assert.equal(mergeGrants(tight, parseGrants('{"networkMode":"http-all"}')).maxNetworkMode, 'http-all');
  assert.throws(() => parseGrants('{"readOnly":["/a"],"replace":{"readOnly":["/a"]}}'), /not both/);
});

test('a grant path replaced by a symlink after validation is refused at startup', () => {
  const root = mkdtempSync('/tmp/hiraishi-swap-');
  try {
    for (const d of ['project', 'session/temp', 'session/home', 'cache/sub', 'outside']) mkdirSync(`${root}/${d}`, { recursive: true });
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    const config = validateConfig({ readWrite: [`${root}/cache/sub`] });
    assert.equal(config.readWrite[0], `${root}/cache/sub`);
    assert(runtimePolicy({ ...input, mode: 'off', config }).filesystem.allowWrite?.some(entry => (typeof entry === 'string' ? entry : entry.path) === `${root}/cache/sub`));
    rmSync(`${root}/cache/sub`, { recursive: true, force: true });
    symlinkSync(`${root}/outside`, `${root}/cache/sub`);
    assert.throws(() => runtimePolicy({ ...input, mode: 'off', config }), /changed since it was validated/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('starting with the baseline keeps the restrictions the request asked for', () => {
  const root = mkdtempSync('/tmp/hiraishi-baseline-');
  try {
    for (const dir of ['docs', 'docs/sub', 'cache', 'secret']) mkdirSync(`${root}/${dir}`);
    const baseline = validateConfig({ networkMode: 'http-get', maxNetworkMode: 'http-all', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`], hostCommands: [{ name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [{ name: 'run', argv: ['run', '{hiraishi}', '{grants}'] }] }] });
    const request = parseGrants(JSON.stringify({
      maxNetworkMode: 'off', readOnly: [`${root}/secret`], readWrite: [`${root}/secret`],
      denyRead: [`${root}/docs/secret`], noHostCommands: true,
    }));
    const kept = restrictGrants(baseline, request);
    assert.equal(kept.maxNetworkMode, 'off');
    assert.equal(kept.networkMode, 'off');
    assert.deepEqual(kept.readOnly, [`${root}/docs`]);
    assert.deepEqual(kept.readWrite, [`${root}/cache`]);
    assert(kept.denyRead.includes(`${root}/docs/secret`));
    assert.equal(kept.hostCommands, undefined);
    assert.equal(baseline.hostCommands?.length, 1);
    assert.deepEqual(restrictGrants(baseline, parseGrants(JSON.stringify({ replace: { readOnly: [`${root}/docs/sub`] } }))).readOnly, [`${root}/docs/sub`]);
    const widened = parseGrants(JSON.stringify({ replace: { readOnly: ['/etc'] } }));
    assert.deepEqual(restrictGrants(baseline, widened).readOnly, [`${root}/docs`]);
    assert.deepEqual(restrictGrants(baseline, parseGrants('{}')).readOnly, [`${root}/docs`]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a grant ceiling clamps the startup mode and must not contradict it', () => {
  const baseline = validateConfig({ networkMode: 'http-get', maxNetworkMode: 'http-all' });
  const capped = mergeGrants(baseline, parseGrants('{"maxNetworkMode":"off"}'));
  assert.equal(capped.networkMode, 'off');
  assert.equal(capped.maxNetworkMode, 'off');
  assert.throws(() => parseGrants('{"networkMode":"http-all","maxNetworkMode":"http-get"}'), /cannot exceed maxNetworkMode/);
  assert.throws(() => parseGrants('{"cwd":"relative"}'), /cwd must be an absolute/);
  assert.throws(() => parseGrants('{"noHostCommands":"yes"}'), /noHostCommands must be a boolean/);
});

test('workspace narrowing requires an existing directory inside the parent workspace', () => {
  const root = mkdtempSync('/tmp/hiraishi-workspace-');
  try {
    for (const dir of ['project', 'project/sub', 'project/other', 'outside']) mkdirSync(`${root}/${dir}`);
    symlinkSync(`${root}/outside`, `${root}/project/escape`);
    symlinkSync(`${root}/project/sub`, `${root}/project/alias`);
    assert.equal(validateWorkspace(`${root}/project/sub`, `${root}/project`), `${root}/project/sub`);
    assert.equal(validateWorkspace(`${root}/project/alias`, `${root}/project`), `${root}/project/sub`);
    assert.equal(validateWorkspace(`${root}/project`, `${root}/project`), `${root}/project`);
    for (const value of [`${root}/outside`, `${root}/project/escape`, `${root}/project/missing`, `${root}/project/other/file`, 'relative', `${root}/project/*`])
      assert.throws(() => validateWorkspace(value, `${root}/project`), /Invalid workspace/);
    assert.throws(() => validateWorkspace(`${root}/project/sub`, `${root}/project/missing`), /outside the parent working directory/);
    assert.throws(() => parseGrants(JSON.stringify({ workspace: `${root}/project/sub` })), /unknown setting workspace/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('delegated sessions can drop host commands and pin their workspace', () => {
  const root = mkdtempSync('/tmp/hiraishi-delegated-');
  try {
    mkdirSync(`${root}/work`);
    const command = { name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [{ name: 'run', argv: ['run', '{name}', '{cwd}', '{hiraishi}', '{grants}', '{task}'] }] };
    const baseline = validateConfig({ hostCommands: [command] });
    const grants = parseGrants(JSON.stringify({ cwd: `${root}/work`, noHostCommands: true }));
    assert.equal(grants.expectedCwd, `${root}/work`);
    const merged = mergeGrants(baseline, grants);
    assert.equal(merged.hostCommands, undefined);
    assert.deepEqual(mergeGrants(baseline, parseGrants('{}')).hostCommands, baseline.hostCommands);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('host commands are validated and command-line keep-lists name configured commands', () => {
  const command = { name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [{ name: 'run', argv: ['run', '--name', '{name}', 'pi', '{hiraishi}', '--hiraishi-grants', '{grants}', '{task}'] }] };
  assert.equal(validateConfig({ hostCommands: [command] }).hostCommands?.[0]?.name, 'hc');
  assert.deepEqual(validateConfig({ hostCommands: [{ ...command, env: ['HOME', 'AUTH_TOKEN'] }] }).hostCommands?.[0]?.env, ['HOME', 'AUTH_TOKEN']);
  for (const value of [
    { hostCommands: {} }, { hostCommands: [{ ...command, name: 'HC' }] }, { hostCommands: [command, command] },
    { hostCommands: [{ ...command, path: 'hc' }] }, { hostCommands: [{ ...command, operations: [] }] },
    { hostCommands: [{ ...command, starts: 'send' }] },
    { hostCommands: [{ ...command, env: 'HOME' }] },
    { hostCommands: [{ ...command, env: ['HOME', 42] }] },
    { hostCommands: [{ ...command, env: ['HOME', '1TOKEN'] }] },
    { hostCommands: [{ ...command, env: ['HOME', 'BAD-NAME'] }] },
    { hostCommands: [{ ...command, env: ['HOME', ''] }] },
    { hostCommands: [{ ...command, operations: [{ name: 'run', argv: ['run', '{shell}'] }] }] },
    { hostCommands: [{ ...command, operations: [{ name: 'run', argv: [] }] }] },
    { hostCommands: [{ ...command, operations: [{ name: 'run', argv: ['run', '--max={timeout}'] }] }] },
    { hostCommands: [{ ...command, operations: [{ name: 'run', argv: ['run', '{name}', '{task}'] }] }] },
  ]) assert.throws(() => validateConfig(value));
  assert.deepEqual(parseGrants(JSON.stringify({ hostCommands: ['hc', 'hc'] })).hostCommands, ['hc']);
  for (const value of [{ hostCommands: 'hc' }, { hostCommands: ['Bad Name'] }, { hostCommands: Array(17).fill('hc') }])
    assert.throws(() => parseGrants(JSON.stringify(value)), /hostCommands must be an array/);
  assert.throws(() => parseGrants(JSON.stringify({ env: ['HOME'] })), /unknown setting env/);
});



test('delegable host commands are explicit and never start another child', () => {
  const command = { name: 'itest', path: '/usr/bin/itest', operations: [{ name: 'run', argv: ['run', '{cwd}', '{task}'] }] };
  assert.equal(validateConfig({ hostCommands: [{ ...command, delegable: true }] }).hostCommands?.[0]?.delegable, true);
  assert.equal(validateConfig({ hostCommands: [{ ...command, delegable: false }] }).hostCommands?.[0]?.delegable, undefined);
  assert.throws(() => validateConfig({ hostCommands: [{ ...command, delegable: 'yes' }] }), /delegable: use a boolean/);
  assert.throws(() => validateConfig({ hostCommands: [{ ...command, starts: 'run', delegable: true, operations: [{ name: 'run', argv: ['run', '{grants}'] }] }] }), /cannot be delegable and start another child/);
  for (const placeholder of ['{hiraishi}', '{grants}'])
    assert.throws(() => validateConfig({ hostCommands: [{ ...command, delegable: true, operations: [{ name: 'run', argv: ['run', placeholder] }] }] }), /delegable and cannot use \{hiraishi\} or \{grants\}/);
});

test('host command keep-lists only narrow and reject unknown or re-delegating commands', () => {
  const itest = { name: 'itest', path: '/usr/bin/itest', delegable: true, operations: [{ name: 'run', argv: ['run', '{cwd}', '{task}'] }] };
  const other = { name: 'other', path: '/usr/bin/other', operations: [{ name: 'run', argv: ['run'] }] };
  const hc = { name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [{ name: 'run', argv: ['run', '{hiraishi}', '{grants}'] }] };
  const baseline = validateConfig({ hostCommands: [itest, other, hc] });
  const kept = mergeGrants(baseline, parseGrants(JSON.stringify({ noHostCommands: true, hostCommands: ['itest'] })));
  assert.deepEqual(kept.hostCommands?.map(command => command.name), ['itest']);
  assert.deepEqual(mergeGrants(baseline, parseGrants(JSON.stringify({ hostCommands: ['itest'] }))).hostCommands?.map(command => command.name), ['itest']);
  assert.equal(mergeGrants(baseline, parseGrants(JSON.stringify({ noHostCommands: true, hostCommands: [] }))).hostCommands, undefined);
  assert.equal(mergeGrants(baseline, parseGrants(JSON.stringify({ noHostCommands: true }))).hostCommands, undefined);
  assert.deepEqual(mergeGrants(baseline, parseGrants('{}')).hostCommands?.map(command => command.name), ['itest', 'other', 'hc']);
  assert.throws(() => mergeGrants(baseline, parseGrants(JSON.stringify({ hostCommands: ['missing'] }))), /unknown host command missing/);
  assert.throws(() => mergeGrants(baseline, parseGrants(JSON.stringify({ hostCommands: ['hc'] }))), /starts another child and cannot be delegated/);
  assert.throws(() => mergeGrants(validateConfig({ hostCommands: [itest] }), parseGrants(JSON.stringify({ hostCommands: ['other'] }))), /unknown host command other/);
  const restricted = restrictGrants(baseline, parseGrants(JSON.stringify({ noHostCommands: true, hostCommands: ['itest'] })));
  assert.deepEqual(restricted.hostCommands?.map(command => command.name), ['itest']);
});

test('grants are canonicalized so a later symlink swap cannot widen the grant', () => {
  const root = mkdtempSync('/tmp/hiraishi-grants-link-');
  try {
    for (const d of ['docs', 'docs/inner', 'outside']) mkdirSync(`${root}/${d}`);
    symlinkSync(`${root}/docs/inner`, `${root}/docs/link`);
    const baseline = validateConfig({ readOnly: [`${root}/docs`] });
    const grants = parseGrants(JSON.stringify({ readOnly: [`${root}/docs/link`] }));
    assert.deepEqual(ceilingViolations(grants, ceilingOf(baseline)), []);
    assert.deepEqual(mergeGrants(baseline, grants).readOnly, [`${root}/docs`, `${root}/docs/inner`]);
    const escaping = parseGrants(JSON.stringify({ readOnly: [`${root}/outside`] }));
    assert.equal(ceilingViolations(escaping, ceilingOf(baseline)).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('configured path ceilings accept grants without granting them to the session', () => {
  const root = mkdtempSync('/tmp/hiraishi-path-ceiling-');
  try {
    for (const dir of ['project', 'docs', 'secret', 'cache']) mkdirSync(`${root}/${dir}`);
    const baseline = validateConfig({
      readOnly: [`${root}/docs`], maxReadOnly: [`${root}/secret`], maxReadWrite: [`${root}/cache`],
    });
    assert.deepEqual(baseline.maxReadOnly, [`${root}/secret`]);
    assert.deepEqual(baseline.maxReadWrite, [`${root}/cache`]);
    assert.deepEqual(baseline.readOnly, [`${root}/docs`]);
    assert.deepEqual(baseline.readWrite, []);
    assert.throws(() => validateConfig({ maxReadOnly: ['relative'] }));
    assert.throws(() => validateConfig({ maxReadWrite: [`${root}/*`] }));
    assert.throws(() => validateConfig({ maxReadOnly: [42] }));

    const ceiling = ceilingOf(baseline, `${root}/project`);
    assert.deepEqual(ceiling.readOnly, [`${root}/docs`, `${root}/secret`, `${root}/cache`, `${root}/project`]);
    assert.deepEqual(ceiling.readWrite, [`${root}/cache`, `${root}/project`]);

    const inside = parseGrants(JSON.stringify({ readOnly: [`${root}/secret`, `${root}/cache`] }));
    assert.deepEqual(ceilingViolations(inside, ceiling), []);
    const writeCeiling = parseGrants(JSON.stringify({ readWrite: [`${root}/cache`] }));
    assert.deepEqual(ceilingViolations(writeCeiling, ceiling), []);
    assert.equal(ceilingViolations(parseGrants(JSON.stringify({ readWrite: [`${root}/secret`] })), ceiling).length, 1);
    assert.equal(ceilingViolations(parseGrants(JSON.stringify({ readOnly: [`${root}/other`] })), ceiling).length, 1);

    const merged = mergeGrants(baseline, inside);
    assert.deepEqual(merged.maxReadOnly, [`${root}/secret`]);
    assert.deepEqual(merged.maxReadWrite, [`${root}/cache`]);
    assert.deepEqual(merged.readOnly, [`${root}/docs`, `${root}/secret`, `${root}/cache`]);
    assert.deepEqual(merged.readWrite, []);

    const restricted = restrictGrants(baseline, parseGrants(JSON.stringify({ noHostCommands: true })));
    assert.deepEqual(restricted.maxReadOnly, []);
    assert.deepEqual(restricted.maxReadWrite, []);
    assert.deepEqual(restricted.readOnly, [`${root}/docs`]);

    const command = { name: 'hc', path: '/usr/bin/hc', starts: 'run', operations: [{ name: 'run', argv: ['run', '{grants}'] }] };
    const delegated = mergeGrants(validateConfig({ ...baseline, hostCommands: [command] }), parseGrants(JSON.stringify({ noHostCommands: true })));
    assert.equal(delegated.hostCommands, undefined);
    assert.deepEqual(delegated.maxReadOnly, [], 'a delegated child must not inherit its own configuration ceiling');
    assert.deepEqual(delegated.maxReadWrite, []);

    assert.throws(() => parseGrants(JSON.stringify({ maxReadWrite: [`${root}/cache`] })), /configuration-only/);
    assert(restrictGrants(baseline, parseGrants('{}')).maxReadWrite.includes(`${root}/cache`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the authz state directory and audit log are denied by the sandbox when the gate is on', () => {
  const root = mkdtempSync('/tmp/hiraishi-authz-policy-');
  for (const d of ['project', 'session', 'session/temp', 'session/home', 'state']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = {
      cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`,
      runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt',
    };
    const off = runtimePolicy({ ...input, mode: 'off', config: validateConfig({ readWrite: [`${root}/project`] }) });
    const state = `${root}/state`;
    const authzConfig = validateConfig({
      readWrite: [`${root}/project`],
      authz: { enabled: true, stateDir: state, limits: { copyFiles: 1, copyBytes: 1, maxAuthorizationsPerTask: 1 } },
    });
    const on = runtimePolicy({ ...input, mode: 'off', config: authzConfig, authzState: authzDirectories(authzConfig) });
    const pathOf = (entry: string | { path: string }) => typeof entry === 'string' ? entry : entry.path;
    assert.equal(off.filesystem.denyRead.some(entry => pathOf(entry) === state), false);
    // The gate's own records are host state: a child that a user widened to the state directory must not rewrite them.
    assert.equal(on.filesystem.denyRead.some(entry => pathOf(entry) === state), true);
    assert.equal(on.filesystem.denyWrite.some(entry => pathOf(entry) === state), true);
    // The per-process instance directory is what actually holds the log; the state directory above it is denied too.
    assert.equal(on.filesystem.denyRead.some(entry => pathOf(entry) === authzDirectories(authzConfig).auditPath), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child learns which session started it from its grants, and the gate fields come together or not at all', () => {
  const gate = { auditPath: '/tmp/audit.jsonl', stateDir: '/tmp', authorizationId: 'auth-' + 'a'.repeat(16) };
  assert.equal(parseGrants('{}').parent, undefined);
  assert.deepEqual(parseGrants(JSON.stringify({ parent: {} })).parent, {});
  assert.deepEqual(parseGrants(JSON.stringify({ parent: { gate } })).parent, { gate });
  for (const value of [
    { parent: true }, { parent: { other: 1 } }, { parent: { gate: { auditPath: '/tmp/a.jsonl' } } },
    { parent: { gate: { ...gate, auditPath: 'relative' } } }, { parent: { gate: { ...gate, authorizationId: 'x' } } },
    { parent: { gate: { ...gate, extra: 1 } } },
  ]) assert.throws(() => parseGrants(JSON.stringify(value)), /parent/, JSON.stringify(value));
  // A child that the user starts with baseline permissions is still a child: the operator's opt-in stays its parent's.
  assert.equal(restrictGrants(validateConfig({ allowCwdGitWrite: true }), parseGrants(JSON.stringify({ parent: {} }))).allowCwdGitWrite, undefined);
});


test('a writable root inside repository metadata is refused, and every git directory below a writable root is denied whole', () => {
  const root = mkdtempSync('/tmp/hiraishi-git-roots-');
  for (const d of ['project/.git/hooks', 'extra/.Git', 'extra/sub/.git', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    assert.throws(() => sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/project/.git/hooks`] }) }), /repository metadata/);
    const paths = sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra`] }) });
    for (const path of [`${root}/project/.git`, `${root}/extra/.Git`, `${root}/extra/sub/.git`]) assert.equal(paths.binds.denyWrite.includes(path), true, path);
    // The roots themselves stay writable: the denies are inside them.
    assert.deepEqual(paths.roots.write.slice(0, 2), [`${root}/project`, `${root}/extra`]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('allowCwdGitWrite is the operator\'s alone: a caller cannot request it and a delegated child does not inherit it', () => {
  const root = mkdtempSync('/tmp/hiraishi-git-optin-policy-');
  for (const d of ['project/.git', 'project/nested/.git', 'extra/.git', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    assert.throws(() => validateConfig({ allowCwdGitWrite: 'yes' }), /allowCwdGitWrite/);
    assert.equal('allowCwdGitWrite' in validateConfig({ allowCwdGitWrite: false }), false);
    assert.throws(() => parseGrants(JSON.stringify({ allowCwdGitWrite: true })), /configuration-only/);
    const baseline = validateConfig({ readWrite: [`${root}/extra`], allowCwdGitWrite: true });
    // The user's own session keeps the switch; a host-launched child (noHostCommands) gets exactly what the parent passed.
    assert.equal(mergeGrants(baseline, parseGrants('{}')).allowCwdGitWrite, true);
    assert.equal(mergeGrants(baseline, parseGrants(JSON.stringify({ parent: {} }))).allowCwdGitWrite, undefined);
    // Dropping it does not depend on any other grant the bridge happens to send.
    assert.equal(mergeGrants(baseline, parseGrants(JSON.stringify({ noHostCommands: true }))).allowCwdGitWrite, true);
    // Only the working directory's own repository is left writable.
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    const denied = sandboxPaths({ ...input, config: baseline }).binds.denyWrite;
    assert.equal(denied.includes(`${root}/project/.git`), false);
    assert.equal(denied.includes(`${root}/project/nested/.git`), true);
    assert.equal(denied.includes(`${root}/extra/.git`), true);
    assert.equal(sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra`] }) }).binds.denyWrite.includes(`${root}/project/.git`), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('allowCwdGitWrite keeps exactly the working directory\'s .git directory, decided from the path alone', () => {
  const root = mkdtempSync('/tmp/hiraishi-git-keep-');
  for (const d of ['project/.git', 'project/vendor/lib/.git', 'extra/.git', 'worktree', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    const config = validateConfig({ readWrite: [`${root}/extra`], allowCwdGitWrite: true });
    // A commondir written into the working directory's .git (which the sandbox may write) points at other repositories;
    // the next session must not leave those writable.
    writeFileSync(`${root}/project/.git/commondir`, `${root}/extra/.git\n`);
    const denied = sandboxPaths({ ...input, config }).binds.denyWrite;
    assert.equal(denied.includes(`${root}/project/.git`), false);
    for (const path of [`${root}/extra/.git`, `${root}/project/vendor/lib/.git`, `${root}/project/.git/hooks`, `${root}/project/.git/config`])
      assert.equal(denied.includes(path), true, path);
    // A working directory whose .git is a file (a linked worktree, a submodule) keeps its hooks and config in another
    // repository: the opt-in refuses it instead of reaching into that repository.
    writeFileSync(`${root}/worktree/.git`, `gitdir: ${root}/extra/.git\n`);
    assert.throws(() => sandboxPaths({ ...input, cwd: `${root}/worktree`, config }), /allowCwdGitWrite needs a working directory whose \.git is a directory/);
    // Without the opt-in the same working directory is fine: everything is read-only.
    assert.doesNotThrow(() => sandboxPaths({ ...input, cwd: `${root}/worktree`, config: validateConfig({ readWrite: [`${root}/extra`] }) }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a directory the walk cannot read is denied whole, because what it holds is not known', () => {
  const root = mkdtempSync('/tmp/hiraishi-git-unreadable-');
  for (const d of ['project/locked/repo/.git', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  chmodSync(`${root}/project/locked`, 0o000);
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    assert.equal(sandboxPaths({ ...input, config: validateConfig({}) }).binds.denyWrite.includes(`${root}/project/locked`), true);
  } finally { chmodSync(`${root}/project/locked`, 0o700); rmSync(root, { recursive: true, force: true }); }
});

test('a .git the scan can find but not inspect leaves the directory holding it denied', () => {
  const root = mkdtempSync('/tmp/hiraishi-git-hidden-policy-');
  for (const d of ['project', 'extra/listed/.git', 'extra/pointer', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  writeFileSync(`${root}/extra/pointer/.git`, `gitdir: ${root}/extra/elsewhere\n`);
  chmodSync(`${root}/extra/listed`, 0o444);
  chmodSync(`${root}/extra/pointer/.git`, 0o000);
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    const denied = sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra`] }) }).binds.denyWrite;
    // The entry is listed, but nothing about it can be read: the directory holding it is denied whole.
    assert.equal(denied.includes(`${root}/extra/listed`), true);
    // A gitdir file whose pointer cannot be read: where it points is unknown, so its directory is denied with it.
    assert.equal(denied.includes(`${root}/extra/pointer/.git`), true);
    assert.equal(denied.includes(`${root}/extra/pointer`), true);
  } finally { chmodSync(`${root}/extra/listed`, 0o755); chmodSync(`${root}/extra/pointer/.git`, 0o644); rmSync(root, { recursive: true, force: true }); }
});
