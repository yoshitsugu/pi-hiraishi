// Fails when a change adds a package version that npm published too recently, or that is not the registry's own copy.
// npm applies min-release-age only while it resolves versions: `npm ci` and npm before 11.10 install a locked version of any age.
// Usage: node ci/release-age.ts <base commit> <package-lock.json>...

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Lockfile = { packages: Record<string, { name?: string; version?: string; resolved?: string }> };
export type Packument = { time: Record<string, string>; versions: Record<string, { dist: { tarball: string } }> };

const DAY = 24 * 60 * 60 * 1000;

/** One line for each package that `head` has and `base` does not, and that must not be installed. */
export async function problems(
  base: Lockfile,
  head: Lockfile,
  npmrc: string,
  packumentOf: (name: string) => Promise<Packument>,
  now: number,
): Promise<string[]> {
  const days = Number(/^min-release-age=(\d+)$/m.exec(npmrc)?.[1]);
  if (!(days > 0)) throw new Error('.npmrc sets no min-release-age');
  const excluded = new Set([...npmrc.matchAll(/^min-release-age-exclude\[\]=(\S+)$/gm)].map((match) => match[1]));

  const before = new Set(packagesOf(base).map((entry) => JSON.stringify(entry)));
  const added = packagesOf(head).filter((entry) => !before.has(JSON.stringify(entry)));
  const found = await Promise.all(added.map(async ({ name, version, resolved }) => {
    const packument = await packumentOf(name);
    const published = packument.time[version ?? ''];
    // The tarball is what gets installed; the version beside it in the lockfile is only a claim.
    if (!published || !resolved || packument.versions[version ?? '']?.dist.tarball !== resolved) {
      return `${name}@${version}: ${resolved ?? 'a missing URL'} is not this version's tarball in the npm registry`;
    }
    if (excluded.has(name) || now - Date.parse(published) >= days * DAY) return undefined;
    return `${name}@${version}: published ${published}, less than ${days} days ago`;
  }));
  return found.filter((line) => line !== undefined);
}

function packagesOf(lockfile: Lockfile) {
  return Object.entries(lockfile.packages)
    .filter(([path]) => path !== '')
    .map(([path, { name, version, resolved }]) => ({
      name: name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length),
      version,
      resolved,
    }));
}

async function fetchPackument(name: string): Promise<Packument> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`The npm registry answered ${response.status} for ${name}`);
  return await response.json() as Packument;
}

function lockfileAt(commit: string, path: string): Lockfile {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // ls-tree fails for an unknown commit and prints nothing for a file that the commit does not have.
  return git('ls-tree', '--name-only', commit, '--', path) ? JSON.parse(git('show', `${commit}:${path}`)) : { packages: {} };
}

// A path through a symlink must not turn the check into a silent pass.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base, ...paths] = process.argv.slice(2);
  if (!base || paths.length === 0) throw new Error('Usage: node ci/release-age.ts <base commit> <package-lock.json>...');
  for (const path of paths) {
    const head = JSON.parse(readFileSync(path, 'utf8')) as Lockfile;
    const npmrc = readFileSync(join(dirname(path), '.npmrc'), 'utf8');
    const lines = await problems(lockfileAt(base, path), head, npmrc, fetchPackument, Date.now());
    for (const line of lines) console.error(`${path}: ${line}`);
    if (lines.length > 0) process.exitCode = 1;
    else console.log(`${path}: every version added since ${base} is old enough`);
  }
  if (process.exitCode) console.error('See ci/README.md.');
}
