# Dependency checks

CI checks every package in `package-lock.json` and `ci/package-lock.json`, development, peer and transitive ones included.

| Check | Refuses | Runs |
| --- | --- | --- |
| [release-age.ts](release-age.ts) | a version the change adds or updates that npm published less than 7 days ago, or whose tarball is not the npm registry's | pull requests and pushes to `main`, before the tests; not on a manual run, which has no base to compare with |
| [lockfile-lint](https://github.com/lirantal/lockfile-lint) | any package from another host, without HTTPS, under another package's name, or without a sha512 hash | every CI run, before the tests |
| [OSV-Scanner](https://google.github.io/osv-scanner/) | any known vulnerability, and any license outside the list in [osv-scanner.yml](../.github/workflows/osv-scanner.yml), an unknown one included | pull requests, pushes to `main`, every Monday and on a manual run, beside the tests |

A check that cannot get its data fails. The tests start only after the first two pass, so that `npm ci` does not install what they refuse. lockfile-lint itself is installed from `ci/package-lock.json` after the release age check has read it. On a manual run only lockfile-lint comes before the tests.

GitHub disables a workflow that has a schedule after 60 days without activity in the repository, which may also stop its runs on pull requests. When the OSV-Scanner check is missing, enable the workflow again under Actions, OSV-Scanner.

## Update a lockfile

Use npm 11.17.0 or later: `.npmrc` sets `min-release-age`, which older versions of npm ignore in whole or in part.

```sh
# within the range in package.json
npx npm@^11.17.0 update <package> --ignore-scripts
# a package pinned to one version: sandbox-runtime, and lockfile-lint in ci/
npx npm@^11.17.0 install --save-exact <package>@<version> --ignore-scripts
```

For OSV-Scanner itself, change `VERSION` and `SHA256` in the workflow together.

## Take a version before its 7 days are over

Waiting is the default: re-run the failed job once the version is old enough. For a fix that cannot wait, such as a Dependabot security pull request, add each refused package by its exact name to the `.npmrc` beside the lockfile, in the same pull request:

```ini
# <advisory or reason>; remove after <publication date + 7 days>
min-release-age-exclude[]=<package>
```

The exclusion covers every later version of that package too, so remove the line as soon as the version is 7 days old. Nothing in CI reminds you of it.

## Let an advisory pass

First look for a fixed version. When none can be used, add the advisory to [osv-scanner.toml](../osv-scanner.toml) by its ID:

- `reason`: whether Hiraishi reaches the affected function, and why the fixed version cannot be used.
- `effectiveUntil`: about three months ahead at most, or sooner when a fix is in sight. The check fails again from that date, which is the time to look at it anew.

Remove the entry when the fixed version is locked. OSV-Scanner warns about entries that match nothing.

## Allow a license

Add the SPDX identifier to `LICENSES` in the workflow when the license may be used with this MIT-licensed package. When deps.dev does not know a package's license, or has it wrong, read the license in the package and record it as a `[[PackageOverrides]]` entry with `license.override` and a `reason` in `osv-scanner.toml`.
