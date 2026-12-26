import assert from 'node:assert/strict';
import test from 'node:test';
import { problems } from './release-age.ts';
import type { Lockfile, Packument } from './release-age.ts';

const NOW = Date.parse('2030-01-10T00:00:00Z');
const NPMRC = '# comment\nmin-release-age=7\n';
const tarball = (name: string, version: string) => `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
const locked = (name: string, version: string, resolved: string | undefined = tarball(name, version)): Lockfile => ({
  packages: { '': {}, [`node_modules/${name}`]: { version, resolved } },
});
const EMPTY: Lockfile = { packages: { '': {} } };

function registry(times: Record<string, string>) {
  return async (name: string): Promise<Packument> => ({
    time: times,
    versions: Object.fromEntries(Object.keys(times).map((version) => [version, { dist: { tarball: tarball(name, version) } }])),
  });
}
const PUBLISHED = registry({ '1.0.0': '2030-01-03T00:00:00Z', '1.0.1': '2030-01-03T00:00:01Z' });
const UNREACHABLE = async (): Promise<Packument> => { throw new Error('no answer'); };

test('a version passes once it is min-release-age days old', async () => {
  assert.deepEqual(await problems(EMPTY, locked('left', '1.0.0'), NPMRC, PUBLISHED, NOW), []);
  assert.deepEqual(await problems(EMPTY, locked('left', '1.0.1'), NPMRC, PUBLISHED, NOW), [
    'left@1.0.1: published 2030-01-03T00:00:01Z, less than 7 days ago',
  ]);
});

test('a version that the base already has is not looked up', async () => {
  assert.deepEqual(await problems(locked('left', '1.0.1'), locked('left', '1.0.1'), NPMRC, UNREACHABLE, NOW), []);
});

test('an updated version and a nested copy are checked', async () => {
  assert.equal((await problems(locked('left', '1.0.0'), locked('left', '1.0.1'), NPMRC, PUBLISHED, NOW)).length, 1);
  const nested: Lockfile = { packages: { 'node_modules/a/node_modules/@s/left': { version: '1.0.1', resolved: tarball('@s/left', '1.0.1') } } };
  assert.match((await problems(EMPTY, nested, NPMRC, PUBLISHED, NOW)).join(), /^@s\/left@1\.0\.1: published/);
});

test('an excluded package may be new, and only that package', async () => {
  const npmrc = `${NPMRC}min-release-age-exclude[]=left\n`;
  assert.deepEqual(await problems(EMPTY, locked('left', '1.0.1'), npmrc, PUBLISHED, NOW), []);
  assert.equal((await problems(EMPTY, locked('left-pad', '1.0.1'), npmrc, PUBLISHED, NOW)).length, 1);
});

test('a tarball that is not the registry\'s copy of the locked version is refused', async () => {
  for (const resolved of [tarball('left', '1.0.1'), tarball('right', '1.0.0'), 'git+ssh://git@example.com/left.git#abc']) {
    assert.match((await problems(EMPTY, locked('left', '1.0.0', resolved), NPMRC, PUBLISHED, NOW)).join(), /not this version's tarball/);
  }
  const unresolved: Lockfile = { packages: { 'node_modules/left': { version: '1.0.0' } } };
  assert.match((await problems(EMPTY, unresolved, NPMRC, PUBLISHED, NOW)).join(), /a missing URL is not this version/);
  assert.match((await problems(EMPTY, locked('left', '9.9.9'), NPMRC, PUBLISHED, NOW)).join(), /not this version's tarball/);
});

test('an alias is looked up under the name of the package it installs', async () => {
  const alias: Lockfile = { packages: { 'node_modules/left': { name: 'right', version: '1.0.0', resolved: tarball('right', '1.0.0') } } };
  assert.deepEqual(await problems(EMPTY, alias, NPMRC, PUBLISHED, NOW), []);
});

test('what cannot be checked is an error', async () => {
  await assert.rejects(problems(EMPTY, locked('left', '1.0.0'), NPMRC, UNREACHABLE, NOW), /no answer/);
  await assert.rejects(problems(EMPTY, locked('left', '1.0.0'), '# min-release-age=7\n', PUBLISHED, NOW), /no min-release-age/);
});
