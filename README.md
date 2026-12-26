# pi Hiraishi

English | [日本語](README.ja.md)

Filesystem and HTTP isolation for pi, powered by [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime) (SRT). Choose permissions per session; ordinary tool calls need no approval.

## How it works

- **Tools run in a sandbox.** pi's file and shell tools run inside SRT. The session working directory is readable and writable; other paths need a grant, in the configuration, with `--hiraishi-grants` when pi starts, or, for reading a directory, on request while the session runs.
- **The network follows a mode.** The default mode, `allowlist`, admits only GET and HEAD over HTTPS (port 443) to the hosts in `network.allow` (empty by default). You switch the mode with `/hiraishi`.
- **The agent asks for more when it needs it.** When a destination or a method is refused, the agent can ask `hiraishi_request` for a time-limited grant: `get` (GET and HEAD) or `send` (every method). The auditor, one model call, decides a `get` or passes it to you; only you decide a `send`. A `read` grant opens a directory outside the working directory: your path ceiling admits it, or you do.
- **Delegation stays within the session.** A subagent or a host command child starts with the network mode the session has now, and asking for more asks you. Paths are checked against the path ceiling (your grants plus `maxReadOnly` and `maxReadWrite`), and a subagent, a host command child and pi started with `--hiraishi-grants` are also checked against the network ceiling (`maxNetworkMode`). Going beyond a ceiling needs your approval or is refused.
- **Worker confirmations appear on the parent.** A host command child's approval dialogs are relayed over the route and shown one at a time on the parent's screen, never in the worker's tab, including for a `--print` worker. If the route or the parent's screen is unavailable, the request is refused without remembering a user refusal. See [Worker dialogs](docs/host-commands.md#worker-dialogs).
- **Host commands reach host programs.** A host command runs a program on the host that the sandbox cannot reach, as you declared it; the agent supplies only the values for its placeholders.

## Install

Requires Linux (x86-64 or ARM64), Node.js 22.19+, pi 1.11.x, bubblewrap, socat and ripgrep, with working user namespaces. SRT is pinned to 0.0.81.

```sh
pi install git:github.com/yoshitsugu/pi-hiraishi
```

- Keep Hiraishi, its dependencies, Node, the configuration and the programs of `hostCommands` outside the working directory, `readWrite` and `maxReadWrite`.
- Use a separate installed copy when developing this repository.
- If isolation fails, tools are refused; there is no unconfined fallback.

## Configuration

Save settings to `~/.pi/agent/hiraishi/config.json`. `HIRAISHI_CONFIG` overrides the path, and a missing file uses the defaults. [config.sample.json](config.sample.json) is a commented starting point. For example:

```json
{
  "readOnly": ["~/src/docs"],
  "network": { "allow": ["registry.npmjs.org"] }
}
```

Grants must name existing directories; otherwise the sandbox does not start and tools are refused.

The settings most sessions need:

| Setting | Purpose |
| --- | --- |
| `readOnly` | Reference repositories, documentation, skills and toolchains (read only). |
| `readWrite` | Caches and other directories that tools may modify. |
| `denyRead` | Files or directories to hide, such as `.env`. |
| `network` | `allow` and `deny` host lists for the network. |

Apply changes with a new session or `/reload`. After updating Hiraishi, also end the running workers, `/reload` or restart every running parent, and start the workers again from it: a worker left running does not connect to the parent again, so the parent's `off` does not reach it. The full settings table, the path rules and the protected names are in [Configuration](docs/configuration.md).

## Commands

| Command | What it does |
| --- | --- |
| `/hiraishi` | Shows this session's mode, the grants in force, the requests held for you, how many instructions it holds, and the dictionary of host operations. |
| `/hiraishi off` | Refuses the allow list and every grant, stops the running tools, subagent sandboxes and host operations, and starts no host operation until `/hiraishi on` or another mode is chosen. Running host commands are not stopped. The off also reaches the workers that hold the [route](docs/host-commands.md#the-route-to-the-parent) to this session. An off preserved by `/tree` shows one recovery notice; while the parent is off, it gives the parent-off recovery directions instead of suggesting `/hiraishi on`. |
| `/hiraishi on` | Restores the mode remembered under the [decision rules](docs/network.md#modes-and-hiraishi). With no selection, the destination is the configured mode, falling back to `allowlist` only when that mode is `off`, without exceeding the session ceiling. The same section covers `/tree` and an off typed during a session switch. |
| `/hiraishi <mode>` | Switches to `off`, `allowlist`, `http-get` or `http-all`, up to `maxNetworkMode`. Running tools and connections are stopped. |
| `/hiraishi allow <code>`, `/hiraishi deny <code>` | Decides a request whose dialog [ran out of time](docs/network.md#requests-you-did-not-answer-in-time), a worker's included. An allow runs the rules again and starts the agent that asked. |
| `/hiraishi revoke <name>` | Removes a host operation from the dictionary for every project. |

`/hiraishi-network` is the older name of the same command. See [Network](docs/network.md) for the details.

## Tools

`read`, `write`, `edit`, `bash` and the `!` / `!!` commands run in the same sandbox. `read` and `edit` use the file name exactly as written: pi's search for similar spellings (accents, quotes, Unicode spaces) does not apply, because the sandbox cannot always tell a missing file from a hidden one.
Custom tools that are not adapted are refused.

- Files are limited to 32 MiB.
- Shell commands time out after 120 seconds by default, or up to one hour when set explicitly.
- Commands and their descendants stop on completion or cancellation, so persistent background servers are not supported.

Hiraishi adds three tools for the agent:

| Tool | Purpose |
| --- | --- |
| `hiraishi_request` | Asks for a `get` or `send` grant to a host ([Network](docs/network.md)) or a `read` grant for a directory ([Configuration](docs/configuration.md#opening-a-directory-while-a-session-runs)), or proposes and runs a host operation ([Dictionary of host operations](docs/host-operations.md)). |
| `hiraishi_subagent` | Runs a child in its own sandbox ([Subagents](docs/subagents.md)). |
| `hiraishi_host` | Calls an operation of a host program declared in `hostCommands` ([Host commands](docs/host-commands.md)). |

## Limits

- Writes change host files directly. Keep a separate copy of work you cannot lose.
- `.git` and `.pi` are protected by default. `git commit`, `git add`, `git init`, `git stash` and other commands that change the repository fail inside the sandbox, and so does editing a project's `.pi`. Run them through a host command ([Configuration](docs/configuration.md#safety-and-protected-names)).
- **GET alone can still disclose data or trigger remote changes.** Readable content may be sent to the model provider, and connections to the model provider work in every mode, including `off` ([Network](docs/network.md)).
- Pi and installed extensions remain trusted host code. See [SECURITY.md](SECURITY.md) for the full boundary and limitations.

## Documentation

| Document | Covers |
| --- | --- |
| [Configuration](docs/configuration.md) | The settings table, path ceilings, path rules, `read` grants and protected names. |
| [Network](docs/network.md) | Network modes, `/hiraishi`, the allow and deny lists, `get` and `send` grants, and the auditor. |
| [Subagents](docs/subagents.md) | `hiraishi_subagent`: `review` and `work` modes, inherited grants, adding and narrowing permissions. |
| [Host commands](docs/host-commands.md) | `hostCommands` and `hiraishi_host`: placeholders, starting children, `env` and `delegable`. |
| [Recording your instructions](docs/instructions.md) | How Hiraishi records what you type and passes it to children. |
| [Dictionary of host operations](docs/host-operations.md) | Host operations the agent proposes and runs, and who admits them. |
| [Command-line grants](docs/command-line-grants.md) | Starting pi with session-scoped permissions through `--hiraishi-grants`. |
| [SECURITY.md](SECURITY.md) | The security boundary and its limitations. |

## Development

```sh
npm ci --ignore-scripts
npm run lint
npm run typecheck
npm test
```

- `HIRAISHI_REQUIRE_SANDBOX=1`: fail when sandbox prerequisites are missing.
- `HIRAISHI_TEST_SOCAT=/absolute/path/to/socat`: use a test-only socat.
