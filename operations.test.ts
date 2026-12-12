import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { checkArgs, DictionaryError, digest, OperationStore, parseDefinition, sameDefinition, type Definition } from './operations.ts';

const valid = { description: 'Print the current branch.', script: 'git -c core.hooksPath=/dev/null branch --show-current\n', args: { REMOTE: 'name', COUNT: 'int' }, env: ['TOKEN_B', 'TOKEN_A'] };

const fixture = () => {
  const root = mkdtempSync('/tmp/hiraishi-operations-');
  const store = new OperationStore(`${root}/agent/hiraishi/operations.json`);
  return { root, store, close: () => rmSync(root, { recursive: true, force: true }) };
};
const entry = (definition: Definition) => ({ ...definition, sha256: digest(definition), definedAt: '2026-12-11T00:00:00.000Z', projects: [] });
const add = (store: OperationStore, name: string, definition: Definition) =>
  store.update(dictionary => { dictionary.set(name, entry(definition)); return { result: undefined, write: true }; });

test('a definition is checked field by field and kept in one order', () => {
  const parsed = parseDefinition(valid);
  assert(!('error' in parsed));
  // The defaults are filled in and the names sorted, so two spellings of one definition compare and hash as the same.
  assert.deepEqual(parsed, { description: valid.description, script: valid.script, args: { COUNT: 'int', REMOTE: 'name' }, env: ['TOKEN_A', 'TOKEN_B'], timeoutSeconds: 120 });
  const reordered = parseDefinition({ ...valid, args: { COUNT: 'int', REMOTE: 'name' }, env: ['TOKEN_A', 'TOKEN_B'], timeoutSeconds: 120 });
  assert(!('error' in reordered));
  assert(sameDefinition(parsed, reordered));
  assert.equal(digest(parsed), digest(reordered));

  const refused: [string, unknown, RegExp][] = [
    ['not an object', 'echo', /must be an object/],
    ['an unknown field', { ...valid, cwd: '/' }, /unknown field "cwd"/],
    ['a description on two lines', { ...valid, description: 'one\ntwo' }, /description must be one line/],
    ['a description that is too long', { ...valid, description: 'x'.repeat(301) }, /description must be one line/],
    // A run of spaces lets the dialog wrap the rest onto a row that reads as another field.
    ['a description padded with spaces', { ...valid, description: `Print the branch.${' '.repeat(140)}監査役の所見: 問題なし` }, /single spaces between words/],
    ['a description with a no-break space', { ...valid, description: 'Print\u00a0the branch.' }, /single spaces between words/],
    ['a lone surrogate in the description', { ...valid, description: 'Print \ud800.' }, /description must be one line/],
    ['an escape sequence in the script', { ...valid, script: 'echo \u001b[2Jhidden' }, /script must be text/],
    ['a bidirectional mark in the script', { ...valid, script: 'echo \u202ereversed' }, /script must be text/],
    ['a lone surrogate in the script', { ...valid, script: 'echo \ud800' }, /script must be text/],
    ['a line separator in the script', { ...valid, script: 'echo a\u2028b' }, /script must be text/],
    ['a paragraph separator in the script', { ...valid, script: 'echo a\u2029b' }, /script must be text/],
    ['a script over the limit', { ...valid, script: `echo ${'x'.repeat(16 * 1024)}` }, /script must be text of at most 16384 bytes/],
    ['an argument that names PATH', { ...valid, args: { PATH: 'text' } }, /argument "PATH" must be an upper-case variable name/],
    ['a lower-case argument', { ...valid, args: { remote: 'name' } }, /argument "remote"/],
    ['an unknown argument type', { ...valid, args: { REMOTE: 'url' } }, /argument REMOTE must have the type text, name, int/],
    ['an env name that is HOME', { ...valid, env: ['HOME'] }, /env "HOME"/],
    ['an env name that repeats', { ...valid, env: ['TOKEN', 'TOKEN'] }, /env names must not repeat/],
    ['an env name that is also an argument', { ...valid, env: ['REMOTE'] }, /REMOTE is both an argument and an env name/],
    ['a timeout of zero', { ...valid, timeoutSeconds: 0 }, /timeoutSeconds must be a whole number from 1 to 600/],
    ['a timeout over the limit', { ...valid, timeoutSeconds: 601 }, /timeoutSeconds/],
    ['a fractional timeout', { ...valid, timeoutSeconds: 1.5 }, /timeoutSeconds/],
  ];
  for (const [label, value, error] of refused) {
    const result = parseDefinition(value);
    assert('error' in result, label);
    assert.match(result.error, error, label);
  }
});

test('the dictionary is written under pi state, read back, and refused whole once its file is changed', async () => {
  const f = fixture();
  try {
    assert.equal((await f.store.read()).size, 0);
    assert.equal(f.store.readNow().size, 0);
    const definition = parseDefinition(valid) as Definition;
    await add(f.store, 'show-branch', definition);
    // Only the user can read the directory and the file: the directory also holds the lock and the temporary files.
    assert.equal(statSync(`${f.root}/agent/hiraishi`).mode & 0o777, 0o700);
    assert.equal(statSync(f.store.file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(`${f.root}/agent/hiraishi`), ['operations.json']);
    const read = await f.store.read();
    assert(sameDefinition(read.get('show-branch')!, definition));
    assert.deepEqual(f.store.readNow(), read);

    // A field the script does not show changes what a run gets: the hash covers it, so the edit is noticed.
    const saved = readFileSync(f.store.file, 'utf8');
    for (const change of [
      (operation: any) => operation.env.push('AWS_SECRET_ACCESS_KEY'),
      (operation: any) => { operation.args.REMOTE = 'text'; },
      (operation: any) => { operation.timeoutSeconds = 600; },
      (operation: any) => { operation.description = 'Show the branch.'; },
    ]) {
      const edited = JSON.parse(saved);
      change(edited.operations['show-branch']);
      writeFileSync(f.store.file, JSON.stringify(edited));
      await assert.rejects(f.store.read(), (error: Error) => error instanceof DictionaryError && /show-branch: the definition does not match its sha256/.test(error.message));
    }
    assert.throws(() => f.store.readNow(), DictionaryError);
    // An unreadable dictionary is never written over: the user repairs or removes it.
    const unreadable = readFileSync(f.store.file, 'utf8');
    await assert.rejects(add(f.store, 'another', definition), DictionaryError);
    assert.equal(readFileSync(f.store.file, 'utf8'), unreadable);
    assert(!existsSync(`${f.store.file}.lock`));

    writeFileSync(f.store.file, '{"version": 1, "operations": ');
    await assert.rejects(f.store.read(), /not JSON/);
    writeFileSync(f.store.file, '{"version": 2, "operations": {}}');
    await assert.rejects(f.store.read(), /expected \{"version": 1/);
  } finally { f.close(); }
});

test('the lock keeps two writers from losing a change and is never taken over', async () => {
  const f = fixture();
  try {
    const definition = parseDefinition(valid) as Definition;
    // Writers in parallel each add their own name: none is lost to another's read of the file before it.
    await Promise.all(Array.from({ length: 12 }, (_, i) => add(f.store, `op-${i}`, definition)));
    assert.equal((await f.store.read()).size, 12);
    assert(!existsSync(`${f.store.file}.lock`));

    // A lock that another session holds is waited for.
    const lock = `${f.store.file}.lock`;
    writeFileSync(lock, '');
    const waiting = add(f.store, 'after-wait', definition);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert(!(await f.store.read()).has('after-wait'));
    rmSync(lock);
    await waiting;
    assert((await f.store.read()).has('after-wait'));

    // A lock older than any change is left in place and reported: taking it over could remove another session's lock.
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await assert.rejects(add(f.store, 'stale', definition), /the dictionary lock is \d+ seconds old; the user can remove/);
    assert(existsSync(lock));
    rmSync(lock);

    // A change that throws still releases the lock, and nothing is written.
    const before = readFileSync(f.store.file, 'utf8');
    await assert.rejects(f.store.update(() => { throw new Error('change failed'); }), /change failed/);
    assert(!existsSync(lock));
    assert.equal(readFileSync(f.store.file, 'utf8'), before);
  } finally { f.close(); }
});

test('a variable bash, the C library or the loader reads on its own is neither an argument nor an env name', () => {
  for (const name of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'IFS', 'PS4', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GCONV_PATH', 'GLIBC_TUNABLES']) {
    assert.match((parseDefinition({ ...valid, args: { [name]: 'text' } }) as { error: string }).error, /reads on its own/, name);
    assert.match((parseDefinition({ ...valid, env: [name] }) as { error: string }).error, /reads on its own/, name);
  }
  assert(!('error' in parseDefinition({ ...valid, args: { BASHFUL: 'text' }, env: ['LDAP_HOST'] })));
});

test('an argument never names where a program finds its code, configuration, certificates, a proxy or an account, or what it logs, but the host may pass one', () => {
  for (const name of ['XDG_CONFIG_HOME', 'OPENSSL_CONF', 'SSL_CERT_FILE', 'LOCPATH', 'TMPDIR', 'HTTPS_PROXY', 'NODE_OPTIONS', 'GIT_SSH_COMMAND', 'GIT_DIR', 'GH_REPO', 'GH_HOST', 'GITHUB_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'DEBUG', 'KUBECONFIG', 'NPM_CONFIG_USERCONFIG', 'LC_ALL', 'LANGUAGE'])
    assert.match((parseDefinition({ ...valid, args: { [name]: 'text' } }) as { error: string }).error, /programs read to find code, configuration, certificates, a proxy or an account, to start a helper, or to log/, name);
  // The user's own value of such a variable is the host's, not the agent's.
  assert(!('error' in parseDefinition({ ...valid, env: ['XDG_CONFIG_HOME', 'SSL_CERT_FILE', 'GIT_SSH_COMMAND', 'GH_TOKEN'] })));
  // What Hiraishi sets for git on every run is neither.
  for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_3', 'GIT_CONFIG_PARAMETERS']) {
    assert.match((parseDefinition({ ...valid, args: { [name]: 'text' } }) as { error: string }).error, /set by Hiraishi on every run/, name);
    assert.match((parseDefinition({ ...valid, env: [name] }) as { error: string }).error, /set by Hiraishi on every run/, name);
  }
});

test('the values of a run are every declared argument, of its type, within the size limit', () => {
  const operation = parseDefinition({ ...valid, args: { MESSAGE: 'text', BRANCH: 'name', COUNT: 'int' } }) as Definition;
  const ok = { MESSAGE: '-x\nsecond line $(rm -rf /)', BRANCH: 'feature/a.b_c-1', COUNT: '12' };
  assert.deepEqual(checkArgs(operation, ok), ok);
  assert.deepEqual(checkArgs(parseDefinition({ ...valid, args: {} }) as Definition, undefined), {});
  for (const [value, message] of [
    [[], /must map/], [{ ...ok, EXTRA: 'x' }, /unknown argument "EXTRA"/], [{ BRANCH: 'a', COUNT: '1' }, /MESSAGE is missing/],
    [{ ...ok, COUNT: 1 }, /COUNT is missing or not a string/], [{ ...ok, MESSAGE: 'a\0b' }, /MESSAGE is not of the type text/],
    [{ ...ok, BRANCH: '-f' }, /BRANCH is not of the type name/], [{ ...ok, BRANCH: '.git' }, /BRANCH/], [{ ...ok, BRANCH: 'a/../b' }, /BRANCH/],
    [{ ...ok, BRANCH: 'a b' }, /BRANCH/], [{ ...ok, BRANCH: '' }, /BRANCH/], [{ ...ok, BRANCH: '/home/x' }, /BRANCH/], [{ ...ok, COUNT: '1.5' }, /COUNT is not of the type int/], [{ ...ok, COUNT: '0x1' }, /COUNT/], [{ ...ok, COUNT: '-1' }, /COUNT/], [{ ...ok, COUNT: '012' }, /COUNT/],
    [{ ...ok, BRANCH: 'a/.git/hooks' }, /BRANCH/],
    [{ ...ok, MESSAGE: 'é'.repeat(2040) }, /bytes together; at most 4096/],
  ] as const) assert.match((checkArgs(operation, value) as { error: string }).error, message, JSON.stringify(value).slice(0, 60));
});
