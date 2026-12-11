# pi Hiraishi

English | [日本語](README.ja.md)

Filesystem and HTTP isolation for pi, powered by [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime) (SRT). Choose permissions per session; ordinary tool calls need no approval.

## How it works

- **Tools run in a sandbox.** pi's file and shell tools run inside SRT. The session working directory is readable and writable; other paths need a grant in the configuration.
- **The network follows a mode.** The default mode, `allowlist`, admits only GET and HEAD over HTTPS to the hosts in `network.allow`. You switch the mode with `/hiraishi`.
- **The agent asks for more when it needs it.** When a host is refused, the agent can ask `hiraishi_request` for a time-limited grant. The auditor, one model call, decides a `get` or passes it to you; only you decide a `send`.
- **Delegation stays inside the session's ceilings.** Subagents, host commands and pi started with `--hiraishi-grants` are checked against them, and anything beyond asks you or is refused.

## Install

Requires Linux (x86-64 or ARM64), Node.js 22.19+, pi 1.4.x, bubblewrap, socat and ripgrep, with working user namespaces. SRT is pinned to 0.0.81.

```sh
pi install git:github.com/yoshitsugu/pi-hiraishi
```

- Keep Hiraishi, its dependencies, Node and the configuration outside writable grants.
- Use a separate installed copy when developing this repository.
- If isolation fails, tools are refused; there is no unconfined fallback.

## Configure

Save settings to `~/.pi/agent/hiraishi/config.json`. `HIRAISHI_CONFIG` overrides the path, and a missing file uses the defaults. [config.sample.json](config.sample.json) is a commented starting point.

The settings most sessions need:

| Setting | Purpose |
| --- | --- |
| `readOnly` | Reference repositories, documentation, skills and toolchains (read only). |
| `readWrite` | Caches and other directories that tools may modify. |
| `denyRead` | Files or directories to hide, such as `.env`. |
| `network` | `allow` and `deny` host lists for the network. |

Apply changes with a new session or `/reload`. Every setting, the path rules and the protected names are in [Configuration](docs/configuration.md).

## Commands

| Command | What it does |
| --- | --- |
| `/hiraishi` | Shows this session's mode, the grants in force, how many instructions it has recorded, and the dictionary of host operations. |
| `/hiraishi off` | Refuses the allow list and every grant, and stops the running tools and subagent sandboxes. |
| `/hiraishi on` | Restores the mode that was in force before `off`. |
| `/hiraishi <mode>` | Switches to `off`, `allowlist`, `http-get` or `http-all`. |
| `/hiraishi revoke <name>` | Removes a host operation from the dictionary for every project. |

`/hiraishi-network` is the older name of the same command.

## Tools

`read`, `write`, `edit`, `bash` and the `!` / `!!` commands run in the same sandbox.
Custom tools that are not adapted are refused.

- Files are limited to 32 MiB.
- Shell commands time out after 120 seconds by default, or up to one hour when set explicitly.
- Commands and their descendants stop on completion or cancellation, so persistent background servers are not supported.

Hiraishi adds three tools for the agent:

| Tool | Purpose |
| --- | --- |
| `hiraishi_request` | Asks for a `get` or `send` grant to a host ([Network](docs/network.md)), or proposes a host operation ([Dictionary of host operations](docs/host-operations.md)). |
| `hiraishi_subagent` | Runs a child in its own sandbox ([Subagents](docs/subagents.md)). |
| `hiraishi_host` | Calls an operation of a host program declared in `hostCommands` ([Host commands](docs/host-commands.md)). |

## Documentation

| Document | Covers |
| --- | --- |
| [Configuration](docs/configuration.md) | Every setting, path ceilings, path rules and protected names. |
| [Network](docs/network.md) | Network modes, `/hiraishi`, the allow and deny lists, `get` and `send` grants, and the auditor. |
| [Subagents](docs/subagents.md) | `hiraishi_subagent`: `review` and `work` modes, inherited grants, adding and narrowing permissions. |
| [Host commands](docs/host-commands.md) | `hostCommands` and `hiraishi_host`: placeholders, starting children, `env` and `delegable`. |
| [Your instructions](docs/instructions.md) | How Hiraishi records what you type and passes it to children. |
| [Dictionary of host operations](docs/host-operations.md) | Host operations the agent proposes, and who admits them. |
| [Command-line grants](docs/command-line-grants.md) | Starting pi with session-scoped permissions through `--hiraishi-grants`. |
| [SECURITY.md](SECURITY.md) | The security boundary and its limitations. |

## Development

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

- `HIRAISHI_REQUIRE_SANDBOX=1`: fail when sandbox prerequisites are missing.
- `HIRAISHI_TEST_SOCAT=/absolute/path/to/socat`: use a test-only socat.

Pi and installed extensions remain trusted host code.
See [SECURITY.md](SECURITY.md) for the full boundary and limitations.
