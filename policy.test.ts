import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { runtimePolicy as buildRuntimePolicy, normalizeHost, networkVerdict, networkRefusalReport, networkDenialActions, NETWORK_DENIAL_GUIDANCE, SUBAGENT_NETWORK_DENIAL_GUIDANCE, INHERITED_LIST_LIMIT, validateConfig, parseJsonc, parseGrants, ceilingViolations, ceilingOf, configuredNetwork, hostPath, reachedAt, exceedsNetworkCeiling, mergeGrants, networkRank, expand, restrictGrants, validateWorkspace, sandboxPaths, linkHomeGrants, startedByCaller, storeGrant, grantKey, isLoadedFrom, openReads, readBinds, READ_BIND_LIMIT, readVerdict, SandboxPathError, ObsoleteSettingError, type HostCommand } from './policy.ts';

// The runner always hands runtimePolicy the sets the session built; a policy test builds them the same way, from the same
// input, so what is asserted about the SRT policy is what a session would launch.
const runtimePolicy = (input: Omit<Parameters<typeof buildRuntimePolicy>[0], 'paths'>, hooks?: Parameters<typeof buildRuntimePolicy>[1]) =>
  buildRuntimePolicy({ ...input, paths: sandboxPaths(input) }, hooks);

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
    assert.deepEqual(sandboxPaths(input).binds.write, [input.cwd, input.temp, input.home]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a read-only workspace is read and never written, takes no write grants, and no configuration can set it', () => {
  const root = mkdtempSync('/tmp/hiraishi-readonly-workspace-');
  for (const d of ['project/cache', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, srtRoot: '/usr/lib/srt', runtimeRoot: '/opt/hiraishi', configPath: `${root}/config`, config: { ...validateConfig({}), readOnlyWorkspace: true as const } };
    const paths = sandboxPaths(input);
    assert.deepEqual(paths.binds.write, [input.temp, input.home]);
    assert(paths.binds.read.includes(input.cwd));
    assert.throws(() => sandboxPaths({ ...input, config: { ...input.config, readWrite: [`${root}/project/cache`] } }), /takes no write grants/);
    assert.throws(() => validateConfig({ readOnlyWorkspace: true }), /unknown setting readOnlyWorkspace/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('configuration rejects unknown settings and malformed grants', () => {
  for (const value of [null, [], { endpoint: 'https://classifier' }, { networkMode: 'all' }, { readOnly: ['relative'] }, { readWrite: ['/'] , unknown: true }, { denyRead: ['/tmp/*'] }, { socatPath: 'socat' }]) assert.throws(() => validateConfig(value));
  assert.deepEqual(validateConfig({}), { networkMode: 'allowlist', maxNetworkMode: 'http-all', networkAllow: [], networkDeny: [], readOnly: [], readWrite: [], maxReadOnly: [], maxReadWrite: [], denyRead: [], protectedNames: ['.git', '.pi'] });
  assert.deepEqual(parseJsonc('{/*comment*/ "url":"http://example.com", // comment\n"value":1}'), { url: 'http://example.com', value: 1 });
});
test('open HTTP sessions refuse literal IPs and localhost before the SRT DNS exemption', () => {
  for (const host of ['localhost','LOCALHOST.','a.localhost','127.0.0.1','127.1','2130706433','0x7f000001','169.254.169.254','[::1]','::ffff:127.0.0.1','[::ffff:169.254.169.254]','1.1.1.1']) assert.equal(normalizeHost(host), undefined, host);
  assert.equal(normalizeHost('example.com'), 'example.com');
  for (const host of ['*.example.com', 'example.com?', 'a*b.example.com']) assert.equal(normalizeHost(host), undefined, host);
  const denied = networkVerdict({ mode: 'off', stage: 'connect', host: 'example.com', port: 443, allow: [], deny: [] });
  const childDenied = networkVerdict({ mode: 'off', stage: 'connect', host: 'example.com', port: 443, allow: [], deny: [], delegated: true });
  assert.equal(childDenied.allow, false);
  if (!childDenied.allow) {
    assert.match(childDenied.reason, /hiraishi_request/);
    assert(!childDenied.reason.includes('/hiraishi-network'));
  }
  assert.equal(denied.allow, false);
  if (!denied.allow) {
    assert.match(denied.reason, /network mode off/);
    assert.match(denied.reason, /network\.allow/);
    assert.match(denied.reason, /hiraishi_request/);
    assert.match(denied.reason, /never change permissions yourself/);
  }
});
test('SRT policy combines method filtering with TLS and opaque tunnel refusal', async () => {
  const root = mkdtempSync('/tmp/hiraishi-policy-');
  for (const d of ['project','session','session/temp','session/home']) mkdirSync(`${root}/${d}`);
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt', config: validateConfig({}) };
    // The proxy always reports the destination and the scheme; the callback judges those, not the client's URL.
    const info = { target: { host: 'example.com', port: 443 }, scheme: 'https' as const };
    for (const mode of ['off', 'http-get', 'http-all'] as const) {
      const p = runtimePolicy({ ...input, mode });
      assert.equal(p.network.refuseOpaqueTunnels, true);
      assert.equal(p.network.requireHostMatch, true);
      assert.deepEqual(p.network.tlsTerminate?.excludeDomains, []);
      assert(p.network.deniedResolvedAddresses?.includes('10.0.0.0/8'));
      for (const method of ['GET','HEAD','POST','PUT','DELETE']) {
        const result = await p.network.filterRequest!(new Request('https://example.com', { method }), info);
        assert.equal(result.action, mode === 'http-all' || mode === 'http-get' && ['GET','HEAD'].includes(method) ? 'allow' : 'deny');
      }
      assert.equal((await p.network.filterRequest!(new Request('https://example.com', { headers: { Upgrade: 'websocket' } }), info)).action, 'deny');
    }
    const allowlisted = runtimePolicy({ ...input, mode: 'allowlist', config: validateConfig({ network: { allow: ['example.com'] } }) });
    assert.equal((await allowlisted.network.filterRequest!(new Request('https://example.com'), info)).action, 'allow');
    assert.equal((await allowlisted.network.filterRequest!(new Request('https://example.com'), { ...info, target: { host: 'other.example', port: 443 } })).action, 'deny');
    assert.equal((await allowlisted.network.filterRequest!(new Request('https://example.com'), { ...info, target: { host: 'example.com', port: 80 }, scheme: 'http' })).action, 'deny');
    assert.equal((await allowlisted.network.filterRequest!(new Request('https://example.com', { method: 'POST' }), info)).action, 'deny');
    assert.equal((await allowlisted.network.filterRequest!(new Request('https://example.com'), { ...info, unshownBody: async () => true })).action, 'deny');
    const childPolicy = runtimePolicy({ ...input, mode: 'off', delegated: true });
    const childDenied = await childPolicy.network.filterRequest!(new Request('https://example.com'), info);
    assert.equal(childDenied.action, 'deny');
    if (childDenied.action === 'deny') {
      assert.match(childDenied.reason ?? '', /hiraishi_request/);
      assert(!(childDenied.reason ?? '').includes('/hiraishi-network'));
    }
    assert.throws(() => runtimePolicy({ ...input, cwd: '/', mode: 'off' }));
    assert.throws(() => runtimePolicy({ ...input, cwd: '/usr/local', mode: 'off' }));
    assert.throws(() => runtimePolicy({ ...input, config: validateConfig({readOnly:['/tmp']}), mode: 'off' }));
    assert.throws(() => runtimePolicy({ ...input, configPath: `${root}/project/config`, mode: 'off' }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('readOnly grants are listed around and inside the writable roots, without links', () => {
  const root = mkdtempSync('/tmp/hiraishi-read-grants-');
  try {
    for (const dir of ['grant/project/nested', 'grant/project/other', 'grant/cache/sub', 'grant/cache/other', 'grant/read-only', 'outside', 'session/temp', 'session/home']) mkdirSync(`${root}/${dir}`, { recursive: true });
    const grant = `${root}/grant`;
    const config = validateConfig({ readOnly: [grant, `${grant}/read-only`, `${root}/outside`], readWrite: [`${grant}/cache/sub`] });
    symlinkSync(`${root}/outside`, `${grant}/link`);
    symlinkSync(`${root}/outside`, `${grant}/project/link`);
    const { binds, readOnly } = sandboxPaths({ cwd: `${grant}/project/nested`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt', config });
    assert.deepEqual(binds.read.filter(path => path.startsWith(`${root}/`)), binds.write, 'the session itself opens only what it can write');
    assert.deepEqual(readOnly, [`${grant}/cache/other`, `${grant}/project/other`, `${grant}/read-only`, `${root}/outside`]);
    mkdirSync(`${grant}/project/nested/deep`);
    // Everything in a writable root is readable, and what is there now may be a link later.
    assert.deepEqual(readBinds([`${grant}/project/nested`, `${grant}/project/nested/deep`], binds.write), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a directory around a writable root that cannot be listed refuses the session, and a request for it', { skip: process.getuid?.() === 0 }, () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-unlisted-'));
  for (const dir of ['tree/project', 'tree/lib', 'session/temp', 'session/home']) mkdirSync(`${root}/${dir}`, { recursive: true });
  chmodSync(`${root}/tree`, 0o311);
  try {
    const cwd = `${root}/tree/project`, configPath = `${root}/config`;
    assert.throws(() => sandboxPaths({ cwd, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt', config: validateConfig({ readOnly: [`${root}/tree`] }) }), /Cannot inspect readOnly grant/);
    assert.deepEqual(readVerdict({ path: `${root}/tree`, config: validateConfig({}), cwd, configPath, privatePaths: [], writable: [cwd], opened: [], grants: [], denied: [], now: Date.now() }), { allow: false, code: 'read-too-wide' });
    const later = { config: validateConfig({ readOnly: [`${root}/tree`] }), cwd, configPath, privatePaths: [], writable: [cwd], opened: [`${root}/tree/lib`], grants: [], denied: [], now: Date.now() };
    assert.deepEqual(readVerdict({ ...later, path: `${root}/tree` }), { allow: false, code: 'read-too-wide' }, 'it may hold something that is not open');
    assert.deepEqual(readVerdict({ ...later, path: `${root}/tree/lib` }), { allow: true, by: 'readable' });
  } finally { chmodSync(`${root}/tree`, 0o700); rmSync(root, { recursive: true, force: true }); }
});

test('a writable root inside another one is not bound by itself, and keeps its protected names', () => {
  const root = mkdtempSync('/tmp/hiraishi-nested-writes-');
  try {
    for (const dir of ['work/x/project', 'work/cache', 'other', 'session/temp', 'session/home']) mkdirSync(`${root}/${dir}`, { recursive: true });
    const { binds } = sandboxPaths({ cwd: `${root}/work/x/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt',
      config: validateConfig({ readWrite: [`${root}/work`, `${root}/work/cache`, `${root}/other`, `${root}/other`] }) });
    assert.deepEqual(binds.write, [`${root}/work`, `${root}/other`, `${root}/session/temp`, `${root}/session/home`]);
    for (const name of ['work', 'work/cache', 'work/x/project', 'other']) assert(binds.denyWrite.includes(`${root}/${name}/.git`), name);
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
    // The dictionary of host operations, its lock and its temporary files: the whole directory, not only the file.
    assert(p.credentials?.files?.some(f=>f.path===`${root}/agent/hiraishi`));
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

test('the temporary home reaches grants inside the user home and nothing else', () => {
  const root = mkdtempSync('/tmp/hiraishi-home-links-');
  for (const d of ['project', 'host-home/.local/share/mise/bin', 'host-home/.config/mise', 'host-home/.cache/tool', 'host-home/untouched', 'session/home', 'session/home2', 'outside']) mkdirSync(`${root}/${d}`, { recursive: true });
  const previous = process.env.HOME; process.env.HOME = `${root}/host-home`;
  try {
    const hostHome = realpathSync(`${root}/host-home`);
    const home = `${root}/session/home`;
    const config = validateConfig({ readOnly: ['~/.local/share', '~/.local/share/mise', '~/.config/mise', `${root}/outside`], readWrite: ['~/.cache/tool', '~/.cache/tool'] });
    linkHomeGrants([...config.readOnly, ...config.readWrite], home);
    assert.equal(readlinkSync(`${home}/.local/share`), `${hostHome}/.local/share`);
    assert.equal(realpathSync(`${home}/.local/share/mise`), `${hostHome}/.local/share/mise`);
    assert.equal(readlinkSync(`${home}/.config/mise`), `${hostHome}/.config/mise`);
    assert.equal(readlinkSync(`${home}/.cache/tool`), `${hostHome}/.cache/tool`);
    assert.deepEqual(readdirSync(home).sort(), ['.cache', '.config', '.local']);
    assert.equal(existsSync(`${home}/untouched`), false);
    // The same path twice, and the same path as both a read-only and a writable grant, still make one link: a second
    // one would fail the session that starts today.
    linkHomeGrants([`${hostHome}/.config/mise`, `${hostHome}/.config/mise`, `${hostHome}/.cache/tool`], `${root}/session/home2`);
    assert.equal(readlinkSync(`${root}/session/home2/.config/mise`), `${hostHome}/.config/mise`);
    assert.deepEqual(readdirSync(`${root}/session/home2`).sort(), ['.cache', '.config']);
  } finally { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous; rmSync(root, { recursive: true, force: true }); }
});

test('CLI grants add to the baseline, cap at maxNetworkMode, and never shrink denyRead', () => {
  const root = mkdtempSync('/tmp/hiraishi-grants-');
  try {
    mkdirSync(`${root}/docs`); mkdirSync(`${root}/docs/sub`); mkdirSync(`${root}/cache`); mkdirSync(`${root}/project`);
    const baseline = validateConfig({ networkMode: 'off', maxNetworkMode: 'http-get', readOnly: [`${root}/docs`], readWrite: [`${root}/cache`], denyRead: [`${root}/project/.env`] });
    const ceiling = ceilingOf(baseline, undefined, configuredNetwork(baseline));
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
    // A sandbox that swaps a root for a link does not carry the ceiling to where the link leads.
    const held = ceilingOf(validateConfig({ maxReadWrite: [`${root}/cache`] }), undefined, { mode: 'off', max: 'off' });
    renameSync(`${root}/cache`, `${root}/cache-moved`);
    symlinkSync(`${root}/docs`, `${root}/cache`);
    assert.equal(ceilingViolations(parseGrants(JSON.stringify({ readWrite: [`${root}/docs`] })), held).length, 1);
    assert.equal(ceilingViolations(parseGrants(JSON.stringify({ readWrite: [`${root}/cache`] })), held).length, 1);
    const home = parseGrants(JSON.stringify({ readOnly: ['~/reference'] }));
    assert.deepEqual(home.readOnly, [expand('~/reference')]);
    assert.equal(ceilingViolations(home, { network: { mode: 'off', max: 'off' }, readOnly: [expand('~/reference')], readWrite: [] }).length, 0);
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
  assert.equal(ceilingViolations(parseGrants('{"networkMode":"http-all"}'), ceilingOf(tight, undefined, configuredNetwork(tight))).length, 1);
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



test('an operation that starts {hiraishi} must pass {grants}, even for a command without starts', () => {
  const command = { name: 'hc', path: '/usr/bin/hc', operations: [{ name: 'run', argv: ['run', 'pi', '{hiraishi}', '{task}'] }] };
  assert.throws(() => validateConfig({ hostCommands: [command] }), /must pass \{grants\}/);
  const passing = { ...command, operations: [{ name: 'run', argv: ['run', 'pi', '{hiraishi}', '--hiraishi-grants', '{grants}', '{task}'] }] };
  assert.equal(validateConfig({ hostCommands: [passing] }).hostCommands?.[0]?.name, 'hc');
  // A command with starts is refused by the rule for starts, which does not look at {hiraishi} at all.
  assert.throws(() => validateConfig({ hostCommands: [{ ...command, starts: 'run' }] }), /hostCommands starts must pass \{grants\}/);
});

test('delegable host commands are explicit and never start another child', () => {
  const command = { name: 'itest', path: '/usr/bin/itest', operations: [{ name: 'run', argv: ['run', '{cwd}', '{task}'] }] };
  assert.equal(validateConfig({ hostCommands: [{ ...command, delegable: true }] }).hostCommands?.[0]?.delegable, true);
  assert.equal(validateConfig({ hostCommands: [{ ...command, delegable: false }] }).hostCommands?.[0]?.delegable, undefined);
  assert.throws(() => validateConfig({ hostCommands: [{ ...command, delegable: 'yes' }] }), /delegable: use a boolean/);
  assert.throws(() => validateConfig({ hostCommands: [{ ...command, starts: 'run', delegable: true, operations: [{ name: 'run', argv: ['run', '{grants}'] }] }] }), /cannot be delegable and start another child/);
  for (const placeholder of ['{hiraishi}', '{grants}'])
    assert.throws(() => validateConfig({ hostCommands: [{ ...command, delegable: true, operations: [{ name: 'run', argv: ['run', placeholder] }] }] }), /delegable and cannot use \{hiraishi\} or \{grants\}/);
  // The type says the same, so code that builds a command cannot make one either. npm run typecheck checks these lines.
  ({ ...command, delegable: true }) satisfies HostCommand;
  ({ ...command, starts: 'run' }) satisfies HostCommand;
  // @ts-expect-error a delegable command cannot start another child
  ({ ...command, delegable: true, starts: 'run' }) satisfies HostCommand;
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
    assert.deepEqual(ceilingViolations(grants, ceilingOf(baseline, undefined, configuredNetwork(baseline))), []);
    assert.deepEqual(mergeGrants(baseline, grants).readOnly, [`${root}/docs`, `${root}/docs/inner`]);
    const escaping = parseGrants(JSON.stringify({ readOnly: [`${root}/outside`] }));
    assert.equal(ceilingViolations(escaping, ceilingOf(baseline, undefined, configuredNetwork(baseline))).length, 1);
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

    const ceiling = ceilingOf(baseline, `${root}/project`, configuredNetwork(baseline));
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
    const delegated = mergeGrants({ ...baseline, hostCommands: [command] }, parseGrants(JSON.stringify({ noHostCommands: true })));
    assert.equal(delegated.hostCommands, undefined);
    assert.deepEqual(delegated.maxReadOnly, [], 'a delegated child must not inherit its own configuration ceiling');
    assert.deepEqual(delegated.maxReadWrite, []);

    assert.throws(() => parseGrants(JSON.stringify({ maxReadWrite: [`${root}/cache`] })), /configuration-only/);
    assert(restrictGrants(baseline, parseGrants('{}')).maxReadWrite.includes(`${root}/cache`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a child learns which session started it, and keeps the names that session protects', () => {
  assert.equal(parseGrants('{}').parent, undefined);
  assert.deepEqual(parseGrants(JSON.stringify({ parent: { protectedNames: ['.git', '.pi'] } })).parent, { protectedNames: ['.git', '.pi'] });
  assert.deepEqual(parseGrants(JSON.stringify({ parent: { protectedNames: ['.git'], writeRoots: ['/w', '/w', '/c'], cwd: '/w' } })).parent, { protectedNames: ['.git'], writeRoots: ['/w', '/c'], cwd: '/w' });
  assert.throws(() => parseGrants(JSON.stringify({ parent: { protectedNames: ['.git'], cwd: 'w' } })), /parent.cwd/);
  assert.throws(() => parseGrants(JSON.stringify({ parent: { protectedNames: ['.git'], writeRoots: Array.from({ length: 257 }, (_, i) => `/w${i}`) } })), /at most 256/);
  for (const value of [{ parent: true }, { parent: {} }, { parent: { other: 1 } }, { parent: { protectedNames: ['a/b'] } },
    { parent: { protectedNames: ['.git'], writeRoots: 'x' } }, { parent: { protectedNames: ['.git'], writeRoots: ['relative'] } }])
    assert.throws(() => parseGrants(JSON.stringify(value)), /parent/, JSON.stringify(value));
  // The child reads a different configuration, so its own names alone would drop what its parent protects.
  const childBaseline = validateConfig({ protectedNames: ['.svn'] });
  const child = mergeGrants(childBaseline, parseGrants(JSON.stringify({ parent: { protectedNames: ['.git', '.pi', '.hg'] } })));
  assert.deepEqual(child.protectedNames, ['.git', '.pi', '.hg', '.svn']);
  assert.equal(child.parentWriteRoots, undefined);
  assert.deepEqual(mergeGrants(childBaseline, parseGrants(JSON.stringify({ parent: { protectedNames: ['.git'], writeRoots: ['/w'] } }))).parentWriteRoots, ['/w']);
  // Without the marker the session keeps exactly its own names.
  assert.deepEqual(mergeGrants(childBaseline, parseGrants('{}')).protectedNames, ['.svn']);
});

test('the route a parent passes reaches the child parsed, and never the configuration or the runner', () => {
  const route = { socket: '/tmp/hiraishi-route-x/route.sock', token: 'a'.repeat(64) };
  const parsed = parseGrants(JSON.stringify({ parent: { protectedNames: ['.git'], route } }));
  assert.deepEqual(parsed.parent, { protectedNames: ['.git'], route });
  // The route is held by the extension, not merged into the configuration the sandbox and the runner read.
  const config = mergeGrants(validateConfig({}), parsed);
  assert.equal((config as unknown as Record<string, unknown>).parent, undefined);
  assert.equal(JSON.stringify(config).includes(route.token), false);
  assert.equal(JSON.stringify(config).includes(route.socket), false);
  for (const value of [
    { parent: { protectedNames: ['.git'], route: { socket: 'relative/sock', token: 'a'.repeat(64) } } },
    { parent: { protectedNames: ['.git'], route: { socket: `/tmp/${'x'.repeat(108)}`, token: 'a'.repeat(64) } } },
    { parent: { protectedNames: ['.git'], route: { socket: '/tmp/a\u0000b', token: 'a'.repeat(64) } } },
    { parent: { protectedNames: ['.git'], route: { socket: '/tmp/sock', token: 'A'.repeat(64) } } },
    { parent: { protectedNames: ['.git'], route: { socket: '/tmp/sock', token: 'a'.repeat(63) } } },
    { parent: { protectedNames: ['.git'], route: { socket: '/tmp/sock', token: 'g'.repeat(64) } } },
    { parent: { protectedNames: ['.git'], route: { socket: '/tmp/sock' } } },
    { parent: { protectedNames: ['.git'], route: { socket: '/tmp/sock', token: 'a'.repeat(64), extra: 1 } } },
    { parent: { protectedNames: ['.git'], route: 'x' } },
  ])
    assert.throws(() => parseGrants(JSON.stringify(value)), /parent\.route/, JSON.stringify(value));
  // Exactly 107 bytes of socket path is accepted; 108 is not.
  assert.equal(parseGrants(JSON.stringify({ parent: { protectedNames: ['.git'], route: { socket: `/tmp/${'x'.repeat(102)}`, token: 'a'.repeat(64) } } })).parent?.route?.socket.length, 107);
});

test('protected names keep their entries out of reach below every writable root, existing or not', () => {
  const root = mkdtempSync('/tmp/hiraishi-protected-roots-');
  for (const d of ['project/.git/hooks', 'project/nested/deep/.Pi', 'project/.pi/extensions', 'extra/.Git', 'extra/sub/.git', 'extra/.hg', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    assert.throws(() => sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/project/.git/hooks`] }) }), /protected path/);
    mkdirSync(`${root}/extra/.pi`, { recursive: true });
    assert.throws(() => sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra/.pi`] }) }), /protected path/);
    const paths = sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra`] }) });
    for (const path of [
      // The name under each writable root is out of reach whether or not it exists: this is what stops `git init`.
      `${root}/project/.git`, `${root}/project/.pi`, `${root}/extra/.git`, `${root}/extra/.pi`,
      // Entries with a protected name down to three levels below a root are denied whole, in any case spelling.
      `${root}/project/.git/hooks`.replace('/hooks', ''), `${root}/project/nested/deep/.Pi`, `${root}/project/.pi/extensions`.replace('/extensions', ''),
      `${root}/extra/.Git`, `${root}/extra/sub/.git`,
    ]) assert.equal(paths.binds.denyWrite.includes(path), true, path);
    // The writable roots stay writable: the denies are inside them.
    assert.deepEqual(paths.binds.write.slice(0, 2), [`${root}/project`, `${root}/extra`]);
    // Nothing deeper than three levels is found, and a name added to the configuration is protected like the defaults.
    mkdirSync(`${root}/project/a/b/c/.pi`, { recursive: true });
    mkdirSync(`${root}/project/a/b/.hg`, { recursive: true });
    assert.equal(sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra`] }) }).binds.denyWrite.includes(`${root}/project/a/b/c/.pi`), false);
    const withHg = sandboxPaths({ ...input, config: validateConfig({ readWrite: [`${root}/extra`], protectedNames: ['.git', '.pi', '.hg'] }) });
    assert.equal(withHg.binds.denyWrite.includes(`${root}/extra/.hg`), true);
    assert.equal(withHg.binds.denyWrite.includes(`${root}/project/a/b/.hg`), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a protected name that is a symlink refuses the session, and the names themselves are validated', () => {
  const root = mkdtempSync('/tmp/hiraishi-protected-symlink-');
  for (const d of ['project', 'real', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  symlinkSync(`${root}/real`, `${root}/project/.pi`);
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt' };
    assert.throws(() => sandboxPaths({ ...input, config: validateConfig({}) }), /protected name that is a symlink/);
    // A symlinked entry with an unprotected name is only a directory the walk does not descend into.
    assert.doesNotThrow(() => sandboxPaths({ ...input, config: validateConfig({ protectedNames: ['.hg'] }) }));
    assert.deepEqual(validateConfig({}).protectedNames, ['.git', '.pi']);
    assert.deepEqual(validateConfig({ protectedNames: ['.hg'] }).protectedNames, ['.hg']);
    for (const value of [['a/b'], ['..'], ['.'], [''], [42], 'hg', Array.from({ length: 17 }, (_, i) => `.n${i}`)])
      assert.throws(() => validateConfig({ protectedNames: value }), /protectedNames/, JSON.stringify(value));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('allowCwdGitWrite is gone, and a configuration that still carries it stops with guidance', () => {
  assert.throws(() => validateConfig({ allowCwdGitWrite: true }), (error: Error) =>
    error instanceof ObsoleteSettingError && /hostCommands/.test(error.message) && /removed/.test(error.message));
  assert.throws(() => validateConfig({ allowCwdGitWrite: false }), ObsoleteSettingError);
  assert.throws(() => parseGrants(JSON.stringify({ allowCwdGitWrite: true })), /was removed/);
});

test('a ceiling checks a requested network mode against the maximum, not the mode the session has now', () => {
  const config = validateConfig({ networkMode: 'off', maxNetworkMode: 'http-get' });
  const ceiling = ceilingOf(config, undefined, configuredNetwork(config));
  assert.equal(ceilingViolations(parseGrants('{"networkMode":"http-get"}'), ceiling).length, 0);
  assert.equal(ceilingViolations(parseGrants('{"networkMode":"http-all"}'), ceiling).length, 1);
  assert.equal(exceedsNetworkCeiling('http-get', 'off'), true);
  assert.equal(exceedsNetworkCeiling('http-get', 'http-get'), false);
  assert.equal(exceedsNetworkCeiling(undefined, 'off'), false);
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

test('a protected entry the walk can find but not inspect is still denied', () => {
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
    // A protected entry is denied whole, and the directory holding it stays writable: nothing inside it is followed.
    assert.equal(denied.includes(`${root}/extra/pointer/.git`), true);
    assert.equal(denied.includes(`${root}/extra/pointer`), false);
  } finally { chmodSync(`${root}/extra/listed`, 0o755); chmodSync(`${root}/extra/pointer/.git`, 0o644); rmSync(root, { recursive: true, force: true }); }
});

test('the network configuration takes destination lists and refuses anything that is not a public name', () => {
  const configured = validateConfig({ network: { allow: ['Registry.NPMJS.org.', 'registry.npmjs.org'], deny: ['Tracker.Example'] } });
  assert.deepEqual(configured.networkAllow, ['registry.npmjs.org']);
  assert.deepEqual(configured.networkDeny, ['tracker.example']);
  assert.deepEqual(validateConfig({ network: {} }).networkAllow, []);
  assert.equal(validateConfig({ networkMode: 'off' }).networkMode, 'off');
  assert.equal(validateConfig({}).networkMode, 'allowlist');
  assert.equal(validateConfig({ maxNetworkMode: 'off' }).networkMode, 'off', 'a lowered ceiling alone must not contradict the default mode');
  assert.equal(validateConfig({ maxNetworkMode: 'http-get' }).networkMode, 'allowlist');
  assert(networkRank('off') < networkRank('allowlist'));
  assert(networkRank('allowlist') < networkRank('http-get'));
  assert.equal(exceedsNetworkCeiling('allowlist', 'off'), true);
  assert.equal(exceedsNetworkCeiling('allowlist', 'allowlist'), false);
  assert.equal(exceedsNetworkCeiling('http-get', 'allowlist'), true);
  assert.throws(() => validateConfig({ networkMode: 'http-get', maxNetworkMode: 'allowlist' }), /cannot exceed/);
  for (const value of [
    { network: 'example.com' }, { network: [] }, { network: null }, { network: { allow: 'example.com' } },
    { network: { allow: [1] } }, { network: { allow: ['127.0.0.1'] } }, { network: { deny: ['localhost'] } },
    { network: { allow: ['singlelabel'] } }, { network: { allow: ['a.example.com:8443'] } },
    { network: { allow: ['https://example.com'] } }, { network: { allow: ['.example.com'] } },
    { network: { allow: ['a..example.com'] } }, { network: { allow: ['*.example.com'] } }, { network: { deny: ['example.com?'] } }, { network: { allow: Array.from({ length: 65 }, (_, i) => `h${i}.example.com`) } },
    { network: { allow: [], extra: true } },
  ]) assert.throws(() => validateConfig(value));
  assert.throws(() => parseGrants(JSON.stringify({ network: { allow: ['evil.example'] } })), /configuration-only/);
  // The internal field names are not settings: a configuration cannot set the lists under them.
  assert.throws(() => validateConfig({ networkAllow: ['registry.example'] }), /unknown setting networkAllow/);
  assert.throws(() => validateConfig({ networkDeny: ['tracker.example'] }), /unknown setting networkDeny/);
});

test('one decision function admits only the configured destinations, in every mode', () => {
  const allow = ['registry.example'];
  const query = (over: Record<string, unknown> = {}) => networkVerdict({
    mode: 'allowlist', stage: 'request', host: 'registry.example', port: 443, method: 'GET', tls: true, allow, deny: [], ...over,
  } as Parameters<typeof networkVerdict>[0]);
  const reason = (over: Record<string, unknown> = {}) => { const verdict = query(over); return verdict.allow ? '' : verdict.reason; };
  assert.equal(query().allow, true);
  assert.equal(query({ host: 'other.example' }).allow, false);
  assert.equal(query({ stage: 'connect', port: 443 }).allow, true);
  assert.equal(query({ stage: 'connect', host: 'other.example', port: 443 }).allow, false, 'a host outside the list is refused at the connection');
  assert.match(reason({ stage: 'connect', host: 'other.example', port: 443 }), /not in the allow list/);
  assert.equal(query({ stage: 'connect', port: 8443 }).allow, false);
  assert.match(reason({ stage: 'connect', port: 8443 }), /port 443 only/);
  assert.equal(query({ stage: 'connect', port: 8443, mode: 'http-get' }).allow, true, 'http-get keeps its own ports');
  assert.equal(query({ stage: 'connect', port: 8443, mode: 'http-all' }).allow, true);
  assert.equal(query({ stage: 'connect', host: '127.0.0.1' }).allow, false);
  assert.match(reason({ stage: 'connect', host: '127.0.0.1' }), /public DNS hostname/);
  assert.equal(query({ deny: ['registry.example'] }).allow, false, 'deny wins over the list');
  assert.equal(query({ mode: 'http-all', deny: ['registry.example'] }).allow, false, 'deny wins in every mode');
  assert.match(reason({ mode: 'http-all', deny: ['registry.example'] }), /deny list/);
  assert.equal(query({ mode: 'http-all', host: 'any.example', method: 'POST' }).allow, true);
  assert.equal(query({ mode: 'http-get', host: 'any.example', method: 'POST' }).allow, false);
  for (const mode of ['allowlist', 'http-get', 'http-all'] as const) {
    assert.equal(query({ mode, host: 'any.example', method: 'GET', hasBody: true }).allow, false, mode);
    assert.match(reason({ mode, host: 'any.example', method: 'GET', hasBody: true }), /with a body/, mode);
    assert.equal(query({ mode, host: 'any.example', method: 'HEAD', upgraded: true }).allow, false, mode);
    assert.equal(query({ mode, host: 'localhost' }).allow, false, mode);
  }
  assert.equal(query({ mode: 'off' }).allow, false);
  assert.match(reason({ mode: 'off' }), /external network is disabled/);
  assert.equal(query({ tls: false, port: 80 }).allow, false, 'the list admits terminated HTTPS only');
  assert.match(reason({ tls: false, port: 80 }), /port 443 only/);
  assert.equal(query({ host: undefined }).allow, false, 'a destination the proxy did not report is refused');
  assert.equal(query({ method: 'CONNECT' }).allow, false);
  assert.equal(query({ method: 'POST' }).allow, false, 'allowlist never carries a body-bearing method');
  assert.match(reason({ host: 'other.example', delegated: true }), /hiraishi_request/);
});

test('the request hook hands the proxy info to the rules and reports each refusal with its classification', async () => {
  const root = mkdtempSync('/tmp/hiraishi-refusal-');
  for (const d of ['project', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, configPath: `${root}/config`, runtimeRoot: '/opt/hiraishi', srtRoot: '/usr/lib/srt', config: validateConfig({}), mode: 'allowlist' as const };
    const refusals: { code: string; stage: string; target: string }[] = [];
    const hooks = { onRefusal: (code: string, target: string) => { refusals.push({ code, stage: 'request', target }); } };
    const policy = runtimePolicy({ ...input, config: validateConfig({ network: { allow: ['example.com'] } }) }, hooks);
    const info = { target: { host: 'example.com', port: 443 }, scheme: 'https' as const };
    assert.deepEqual(await policy.network.filterRequest!(new Request('https://example.com/'), info), { action: 'allow' });
    assert.deepEqual(refusals, [], 'an admitted request reports nothing');
    // The destination the proxy reported decides, not the client's URL.
    assert.equal((await policy.network.filterRequest!(new Request('https://example.com/'), { ...info, target: { host: 'other.example', port: 443 } })).action, 'deny');
    assert.deepEqual(refusals, [{ code: 'not-listed', stage: 'request', target: 'other.example' }]);
    refusals.length = 0;
    assert.equal((await policy.network.filterRequest!(new Request('https://example.com/'), { ...info, target: { host: 'example.com', port: 80 }, scheme: 'http' })).action, 'deny');
    assert.deepEqual(refusals, [{ code: 'port', stage: 'request', target: 'example.com' }]);
    refusals.length = 0;
    assert.equal((await policy.network.filterRequest!(new Request('https://example.com/', { method: 'POST' }), info)).action, 'deny');
    assert.deepEqual(refusals, [{ code: 'method', stage: 'request', target: 'example.com' }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a destination whose grant has run out is refused as expired, and asking again is the route', () => {
  const now = 1_000_000;
  const base = { mode: 'allowlist' as const, stage: 'request' as const, host: 'old.example', port: 443, method: 'GET', tls: true, allow: [] as string[], deny: [] as string[], now };
  assert.equal((networkVerdict({ ...base, grants: [{ host: 'old.example', expiresAt: now, effect: 'get' }] }) as any).code, 'expired');
  assert.equal((networkVerdict({ ...base, grants: [{ host: 'old.example', expiresAt: now - 1, effect: 'get' }] }) as any).code, 'expired');
  // No grant was ever made: the list is the reason, not an expiry.
  assert.equal((networkVerdict({ ...base, grants: [], allow: [] }) as any).code, 'not-listed');
  // A denial by the parent's user stays the heavier reason, even after a grant of this session expired.
  assert.equal((networkVerdict({ ...base, inherited: ['old.example'], grants: [{ host: 'old.example', expiresAt: now - 1, effect: 'get' }] }) as any).code, 'inherited');
  // A live grant admits, and the same destination on port 80 does not become a grant use.
  assert.deepEqual(networkVerdict({ ...base, grants: [{ host: 'old.example', expiresAt: now + 1, effect: 'get' }] }), { allow: true, by: 'grant', host: 'old.example', effect: 'get' });
});

test('the refusal text carries every destination, its reason and the one route that still reaches it', () => {
  const text = networkRefusalReport(
    [{ code: 'not-listed', target: 'registry.example', count: 3 }, { code: 'deny-list', target: 'tracker.example' }],
    [{ code: 'expired', target: 'old.example' }]);
  assert.match(text, /^\[Hiraishi: network access was refused while this tool was running\.\]$/m);
  assert.match(text, /registry\.example: not in the allow list\. The host can be added to network\.allow in the configuration/);
  assert.match(text, /registry\.example.*hiraishi_request where that tool is available/);
  assert.match(text, /or admitted by raising the mode to http-get/);
  assert.match(text, /\(3 refusals\)/);
  assert.match(text, /tracker\.example: on network\.deny\./);
  assert.match(text, /\[attribution unknown\] old\.example: the grant for it has expired\./);
  assert.match(text, /same effect again/);
  assert.match(text, /Do not repeat the same request unchanged/);
  // Every classification has a line, and none of the lines tells the agent to ask the user or to change the mode for a
  // form no mode opens.
  for (const [code, action] of Object.entries(networkDenialActions)) {
    assert.ok(action.length > 10, code);
    assert.doesNotMatch(action, /ask the user/, code);
  }
  // The shapes no mode opens say so; a port and a method are admitted by a higher mode, so they name the mode instead.
  for (const code of ['destination', 'body', 'tunnel', 'upgrade', 'no-target'] as const)
    assert.match(networkDenialActions[code], /No mode opens it/, code);
  assert.match(networkDenialActions.port, /http-get and http-all admit any port/);
  assert.match(networkDenialActions.method, /raise the mode to http-all/);
  assert.match(networkDenialActions.method, /hiraishi_request for a send grant/);
  assert.doesNotMatch(networkDenialActions.port, /No mode opens it/);
  assert.doesNotMatch(networkDenialActions.method, /No mode opens it/);
});

test('a refusal report counts the destinations and caps the lines so the command output stays readable', () => {
  const many = Array.from({ length: 12 }, (_, index) => ({ code: 'not-listed' as const, target: `h${index}.example` }));
  const text = networkRefusalReport(many);
  assert.equal(text.split('\n').filter(line => line.startsWith('  h')).length, 8);
  assert.match(text, /\.\.\.and 4 more destinations\./);
  assert.match(text, /Do not repeat the same request unchanged/);
  // The refusals that belonged to no command are listed after the call's own, with their count and the same cap.
  const mixed = networkRefusalReport(many.slice(0, 4), [{ code: 'deny-list', target: 'shared.example', count: 3 }]);
  assert.match(mixed, /\[attribution unknown\] shared\.example: on network\.deny\. .*\(3 refusals\)/);
  assert.doesNotMatch(mixed, /more destinations/);
  // The conditional tool and the one route that still opens a port.
  assert.match(networkDenialActions.expired, /hiraishi_request.*same effect again.*where that tool is available/);
  // An expired grant says how to keep the window instead of opening a new one: the extension marker, with a reason.
  assert.match(networkDenialActions.expired, /extended instead, with the marker 延長 <minutes> and a reason/);
  assert.match(networkDenialActions.inherited, /hiraishi_request.*with a reason.*where that tool is available/);
});

test('the guidance names the narrow routes and the child is sent to its own request tool', () => {
  assert.match(NETWORK_DENIAL_GUIDANCE, /choose one: go on without the destination/);
  assert.match(NETWORK_DENIAL_GUIDANCE, /network\.allow/);
  assert.match(NETWORK_DENIAL_GUIDANCE, /hiraishi-network allowlist/);
  assert.match(NETWORK_DENIAL_GUIDANCE, /hiraishi_request/);
  assert.match(NETWORK_DENIAL_GUIDANCE, /never change permissions yourself/);
  assert.doesNotMatch(NETWORK_DENIAL_GUIDANCE, /ask the user/);
  assert.match(SUBAGENT_NETWORK_DENIAL_GUIDANCE, /hiraishi_request/);
  assert.match(SUBAGENT_NETWORK_DENIAL_GUIDANCE, /the auditor decides a get, and a send is a user's decision \(a subagent returns it to the caller\)/);
  assert.doesNotMatch(SUBAGENT_NETWORK_DENIAL_GUIDANCE, /hiraishi_subagent|permissions\.networkMode/);
});

test('grant merges keep the configured destination lists', () => {
  const baseline = validateConfig({ network: { allow: ['registry.example'], deny: ['tracker.example'] }, networkMode: 'allowlist' });
  const merged = mergeGrants(baseline, parseGrants('{"networkMode":"allowlist"}'));
  assert.deepEqual(merged.networkAllow, ['registry.example']);
  assert.deepEqual(merged.networkDeny, ['tracker.example']);
  const restricted = restrictGrants(baseline, parseGrants('{"noHostCommands":true}'));
  assert.deepEqual(restricted.networkAllow, ['registry.example']);
  assert.deepEqual(restricted.networkDeny, ['tracker.example']);
});

test('the auditor is configured once and a caller cannot name the judge', () => {
  assert.deepEqual(validateConfig({ auditor: false }).auditor, false);
  assert.deepEqual(validateConfig({ auditor: {} }).auditor, {});
  assert.deepEqual(validateConfig({ auditor: { model: 'ollama-cloud/glm-5.3-flash', thinking: 'low' } }).auditor,
    { provider: 'ollama-cloud', id: 'glm-5.3-flash', thinking: 'low' });
  // The first slash separates the provider; a model id may carry slashes of its own.
  assert.deepEqual(validateConfig({ auditor: { model: 'openrouter/anthropic/claude' } }).auditor, { provider: 'openrouter', id: 'anthropic/claude' });
  for (const bad of [true, 'off', [], { model: 'noprovider' }, { model: '/x' }, { model: 'x/' }, { model: 'a b/c' }, { model: 1 }, { thinking: 'off' }, { thinking: 'maxx' }, { model: 'a/b', extra: 1 }])
    assert.throws(() => validateConfig({ auditor: bad }), /auditor/, JSON.stringify(bad));
  // The judge is configuration-only: a child may not choose who approves its own request.
  assert.throws(() => parseGrants(JSON.stringify({ auditor: false })), /configuration-only/);
  assert.throws(() => parseGrants(JSON.stringify({ definitionRepeats: { count: 100 } })), /configuration-only/);
  // A caller's grants never replace it, and the session keeps the configured one.
  const configured = validateConfig({ auditor: { thinking: 'high' } });
  assert.deepEqual(mergeGrants(configured, { readOnly: ['/tmp'] }).auditor, { thinking: 'high' });
  assert.deepEqual(restrictGrants(configured, { readOnly: ['/tmp'] }).auditor, { thinking: 'high' });
  // A session a caller started is the one sign that survives into the child process.
  assert.equal(startedByCaller('{"networkMode":"off"}'), true);
  assert.equal(startedByCaller(' {} '), true);
  for (const value of [undefined, '', '   ', 1, false]) assert.equal(startedByCaller(value), false);
});

test('a grant admits only what the rules leave: HTTPS 443, GET or HEAD, within its lifetime', () => {
  const now = 1_000;
  const grants = (expiresAt: number, effect: 'get' | 'send' = 'get') => [{ host: 'listed.invalid', expiresAt, effect }];
  const connect = { mode: 'allowlist' as const, stage: 'connect' as const, host: 'listed.invalid', port: 443, allow: [] as string[], deny: [] as string[], now };
  assert.deepEqual(networkVerdict({ ...connect, grants: grants(now + 1) }), { allow: true, by: 'grant', host: 'listed.invalid', effect: 'get' });
  assert.equal(networkVerdict({ ...connect, grants: grants(now) }).allow, false);
  // The allow list and the mode are read before the grant, so a destination they admit never counts as grant use.
  assert.deepEqual(networkVerdict({ ...connect, allow: ['listed.invalid'], grants: grants(now + 1) }), { allow: true, by: 'mode', host: 'listed.invalid' });
  // off and the deny list come before everything, a grant included.
  assert.equal((networkVerdict({ ...connect, mode: 'off', grants: grants(now + 1) }) as any).code, 'mode-off');
  assert.equal((networkVerdict({ ...connect, deny: ['listed.invalid'], grants: grants(now + 1) }) as any).code, 'deny-list');
  assert.equal((networkVerdict({ ...connect, port: 8443, grants: grants(now + 1) }) as any).code, 'port');
  const request = { ...connect, stage: 'request' as const, method: 'GET', tls: true };
  assert.equal((networkVerdict({ ...request, mode: 'off', grants: grants(now + 1) }) as any).code, 'mode-off');
  assert.deepEqual(networkVerdict({ ...request, grants: grants(now + 1) }), { allow: true, by: 'grant', host: 'listed.invalid', effect: 'get' });
  assert.equal((networkVerdict({ ...request, grants: grants(now) }) as any).code, 'expired');
  // A row that ran out is "expired" for the requests it would have admitted: a send row for any method, any row for a
  // read, and never for a port or a method no grant opens.
  assert.equal((networkVerdict({ ...request, method: 'POST', grants: [{ host: 'listed.invalid', expiresAt: now, effect: 'send' }] }) as any).code, 'expired');
  assert.equal((networkVerdict({ ...request, method: 'DELETE', grants: [{ host: 'listed.invalid', expiresAt: now - 1, effect: 'send' }] }) as any).code, 'expired');
  assert.equal((networkVerdict({ ...request, grants: [{ host: 'listed.invalid', expiresAt: now, effect: 'send' }] }) as any).code, 'expired');
  assert.equal((networkVerdict({ ...request, method: 'POST', grants: [{ host: 'listed.invalid', expiresAt: now, effect: 'get' }] }) as any).code, 'method');
  assert.equal((networkVerdict({ ...request, method: 'POST', grants: [{ host: 'listed.invalid', expiresAt: now + 60_000, effect: 'get' }] }) as any).code, 'method');
  assert.equal((networkVerdict({ ...request, port: 8443, grants: [{ host: 'listed.invalid', expiresAt: now, effect: 'send' }] }) as any).code, 'port');
  for (const query of [{ method: 'POST' }, { tls: false }, { port: 8443 }, { hasBody: true }, { hasBody: true, method: 'HEAD' }, { upgraded: true }, { method: 'CONNECT' }])
    assert.equal(networkVerdict({ ...request, ...query, grants: grants(now + 1) }).allow, false, JSON.stringify(query));
  // A send grant admits every method, a read-only request included; a get grant admits GET and HEAD only.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    assert.deepEqual(networkVerdict({ ...request, method, grants: grants(now + 1, 'send') }), { allow: true, by: 'grant', host: 'listed.invalid', effect: 'send' }, method);
  assert.equal(networkVerdict({ ...request, method: 'POST', grants: grants(now + 1, 'get') }).allow, false);
  assert.deepEqual(networkVerdict({ ...request, grants: grants(now + 1, 'send') }), { allow: true, by: 'grant', host: 'listed.invalid', effect: 'send' });
  // Nothing a send grant covers opens a body on GET or HEAD, a tunnel, an upgrade, another port or another host.
  for (const query of [{ hasBody: true }, { method: 'HEAD', hasBody: true }, { method: 'CONNECT' }, { upgraded: true }, { port: 8443 }])
    assert.equal(networkVerdict({ ...request, ...query, grants: grants(now + 1, 'send') }).allow, false, JSON.stringify(query));
  assert.equal(networkVerdict({ ...request, host: 'other.invalid', method: 'POST', grants: grants(now + 1, 'send') }).allow, false);
  // A mode that already admits the method does not use the grant, and does not need one.
  assert.deepEqual(networkVerdict({ ...request, mode: 'http-all', method: 'POST', grants: [] }), { allow: true, by: 'mode', host: 'listed.invalid' });
  assert.deepEqual(networkVerdict({ ...request, mode: 'http-get', grants: [] }), { allow: true, by: 'mode', host: 'listed.invalid' });
});

test('a grant row is one destination and one effect, and a malformed message changes nothing', () => {
  const rows = new Map<string, { host: string; expiresAt: number; effect: 'get' | 'send' }>();
  const now = 1_000;
  assert.equal(storeGrant(rows, { host: 'a.example', expiresAt: now + 1, effect: 'get' })?.effect, 'get');
  assert.equal(storeGrant(rows, { host: 'a.example', expiresAt: now + 60, effect: 'send' })?.effect, 'send');
  assert.equal(rows.size, 2, 'the send grant does not replace the get grant');
  assert.notEqual(grantKey('a.example', 'get'), grantKey('a.example', 'send'));
  // The same destination and effect replaces that row only.
  storeGrant(rows, { host: 'a.example', expiresAt: now + 120, effect: 'get' });
  assert.equal(rows.size, 2);
  assert.equal(rows.get(grantKey('a.example', 'get'))!.expiresAt, now + 120);
  assert.equal(rows.get(grantKey('a.example', 'send'))!.expiresAt, now + 60);
  for (const bad of [undefined, null, {}, { host: 'a.example', expiresAt: now }, { host: 'a.example', expiresAt: Number.NaN, effect: 'get' }, { host: 'a.example', expiresAt: now, effect: 'post' }, { host: 7, expiresAt: now, effect: 'get' }])
    assert.equal(storeGrant(rows, bad as any), undefined, JSON.stringify(bad));
  assert.equal(rows.size, 2, 'a malformed message changes nothing');
});

test('the request hook reads the grants on every request and reports only what they opened', async () => {
  const root = mkdtempSync('/tmp/hiraishi-hooks-');
  for (const d of ['project', 'session/temp', 'session/home']) mkdirSync(`${root}/${d}`, { recursive: true });
  try {
    const input = { cwd: `${root}/project`, temp: `${root}/session/temp`, home: `${root}/session/home`, srtRoot: '/usr/lib/srt', runtimeRoot: '/opt/hiraishi', configPath: `${root}/config`, config: validateConfig({}) };
    let list: { host: string; expiresAt: number; effect: 'get' | 'send' }[] = [];
    const uses: { host: string; stage: string }[] = [];
    const onGrantUse = (host: string, stage: string) => { uses.push({ host, stage }); };
    const policy = runtimePolicy({ ...input, mode: 'allowlist' }, { grants: () => list, onGrantUse });
    const request = (host: string, method = 'GET', body = false) => policy.network.filterRequest!(
      { method, url: `https://${host}/`, headers: new Headers() } as any,
      { target: { host, port: 443 }, scheme: 'https', unshownBody: async () => body } as any);
    assert.equal((await request('granted.invalid')).action, 'deny');
    assert.deepEqual(uses, []);
    list = [{ host: 'granted.invalid', expiresAt: Date.now() + 60_000, effect: 'get' }];
    assert.equal((await request('granted.invalid')).action, 'allow');
    assert.deepEqual(uses, [{ host: 'granted.invalid', stage: 'request' }]);
    // Only a GET without a body is what a grant opens; a POST and a body are refused with the same grant in force.
    assert.equal((await request('granted.invalid', 'POST')).action, 'deny');
    assert.equal((await request('granted.invalid', 'GET', true)).action, 'deny');
    assert.equal(uses.length, 1);
    // The list is read again on the next request: an expired grant admits nothing.
    list = [{ host: 'granted.invalid', expiresAt: Date.now() - 1, effect: 'get' }];
    assert.equal((await request('granted.invalid')).action, 'deny');
    assert.equal(uses.length, 1);
    // An inherited refusal is closed in the runner too, before the mode: a child's http-all does not open it.
    const inheritedConfig = mergeGrants(validateConfig({}), { deniedHosts: ['inherited.invalid'] });
    const inheritedPolicy = runtimePolicy({ ...input, mode: 'http-all', config: inheritedConfig });
    assert.equal((await inheritedPolicy.network.filterRequest!({ method: 'GET', url: 'https://inherited.invalid/', headers: new Headers() } as any,
      { target: { host: 'inherited.invalid', port: 443 }, scheme: 'https', unshownBody: async () => false } as any)).action, 'deny');
    // The denylist is read on every request too: an http-all session refuses a destination the user refused.
    const allMode = runtimePolicy({ ...input, mode: 'http-all' }, { deniedHosts: () => ['refused.invalid'] });
    assert.equal((await allMode.network.filterRequest!({ method: 'POST', url: 'https://refused.invalid/', headers: new Headers() } as any,
      { target: { host: 'refused.invalid', port: 443 }, scheme: 'https', unshownBody: async () => false } as any)).action, 'deny');
    // A destination the mode admits does not report a grant use even when one exists.
    list = [{ host: 'listed.invalid', expiresAt: Date.now() + 60_000, effect: 'get' }];
    const listed = runtimePolicy({ ...input, mode: 'allowlist', config: validateConfig({ network: { allow: ['listed.invalid'] } }) }, { grants: () => list, onGrantUse });
    assert.equal((await listed.network.filterRequest!({ method: 'GET', url: 'https://listed.invalid/', headers: new Headers() } as any,
      { target: { host: 'listed.invalid', port: 443 }, scheme: 'https', unshownBody: async () => false } as any)).action, 'allow');
    assert.equal(uses.length, 1);
    // The request hook reads the effect too: a send grant admits POST, and a get grant does not.
    list = [{ host: 'granted.invalid', expiresAt: Date.now() + 60_000, effect: 'send' }];
    assert.equal((await request('granted.invalid', 'POST')).action, 'allow');
    list = [{ host: 'granted.invalid', expiresAt: Date.now() + 60_000, effect: 'get' }];
    assert.equal((await request('granted.invalid', 'POST')).action, 'deny');
    // A refusal to send reaches the hook through its own list: reads pass, the other methods do not.
    const sending = runtimePolicy({ ...input, mode: 'http-all' }, { deniedSendHosts: () => ['send.invalid'] });
    assert.equal((await sending.network.filterRequest!({ method: 'GET', url: 'https://send.invalid/', headers: new Headers() } as any,
      { target: { host: 'send.invalid', port: 443 }, scheme: 'https', unshownBody: async () => false } as any)).action, 'allow');
    assert.equal((await sending.network.filterRequest!({ method: 'POST', url: 'https://send.invalid/', headers: new Headers() } as any,
      { target: { host: 'send.invalid', port: 443 }, scheme: 'https', unshownBody: async () => false } as any)).action, 'deny');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a caller carries the parent refusals and the configuration cannot set them', () => {
  assert.throws(() => validateConfig({ deniedHosts: ['refused.invalid'] }), /unknown setting/);
  const base = validateConfig({});
  // The spelling is normalized and duplicates collapse, exactly like a destination list.
  const carried = mergeGrants(base, parseGrants(JSON.stringify({ deniedHosts: ['Refused.invalid.', 'refused.invalid'] })));
  assert.deepEqual(carried.deniedHosts, ['refused.invalid']);
  // Choosing the baseline keeps the restriction the request carried.
  assert.deepEqual(restrictGrants(base, parseGrants(JSON.stringify({ deniedHosts: ['Refused.invalid.', 'other.invalid'] }))).deniedHosts, ['refused.invalid', 'other.invalid']);
  for (const bad of [['127.0.0.1'], ['localhost'], ['single'], 'x', [1], ['ok.invalid', 'a b']])
    assert.throws(() => parseGrants(JSON.stringify({ deniedHosts: bad })), /deniedHosts/, JSON.stringify(bad));
  // The carried list has its own limit: the 64 of a configuration list is for a list an operator writes.
  const many = Array.from({ length: INHERITED_LIST_LIMIT + 1 }, (_, index) => `${index}.refused.invalid`);
  assert.equal(parseGrants(JSON.stringify({ deniedHosts: many.slice(0, INHERITED_LIST_LIMIT) })).deniedHosts?.length, INHERITED_LIST_LIMIT);
  assert.throws(() => parseGrants(JSON.stringify({ deniedHosts: many })), /deniedHosts/);
  // A refusal to send travels the same way, and only through the grants JSON.
  assert.throws(() => validateConfig({ deniedSendHosts: ['refused.invalid'] }), /unknown setting/);
  // Nothing else a session inherits can come from a configuration either.
  for (const value of [{ parentWriteRoots: ['/w'] }, { parentCwd: '/w' }]) assert.throws(() => validateConfig(value), /unknown setting/);
  const sendCarried = mergeGrants(base, parseGrants(JSON.stringify({ deniedSendHosts: ['Send.invalid.', 'send.invalid'] })));
  assert.deepEqual(sendCarried.deniedSendHosts, ['send.invalid']);
  assert.deepEqual(restrictGrants(base, parseGrants(JSON.stringify({ deniedSendHosts: ['Send.invalid.', 'other.invalid'] }))).deniedSendHosts, ['send.invalid', 'other.invalid']);
  assert.throws(() => parseGrants(JSON.stringify({ deniedSendHosts: ['127.0.0.1'] })), /deniedSendHosts/);
  assert.throws(() => parseGrants(JSON.stringify({ deniedSendHosts: many })), /deniedSendHosts/);
  // A configuration list keeps its own, smaller limit.
  assert.throws(() => validateConfig({ network: { allow: many.slice(0, 65) } }), /up to 64/);
});

test('a destination the user refused is refused in every mode, before the mode and the grant', () => {
  const now = 1_000;
  const base = { mode: 'http-all' as const, stage: 'request' as const, host: 'refused.invalid', port: 443, method: 'GET', tls: true, allow: [] as string[], deny: [] as string[], deniedHosts: ['refused.invalid'], now };
  const denied = networkVerdict(base);
  assert.equal(denied.allow, false);
  assert.equal((denied as any).code, 'user-denied');
  for (const mode of ['off', 'allowlist', 'http-get', 'http-all'] as const)
    assert.equal(networkVerdict({ ...base, mode }).allow, false, mode);
  // A grant cannot open it: the refusal is a deny list, not a narrower allow list.
  assert.equal(networkVerdict({ ...base, grants: [{ host: 'refused.invalid', expiresAt: now + 1, effect: 'get' }] }).allow, false);
  assert.equal(networkVerdict({ ...base, host: 'other.invalid' }).allow, true);
});

test('a refusal to send closes the methods other than GET and HEAD, and nothing else', () => {
  const now = 1_000;
  const base = { mode: 'allowlist' as const, host: 'refused.invalid', port: 443, method: 'GET', tls: true, allow: ['refused.invalid'], deny: [] as string[], deniedSend: ['refused.invalid'], now };
  assert.deepEqual(networkVerdict({ ...base, stage: 'request' }), { allow: true, by: 'mode', host: 'refused.invalid' });
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const denied = networkVerdict({ ...base, stage: 'request', method });
    assert.equal(denied.allow, false, method);
    assert.equal((denied as any).code, 'user-denied-send', method);
  }
  // The connection stage cannot tell a read from a send, so it is not closed: the request that follows decides.
  assert.equal(networkVerdict({ ...base, stage: 'connect', method: undefined }).allow, true);
  // Every mode, and a send grant issued earlier, leave it refused.
  for (const mode of ['off', 'allowlist', 'http-get', 'http-all'] as const)
    assert.equal(networkVerdict({ ...base, mode, stage: 'request', method: 'POST' }).allow, false, mode);
  assert.equal(networkVerdict({ ...base, stage: 'request', method: 'POST', grants: [{ host: 'refused.invalid', expiresAt: now + 1, effect: 'send' }] }).allow, false);
  // Refusing the whole destination is the stronger refusal, and a body on GET keeps its own classification.
  assert.equal((networkVerdict({ ...base, stage: 'request', method: 'POST', deniedHosts: ['refused.invalid'] }) as any).code, 'user-denied');
  assert.equal((networkVerdict({ ...base, stage: 'request', method: 'GET', hasBody: true }) as any).code, 'body');
});

test('a destination the parent refused is closed unless this session holds a grant', () => {
  const now = 1_000;
  const base = { mode: 'http-all' as const, stage: 'request' as const, host: 'inherited.invalid', port: 443, method: 'GET', tls: true, allow: [] as string[], deny: [] as string[], inherited: ['inherited.invalid'], now };
  const denied = networkVerdict(base);
  assert.equal(denied.allow, false);
  assert.equal((denied as any).code, 'inherited');
  // The mode and the allow list do not open it on their own.
  for (const mode of ['off', 'allowlist', 'http-get', 'http-all'] as const)
    assert.equal(networkVerdict({ ...base, mode }).allow, false, mode);
  assert.equal(networkVerdict({ ...base, allow: ['inherited.invalid'] }).allow, false);
  // A grant this session made does open it, and only for what a grant admits.
  assert.deepEqual(networkVerdict({ ...base, grants: [{ host: 'inherited.invalid', expiresAt: now + 1, effect: 'get' }] }), { allow: true, by: 'grant', host: 'inherited.invalid', effect: 'get' });
  assert.equal(networkVerdict({ ...base, method: 'POST', grants: [{ host: 'inherited.invalid', expiresAt: now + 1, effect: 'get' }] }).allow, false);
  assert.equal(networkVerdict({ ...base, port: 8443, grants: [{ host: 'inherited.invalid', expiresAt: now + 1, effect: 'get' }] }).allow, false);
  // The deny list wins over an inherited refusal, and a session refusal is distinguished from both.
  assert.equal((networkVerdict({ ...base, deny: ['inherited.invalid'] }) as any).code, 'deny-list');
  assert.equal((networkVerdict({ ...base, deniedHosts: ['inherited.invalid'] }) as any).code, 'user-denied');
});

test('when a refused definition is reported is configuration, with defaults for what it leaves out', () => {
  assert.deepEqual(validateConfig({ definitionRepeats: {} }).definitionRepeats, { count: 3, minutes: 10 });
  assert.deepEqual(validateConfig({ definitionRepeats: { count: 5, minutes: 0.5 } }).definitionRepeats, { count: 5, minutes: 0.5 });
  for (const bad of [null, [], 3, { count: 0 }, { count: 1.5 }, { count: 101 }, { minutes: 0 }, { minutes: 1441 }, { minutes: '10' }, { window: 10 }])
    assert.throws(() => validateConfig({ definitionRepeats: bad }), /definitionRepeats/, JSON.stringify(bad));
  assert.deepEqual(mergeGrants(validateConfig({ definitionRepeats: { count: 4 } }), { readOnly: ['/tmp'] }).definitionRepeats, { count: 4, minutes: 10 });
});

test('the definitions a parent refused travel only in {grants}, as sha256 hashes', () => {
  const hash = 'a'.repeat(64);
  const grants = parseGrants(JSON.stringify({ refusedDefinitions: [hash, hash] }));
  assert.deepEqual(grants.refusedDefinitions, [hash]);
  assert.deepEqual(mergeGrants(validateConfig({}), grants).refusedDefinitions, [hash]);
  assert.equal(mergeGrants(validateConfig({}), {}).refusedDefinitions, undefined);
  assert.deepEqual(restrictGrants(validateConfig({}), grants).refusedDefinitions, [hash]);
  const most = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(64, '0'));
  assert.equal(parseGrants(JSON.stringify({ refusedDefinitions: most })).refusedDefinitions?.length, 100);
  for (const bad of ['x', ['A'.repeat(64)], ['a'.repeat(63)], Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0'))])
    assert.throws(() => parseGrants(JSON.stringify({ refusedDefinitions: bad })), /refusedDefinitions/, JSON.stringify(bad).slice(0, 40));
  assert.throws(() => validateConfig({ refusedDefinitions: [hash] }), /unknown setting/);
});

test('a tool belongs to the file its source path leads to, and keeps belonging when an update moves the link or the file', () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-loaded-from-'));
  try {
    const file = `${root}/v1.ts`, link = `${root}/current.ts`, other = `${root}/v2.ts`;
    writeFileSync(file, ''); writeFileSync(other, ''); symlinkSync(file, link);
    assert.equal(isLoadedFrom(link, file), true);
    assert.equal(isLoadedFrom(other, file), false);
    assert.equal(isLoadedFrom('<inline>', file), false);
    symlinkSync(other, `${root}/next`); renameSync(`${root}/next`, link);
    assert.equal(isLoadedFrom(link, file), true, 'the link now leads to the next version');
    const late = `${root}/late.ts`; symlinkSync(other, late);
    assert.equal(isLoadedFrom(late, file), false);
    rmSync(late); symlinkSync(file, late);
    assert.equal(isLoadedFrom(late, file), true, 'a path that led elsewhere is asked again');
    rmSync(file);
    assert.equal(isLoadedFrom(link, file), true);
    assert.equal(isLoadedFrom(file, file), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the grants of one command open real directories only, and a wide one never crowds out the rest', () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-open-reads-'));
  for (const name of ['tree/project', 'tree/lib', 'tree/other', 'outside', 'wide/project', 'small']) mkdirSync(`${root}/${name}`, { recursive: true });
  symlinkSync(`${root}/outside`, `${root}/tree/link`);
  for (let index = 0; index < READ_BIND_LIMIT; index++) writeFileSync(`${root}/wide/${index}`, '');
  try {
    const now = Date.now();
    const query = { config: validateConfig({}), cwd: `${root}/tree/project`, configPath: `${root}/config`, privatePaths: [], writable: [`${root}/tree/project`, `${root}/wide/project`], opened: [], denied: [], now };
    const grant = (name: string, expiresAt = now + 1000) => ({ path: `${root}/${name}`, expiresAt });
    // Around a writable directory every entry is bound by itself: the writable one keeps its own bind, and a link would
    // carry what it leads to into the sandbox.
    assert.deepEqual(openReads({ ...query, grants: [grant('tree')] }), { binds: [`${root}/tree/lib`, `${root}/tree/other`], closed: [] });
    assert.deepEqual(openReads({ ...query, grants: [grant('tree', now), grant('outside', now - 1)] }), { binds: [], closed: [] }, 'an expiry that is reached has passed');
    writeFileSync(`${root}/wide/one-more`, '');
    assert.deepEqual(openReads({ ...query, grants: [grant('wide'), grant('small')] }), { binds: [`${root}/small`], closed: [{ path: `${root}/wide`, code: 'read-too-wide' }] });
    assert.deepEqual(readVerdict({ ...query, path: `${root}/wide`, grants: [] }), { allow: false, code: 'read-too-wide' });
    rmSync(`${root}/wide/one-more`);
    assert.deepEqual(readVerdict({ ...query, path: `${root}/wide`, grants: [] }), { allow: false, code: 'read-not-granted' });
    assert.deepEqual(readVerdict({ ...query, path: `${root}/wide`, grants: [grant('small')] }), { allow: false, code: 'read-too-wide' }, 'the grants in force count too');
    // What the rules let the user open, the next command opens: grants that share entries count them once.
    for (let index = 0; index < READ_BIND_LIMIT / 2 + 100; index++) writeFileSync(`${root}/tree/project/${index}`, '');
    const nested = { ...query, writable: [`${root}/tree/project/deep`] };
    mkdirSync(`${root}/tree/project/deep`);
    assert.deepEqual(readVerdict({ ...nested, cwd: `${root}/small`, path: `${root}/tree`, grants: [grant('tree/project')] }), { allow: false, code: 'read-not-granted' });
    assert.deepEqual(openReads({ ...nested, cwd: `${root}/small`, grants: [grant('tree/project'), grant('tree')] }).closed, []);
    // Together over the limit: the later one is dropped, the earlier one stays.
    const both = openReads({ ...nested, cwd: `${root}/small`, writable: [...nested.writable, `${root}/wide/project`], grants: [grant('tree/project'), grant('wide')] });
    assert.deepEqual([both.binds.length, both.closed], [READ_BIND_LIMIT / 2 + 100, [{ path: `${root}/wide`, code: 'read-too-wide' }]]);
    // A refusal of something wider leaves the ceiling as the configuration set it.
    const refused = { ...query, config: { ...query.config, maxReadOnly: [`${root}/tree/lib`] }, denied: [`${root}/tree`], grants: [] };
    assert.deepEqual(readVerdict({ ...refused, path: `${root}/tree/lib` }), { allow: true, by: 'path-ceiling' });
    assert.deepEqual(readVerdict({ ...refused, path: `${root}/tree/other` }), { allow: false, code: 'user-denied-read' });
    // Around a writable root, what `readOnly` opened at the start is readable; what appeared since opens with a grant.
    const configured = { ...query, config: validateConfig({ readOnly: [`${root}/tree`] }), denied: [`${root}/tree`], grants: [], opened: [`${root}/tree/lib`] };
    assert.deepEqual(readVerdict({ ...configured, path: `${root}/tree/lib` }), { allow: true, by: 'readable' });
    for (const path of ['tree/other', 'tree']) assert.deepEqual(readVerdict({ ...configured, path: `${root}/${path}` }), { allow: true, by: 'path-ceiling' }, path);
    assert.deepEqual(readVerdict({ ...configured, opened: [`${root}/tree/lib`, `${root}/tree/other`], path: `${root}/tree` }), { allow: true, by: 'readable' });
    mkdirSync(`${root}/tree/lib/sub`);
    assert.deepEqual(readVerdict({ ...configured, path: `${root}/tree/lib/sub` }), { allow: true, by: 'readable' }, 'below an entry that is open');
    // With too many entries for a grant, the answer says so only while something in it is closed.
    const wide = { ...configured, config: validateConfig({ readOnly: [`${root}/wide`] }), path: `${root}/wide` };
    writeFileSync(`${root}/wide/one-more`, '');
    assert.deepEqual(readVerdict(wide), { allow: false, code: 'read-too-wide' });
    assert.deepEqual(readVerdict({ ...wide, opened: readBinds([`${root}/wide`], query.writable) }), { allow: true, by: 'readable' });
    rmSync(`${root}/wide/one-more`);
    // Credentials kept elsewhere behind a link are credentials there too.
    const previousHome = process.env.HOME;
    process.env.HOME = `${root}/home`;
    try {
      mkdirSync(`${root}/home`);
      assert.deepEqual(readVerdict({ ...query, path: `${root}/outside`, grants: [] }), { allow: false, code: 'read-not-granted' });
      symlinkSync(`${root}/outside`, `${root}/home/.ssh`);
      assert.deepEqual(readVerdict({ ...query, path: `${root}/outside`, grants: [] }), { allow: false, code: 'read-protected' });
    } finally { process.env.HOME = previousHome; }
    assert.deepEqual(readVerdict({ ...query, path: `${root}/tree/lib`, grants: [grant('tree', now + 5), grant('tree/lib', now + 9)] }), { allow: true, by: 'readable', expiresAt: now + 9 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the reach is judged link by link, and never covers a system directory', () => {
  const root = realpathSync(mkdtempSync('/tmp/hiraishi-reach-'));
  try {
    for (const dir of ['reach', 'reach2', 'out']) mkdirSync(`${root}/${dir}`);
    symlinkSync('../reach', `${root}/out/relative`);
    symlinkSync('relative/later', `${root}/out/chain`);
    symlinkSync('loop', `${root}/out/loop`);
    symlinkSync(`${root}/out`, `${root}/reach/back`);
    mkdirSync(`${root}/out/a:b`);
    const reach = [`${root}/reach`];
    for (const path of ['reach', 'reach/x/../y', 'out/relative/tool', 'out/chain', 'reach/back/tool'])
      assert.equal(reachedAt(`${root}/${path}`, reach), `${root}/reach`, path);
    for (const path of ['reach2/tool', 'out/tool', 'missing/tool', 'reach/../out']) assert.equal(reachedAt(`${root}/${path}`, reach), undefined, path);
    assert.throws(() => reachedAt(`${root}/out/loop`, reach), /Too many links/);

    assert.deepEqual(hostPath([`${root}/out/relative`, `${root}/out`, 'bin', '', `${root}/out/loop`, `${root}/out/a:b`, `${root}/out/`], reach),
      { kept: [`${root}/out`], dropped: [`${root}/out/relative`, 'bin', ''] });
    // No sandbox can be granted a system directory, so the widest ceiling leaves the host its own programs.
    assert.deepEqual(hostPath(['/usr/bin', root], ['/', '/usr']), { kept: [realpathSync('/usr/bin')], dropped: [root] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
