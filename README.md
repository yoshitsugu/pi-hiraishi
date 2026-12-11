# pi Hiraishi

English | [日本語](README.ja.md)

Filesystem and HTTP isolation for pi, powered by [Anthropic Sandbox Runtime](https://github.com/anthropics/sandbox-runtime) (SRT). Choose permissions per session; ordinary tool calls need no approval.

## Install

Requires Linux (x86-64 or ARM64), Node.js 22.19+, pi 1.4.x, bubblewrap, socat and ripgrep, with working user namespaces. SRT is pinned to 0.0.81.

```sh
pi install git:github.com/yoshitsugu/pi-hiraishi
```

- Keep Hiraishi, its dependencies, Node and the configuration outside writable grants.
- Use a separate installed copy when developing this repository.
- If isolation fails, tools are refused; there is no unconfined fallback.

## Configuration

Save settings to `~/.pi/agent/hiraishi/config.json` (or the same place under a custom pi agent directory).
`HIRAISHI_CONFIG` overrides the path, and JSON comments are supported. A missing file uses these defaults:

```json
{
  "maxNetworkMode": "http-all",
  "readOnly": [],
  "readWrite": [],
  "maxReadOnly": [],
  "maxReadWrite": [],
  "denyRead": []
}
```

The session working directory is readable and writable, including deletion. Everything else is granted with these settings:

| Setting | Purpose |
| --- | --- |
| `readOnly` | Reference repositories, documentation, skills and toolchains (read only). |
| `readWrite` | Caches and other directories that tools may modify. |
| `denyRead` | Files or directories to hide, such as `.env`. Missing paths are accepted. |
| `networkMode` | The startup network mode (see below). Defaults to `allowlist`. |
| `maxNetworkMode` | The highest mode that can be reached while running. Modes are ordered `off` < `allowlist` < `http-get` < `http-all`. Defaults to `http-all`, so a person can always raise the mode. |
| `network` | `allow` and `deny` host lists for the network (see below). Both are empty by default. |
| `auditor` | Who judges a `get` request for a destination outside the allow list (see below). Omitted: the auditor uses the session's model and thinking. `false`: the user decides. |
| `definitionRepeats` | When you are told that a refused definition is asked for again (see [Dictionary of host operations](#dictionary-of-host-operations)). Defaults to 3 times within 10 minutes. |
| `maxReadOnly`<br>`maxReadWrite` | Path ceilings for requests that need no confirmation (next paragraph). |

`maxReadOnly` and `maxReadWrite` grant nothing by themselves. They widen the path ceiling that `--hiraishi-grants`, `hiraishi_subagent` and a host command's `{cwd}` are checked against before a dialog. The session working directory and the configured `readOnly` and `readWrite` grants are already inside that ceiling, so requests for them need no dialog. Add an entry here to accept, without asking, a request for a path outside them. `maxReadWrite` also counts as a read ceiling.

Paths:
- Use absolute paths or `~/...`. Globs are rejected.
- Grants must name existing directories.
- A `readOnly` grant may contain the working directory or a `readWrite` directory: those writable roots stay writable, while their siblings under the grant remain read-only.
- HOME and pi's state directory cannot be granted whole. Grant the specific subdirectories you need.

Safety:
- Tools get a fresh HOME and temporary directory, and no credentials from the host environment.
- Known credential paths are denied automatically. Hide any other secrets inside allowed directories with `denyRead`.
- Writes change host files directly. Keep a separate copy of work you cannot lose.
- `protectedNames` (default `[".git", ".pi"]`) names what the sandbox may never write below the working directory or a `readWrite` directory. The name directly below each of those roots is kept out of reach whether or not it exists, so the sandbox cannot create one; every entry with that name down to three levels below a root is denied whole, as a file or a directory. Matching ignores case. Names you add (`".hg"`, `".svn"`, `".bundle"`) are protected the same way.
  - `.git` holds what git on the host executes: hooks, configuration such as `core.fsmonitor`, a `commondir` that redirects to another git directory, and the git directories of submodules and worktrees. Files in the work tree stay writable and `git status`, `git diff` and `git log` work at the repository root (a subdirectory cannot look up the repository through the kept-out `.git`), but `git init`, `git commit`, `git add`, `git stash` and other commands that change the repository fail; run them through a registered host command (`hostCommands` with `hiraishi_host`).
  - `.pi` holds what pi reads when it starts: project extensions, settings, MCP servers, the system prompt and themes. A sandbox that could write it would get code executed on the host at the next start, so editing a project's `.pi` also goes through a registered host command.
- A writable directory that holds a protected name as a symlink refuses to start: the sandbox could remove the link and put an entry of its own in its place. Use a real directory instead.
- Not covered: entries deeper than three levels below a writable root, entries that appear after the sandbox starts (whether the sandbox or the host created them, for example a clone during the session), and metadata that a different name points to (Git's `--separate-git-dir`, a `gitdir:` file, a `commondir`). Add that name to `protectedNames` to protect it. Treat a directory the sandbox wrote like an untrusted checkout and start a new session after such a change. Project trust reaches directories below the trusted one, so do not start pi in a subdirectory the sandbox wrote.

If socat is not on PATH, set `"socatPath": "/absolute/path/to/socat"`.
Apply changes with a new session or `/reload`.

## Network

The default mode is `allowlist`: only the hosts in `network.allow` are reachable, over HTTPS (port 443) and only with GET and HEAD. The human command is `/hiraishi`:

- `/hiraishi` shows this session only: the mode, how many destinations the auditor has admitted and the limit (`監査役の許可 3/20`), and every grant in force with its effect, destination, remaining time and how often it was extended.
- `/hiraishi off` stops everything: the allow list and the grants in force are refused, and the tools and subagent sandboxes that are running are stopped — even when the mode is already `off`. A host command that is already running, and a worker it started, are not stopped: off reaches this session's runner and the subagent sandboxes it started. The screen then says that nothing passes and which mode `/hiraishi on` returns to.
- `/hiraishi on` restores the mode that was in force just before the off; with nothing remembered (the session started with `off`) it returns to `allowlist`, and with a session ceiling (`maxNetworkMode`) of `off` there is nothing to restore and it says so. It restores the mode only: a subagent stopped by `off` stays stopped, so start it again.
- `/hiraishi <mode>` still switches directly, and `/hiraishi-network` is the older name of the same command: the same screen, the same arguments, the same `off` and `on`.

| Mode | Allowed traffic |
| --- | --- |
| `off` | No external access. The allow list is stopped too. |
| `allowlist` (default) | GET and HEAD over HTTPS (port 443) to the hosts in `network.allow`. |
| `http-get` | HTTP/HTTPS GET and HEAD to public DNS hostnames, on any port. |
| `http-all` | All HTTP methods to public DNS hostnames, on any port. |

`network.allow` and `network.deny` are host names and are empty by default:

```json
"network": { "allow": ["registry.npmjs.org"], "deny": [] }
```

- A host in `network.deny` is refused in every mode, before any list admits it.
- The lists take public DNS host names only: no scheme, port, IP address, `localhost` or single-label name, and no wildcard.
- The lists admit HTTPS on port 443 only. A plain HTTP request, or any other port, needs `http-get` or `http-all`.
- A GET or HEAD that carries a body is refused in every mode.
- A host that is not in the allow list is refused. To ask for one, use `hiraishi_request` with the effect `get <host>`: GET and HEAD to that host over HTTPS for a limited time (60 minutes by default, at most 120), ending with the session.
- To send a body or use a method that changes the remote, ask for `send <host>`: every HTTP method to that host over HTTPS for the same kind of limited time. A grant covers port 443 only — a `get` grant admits GET and HEAD, a `send` grant admits every method; nothing a grant covers opens another port, a CONNECT tunnel, an Upgrade, or a GET or HEAD with a body.
- The auditor decides that request with one model call. It sees only the destination, the name of the working directory and the destinations this session already admits — never the conversation, the task, a child's output or the agent's reason. It answers allow, deny or escalate; an escalate asks you in a dialog, refusal first.
- `auditor: false` makes every such request your decision in a dialog. If the auditor fails twice, the session asks once how to continue: keep the auditor, decide these requests yourself, or refuse them.
- A `send` is never put to the auditor: only you decide it, in a dialog that names the effect and says that every method is admitted and that the remote can be changed. The dialog offers three answers: allow, refuse sending only, or refuse the destination; closing it without choosing is the refusal to send only. Refusing sending closes every method except GET and HEAD, so reads to that host keep working through the allow list; refusing the destination closes it whole, like a refusal in a get dialog. Either refusal is remembered for the rest of the session. When the mode is already `http-all`, every method is admitted without a grant, so no dialog appears. A send grant is your decision and is not capped by the session's `maxNetworkMode`, so a session whose ceiling is lower is told that in the dialog before you answer.
- The dialog that decides an effect waits at most 300 seconds, counted from the request itself. The dialog closes at the deadline and the request is refused: the agent goes on without the effect and reports it as unresolved. Nothing is left pending, no grant is made, and the destination is not remembered as refused. The same deadline covers a `get` you decide yourself; the auditor's own timeout is separate and runs inside it.
- A get grant and a send grant for the same host are separate rows with their own expiry, so granting one never shortens the other.
- The auditor may admit 20 destinations in one session (a provisional number, not a setting). It counts destinations, not grants: asking again for the same host after its grant expired, or extending it, does not use another one. Once all 20 are used, a `get` is refused without asking the auditor or you, and the result says how to ask for more: send the same `get` with the marker `枠の追加 <件数>` (`addHosts`, 1 to 20) and a reason that says what the destinations are for, which hosts are needed and how many. If that add is put to you, the dialog names the destination and says that allowing the increase admits that destination too, so one answer never admits a host you were not shown. The auditor does not take that reason on trust: it is checked against this session's refusals and the destinations it already admitted, and an unsure answer asks you in a dialog. An add stays for the session even if the request it came with is refused, and one add never exceeds 20 destinations.
- A grant the auditor made for a `get` can be extended with the marker `延長 <分>` (`extendMinutes`) instead of opening a new one. While the grant is in force the extension is added to its own expiry, so a short extension never shortens a grant; once it has run out, the extension starts from now. Either way it cannot outlast the session. The reason is shown to the auditor, which checks it against this session's record of that destination: how many connections it opened and when it was last used. A grant you decided yourself, and a `send` grant, are not extended; ask again after they expire. Neither marker opens a destination the rules refuse.
- For a marked request the auditor sees one fixed JSON object: the destination, the working directory's name, the destinations this session already had admitted, the claim (the reason), and the record it is checked against, which is the use of that destination (connections and last use) or the session's refusals (destination, classification and time). It is never given a command, a request body, a header or a credential.
- A grant lives in memory only. After it expires, new connections and new requests are refused, while a transfer already under way is not cut. `off`, `network.deny` and the shapes no grant opens stay refused.
- A destination you refused in the dialog stays refused for the session, without asking the auditor or you again. It is refused in the runner too, in every mode, like `network.deny`. A refusal to send is narrower: it is handed to the runner as well and refused in every mode, but only for the methods other than GET and HEAD.
- A host command child receives every destination you refused when it starts, in `{grants}`; nothing is dropped. A send to one of them is bounced once as well, so a send is not a way around your refusal. A session that has refused more than 400 destinations does not start a child (400 host names of the longest legal length are what one argument can carry), and says so instead of sending a shorter list. Its first request for one is bounced, and a re-ask with a reason goes to that child's own user, not to the auditor. The child's runner refuses such a destination in every mode until that child's user grants it, and the grant opens it in that child only. A destination you refuse after the child has started is not sent to it.
- A destination you refused to send to (送信だけ拒否) reaches both kinds of child too, a host command child in `{grants}` and a subagent from this session. The child's runner refuses every method but GET and HEAD to it, and no grant there reopens sending. For a host command child the two lists together count toward the 400. A refusal made after the child started does not reach it.
- In a session a caller started (a host command child), the auditor still decides a get and nothing about it is asked of you, with one exception: a destination you refused before that child started, asked again with a reason, is put to the child's own user. A `send` is put to the child's own user as at the top level. Without an interactive UI it is refused.
- In `allowlist`, a host that relays to another host (a proxy that fetches by path or URL, a CDN that serves any repository) is admitted only when you write it into `network.allow`.
- Connections to the model provider work in every mode, including `off`.
- Blocked: literal IPs, localhost, private addresses, host Unix sockets, SSH, arbitrary TCP/UDP, SOCKS and WebSocket upgrades.
- HTTPS is inspected through SRT's TLS proxy. Clients that pin certificates or use mTLS may fail.
- **GET alone can still disclose data or trigger remote changes.** `http-all` also allows uploads and remote updates. Readable content may be sent to the model provider.
- A refused tool result names each destination it was refused, the reason (not in the allow list, an expired grant, `network.deny`, `off`, a form no mode opens) and the route that still reaches it: `network.allow`, `hiraishi_request`, or a mode change where one helps. A refusal that belonged to no single running command is listed in every command that was running at the time as attribution unknown. The text is guidance to the model; the sandbox enforces the permissions.
- A bash result adds one line while a grant has less than 15 minutes left, so a long command can be planned before the grant runs out.
- Changing the mode stops running tools and connections. Interrupted calls must be retried, and completed effects cannot be undone.
- Switching sessions or running `/reload` restores the configured mode.

### Auditor

```json
"auditor": false
"auditor": { "model": "ollama-cloud/glm-5.3-flash", "thinking": "low" }
```

The auditor is one model call with no tools. `model` is `provider/model`; `thinking` is one of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Omit either to use the session's. `false` turns the auditor off and leaves every `get` to you. It is configuration only: `--hiraishi-grants` cannot set it, so a caller cannot choose who approves its own request.

## Tools

`read`, `write`, `edit`, `bash` and the `!` / `!!` commands run in the same sandbox.
Custom tools that are not adapted are refused.

- Files are limited to 32 MiB.
- Shell commands time out after 120 seconds by default, or up to one hour when set explicitly.
- Commands and their descendants stop on completion or cancellation, so persistent background servers are not supported.

### hiraishi_subagent

Each call runs a child in its own sandbox.

- By default: the network mode the parent has now, working directory only. Configured extra grants are not inherited; configured `denyRead` rules are.
- `review` mode (default): `read` and `bash`, with the working directory mounted read-only. The child runs `git diff`, `git status` or any other inspection itself; a command that writes the workspace fails, and only its temporary directory and home (both discarded at the end) are writable. A command that exits non-zero comes back to the child unless a destination was refused; a refused destination, or a command that never exits, goes to the parent. A review child cannot be given `readWrite` grants. Only the files are read-only: `bash` has the network the child is given, so pass `permissions.networkMode: "off"` (a narrowing, no approval) when the review needs none.
- `work` mode: also `write` and `edit`, and the workspace is writable.
- A child also starts with the parent's `get` grants that are still in force (more than a second left), with the same expiry; extending them stays the parent's. A `send` grant is not passed on, nor a grant for a destination the parent's user refused, and nothing is passed on while the parent is `off`.
- In `work` mode a child may call `hiraishi_request` for a `get` when a destination is refused. The parent's auditor decides it, the parent's quota counts it, and the grant ends with the call; the parent does not keep it. What the child's mode, lists and grants already admit needs no request, and what the rules refuse is refused as at the top level. A child cannot define a host operation. Anything else that would need the parent or the user — a `send`, `extendMinutes`, `addHosts`, a destination the parent's user refused, an auditor escalation or failure, a full quota — is refused without a dialog, and the run ends there as `blocked` so the parent receives it. The parent's `/hiraishi` screen counts the child's destinations in the auditor's quota, but does not list the child's grants, which ended with it.
- A child cannot delegate recursively or change its own permissions (it can only ask for a `get` as above).
- Choose a model with `model: { "provider": "...", "id": "..." }`. Omit it to use the parent's model. An unknown model or a provider failure stops the run without switching models. Pi handles authentication on the host; credentials never reach the sandbox.

**Adding permissions (`permissions`)**
- `networkMode`, `readOnly`, `readWrite` and a `reason`. They apply to that call only.
- The network mode a child may use starts at the mode the parent has now; asking for more (raising `networkMode` or `maxNetworkMode`) always asks the user, whatever `approval` says, and without an interactive UI the call is refused. Asking for more than the configured `maxNetworkMode` is refused the same way. Directories must stay inside the session's path ceiling (configured grants plus `maxReadOnly` / `maxReadWrite`).
- Requests beyond the path ceiling are refused. With `"approval": "user"` the user is asked to cancel, run with default permissions, or run as requested. Without an interactive UI the call stops.
- The parent is instructed to request only what the user's approved task covers. That is guidance to the model; SRT enforces the permissions that are chosen.

**Narrowing permissions (`permissions`)**
- `denyRead`: paths only this child cannot read. They are added to the session and configuration `denyRead`, which can never be removed.
- `workspace`: an existing directory inside the parent's working directory, used as the child's working directory and default read/write root. A path outside the parent, a missing path, or a symlink that resolves outside is refused.
- Both only narrow the child, so no approval is needed.
- Hiding a file the child needs makes its reads fail. The child reports this as a constraint instead of probing other paths.
- If `workspace` names only part of a repository, the child cannot read `.git`, so `git` in a `review` child does not work.

**Limits**
- Controls are path based. Hard links, bind mounts and other aliases can reach the same data through an allowed path, so this is not a complete data boundary.
- A write outside `workspace` can be silently discarded instead of failing. Have the child write deliverables inside `workspace`, and check from the parent when they matter.

Example arguments (replace the provider and ID with a registered model):

```json
{
  "task": "Update the API integration using the current documentation.",
  "mode": "work",
  "model": { "provider": "your-provider", "id": "your-model-id" },
  "permissions": {
    "networkMode": "http-get",
    "approval": "user",
    "reason": "Reading the current API documentation needs network access."
  }
}
```

## Host commands

When you need a host program the sandbox cannot reach, declare it under `hostCommands`. A typical case is the control client of a terminal multiplexer that talks over a Unix socket. Nothing runs without an entry.

```json
{
  "hostCommands": [
    {
      "name": "hc",
      "path": "/usr/bin/hc",
      "starts": "run",
      "operations": [
        { "name": "run", "argv": ["run", "--bg", "--name", "{name}", "--cwd", "{cwd}", "pi", "-e", "{hiraishi}", "--hiraishi-grants", "{grants}", "{task}"] },
        { "name": "send", "argv": ["send", "{name}", "{task}"] },
        { "name": "read", "argv": ["read", "--lines", "{lines}", "{name}"] },
        { "name": "list", "argv": ["ls"] }
      ]
    }
  ]
}
```

The model calls the declared operations through `hiraishi_host`. It cannot choose the binary, add flags or use a shell; it can only supply values for the placeholders.

### Placeholders

Each placeholder fills a whole argv entry.

| Name | Meaning |
| --- | --- |
| `{name}` | The name of a child that was started. |
| `{cwd}` | An existing directory. It becomes the child's working directory and default read/write root. |
| `{task}` | The task text. It may not start with `-` or `@` (the started program could read it as an option or a file). |
| `{grants}` | The permissions JSON passed to the child. |
| `{lines}` | The number of lines to read (an integer from 0 to 2000). |
| `{timeout}` | The time limit of this call, in seconds. |
| `{hiraishi}` | The path of the running Hiraishi extension. Put it where the started `pi` loads an extension (after `-e`). |

What the child needs to know about the session that started it travels inside `{grants}`, which the bridge always rewrites: that it is a delegated child. Every placeholder is one argv entry, so a template means the same whatever program it runs, and a wrapper script that receives the values as positional arguments passes the same information.
A `{hiraishi}` placed where `pi` does not load an extension (after `--`, or as the value of another option) starts a child without Hiraishi; because `{grants}` is required with it and is passed as `--hiraishi-grants`, such a `pi` normally stops on the unknown option, but write templates so that `{hiraishi}` follows `-e`.

How `{cwd}` is handled:
- The session workspace, write grants and anything inside `maxReadWrite` are used without asking.
- Any other directory asks the user in interactive sessions; without an interactive UI the request is refused. The dialog names the command and the resolved `cwd`, then shows what the child would hold beyond the session. New read and write paths carry `+`, a dropped or replaced value carries `±`, write paths and `denyRead` paths the session already holds say "same as the session". Network is compared with the mode the session has now (a child may use the session's own mode without a question), delegation with the session ceiling, and reads say "no additions beyond the session ceiling" because the child's read set may be narrower than the ceiling. Every shown path and value is stripped of control, ANSI and bidi characters, so a path cannot forge a line. Read paths are shortened to `~` and folded to three plus a remainder; write destinations, hidden paths and delegable commands are listed in full. The danger level and its reasons come from four deterministic conditions: a write outside the working directory, network enabled, delegation to a child, and a relaxed `denyRead`. The choices are 実行 (run), 拒否 (refuse) and 詳細 (details); a high danger level puts 拒否 first, so the first Enter does not grant it. 詳細 shows every path and the normalized grants, then returns to the same dialog. Only 実行 starts the command. An operation that does not use `{grants}` says so and shows no diff or danger level. The task text appears last, on one line with control and bidi characters removed: it is information for the user, not a permission argument.
- A child workspace is writable, so a read-only path outside the write ceiling cannot be used.
- Pass a subdirectory to narrow the child's working directory and default read/write root. `{cwd}` does not narrow its permissions: the configured `readOnly` and `readWrite` grants inside the session ceiling still pass to the child, and `denyRead` in `{grants}` can hide parts of them, including inside `{cwd}`.
- A write outside `{cwd}` can be silently discarded. Have the child write deliverables inside `{cwd}`.

### Operations that start a child

`{grants}` is required on the operation named by `starts` and on any operation that uses `{hiraishi}`, so a child cannot fall back to its own configuration and bypass the ceilings.
An operation that starts the host `pi` without `{hiraishi}` runs outside Hiraishi; in that case write both placeholders.

The bridge rebuilds the child's permissions every time:
- The requested paths are passed, together with every configured `readOnly` and `readWrite` grant that stays inside the session ceiling. `{grants}` does not have to request those.
- A `{grants}` that names no `networkMode` gives the child the mode the session has now (lowered to a requested `maxNetworkMode`). The destination lists (`network.allow`, `network.deny`) are the ones in the configuration the child reads. The network mode and its ceiling are capped at the session ceiling.
- The session `denyRead` is added.
- The expected working directory is pinned (the child verifies it).
- `maxReadOnly` and `maxReadWrite` are not passed.
- Commands with `starts` are not passed, so a child cannot delegate again.
- A requested path the configuration cannot hold is refused, not dropped.
- Your instructions are passed (see below). A `{grants}` that carries `instructions` itself is refused.

### Your instructions

Hiraishi records what you type in a top-level session, so that later decisions can be checked against what you asked for. `/hiraishi` shows how many instructions the session holds.
- Recorded: what you type in pi's interactive UI after it starts, and the message arguments on the command line. A `/skill:` or prompt template is recorded as you typed it, not expanded.
- Not recorded: the contents of `@file` arguments, piped stdin (which runs pi in print mode), print, JSON and RPC modes, input from extensions, the agent's output and tool results. pi puts `@file` contents in front of the message as file blocks, at startup and when `/tree` or `/fork` puts that message back in the editor; only the text after the last block is recorded (so text you type that itself contains `</file>` and a line break is cut there), and an input that is file blocks alone records nothing.
- A session started with a non-empty `--hiraishi-grants` (as a host command starts a child) records nothing typed into it: the agent that started it can type into its terminal. It holds only the instructions its parent's bridge passed in `{grants}`.
- Each instruction is written to the session log after pi saves your message, and names that message. An instruction counts while its message is on the current branch, so going back with `/tree` drops the instructions of the branch you left. `/fork` and `/clone` keep the instructions of the branch they copy, and `/resume` or `--continue` keep those of the session they open.
- An instruction keeps its first 4 KiB (UTF-8). A child receives the newest instructions that fit 16 KiB (counted as UTF-8 bytes of the JSON) and what one argument leaves next to the refused destinations, refused definitions and hidden paths, and is told how many older ones it did not receive. A session whose refusals leave no room even for that count does not start a child.
- An instruction you type after a host command child has started does not reach that child.
- An input that never becomes a message (withdrawn with Esc, refused by pi, handled by another extension) is not recorded, and a message an extension or RPC sent is never taken for one of yours. A message pi stores differently from what you typed (rewritten by another extension after Hiraishi saw it) is not recorded either. Two templates or skills sent while neither has become a message yet can be recorded against each other's message.
- Accepted risks: text another extension places in the editor, or an input another extension rewrites before Hiraishi sees it, is recorded as you send it. A host command that types into another terminal (a terminal multiplexer's send) makes text typed there an instruction of the top-level pi in that terminal; Hiraishi cannot tell it apart.

Operations that take `{name}` reach only children started by the same command in the same session. Switching sessions or cancelling clears that list and aborts a running host call. Only the direct host process stops: a child the program started in the background keeps running, and this session can no longer control it.

### Environment variables (`env`)

An allowlist of variable names to pass from the host `pi` process to that command.

- They are added to the fixed environment (`HOME`, `PATH`, `TERM`, locale, XDG and D-Bus entries).
- Names must match `[A-Za-z_][A-Za-z0-9_]*` and are checked when the configuration loads.
- A value is passed only if the host process has it.
- Configuration only; rejected in `--hiraishi-grants`.
- Hiraishi adds no tool-specific variables. If a program needs an inherited variable, such as the caller's identity for a terminal control client, name it here.

```json
"env": ["CONTROL_SOCKET", "SERVICE_TOKEN"]
```

Passed values become ordinary environment for the command. A token or a socket path gives it the authority that goes with it. Declare only trusted programs and pass only the names they need.

### Commands kept for children (`delegable`)

A command with `"delegable": true` stays available to delegated children. The default is `false`.

- It cannot be combined with `starts` (rejected at load time).
- Its operations cannot use `{hiraishi}` or `{grants}`.
- Only commands the parent still has are passed. `{grants}` cannot add names.
- A kept command runs host programs with the child's permissions. Mark only fixed commands you are sure are safe to delegate, such as a dedicated wrapper that runs tests inside a sandbox.

## Dictionary of host operations

The agent can propose a host operation: a bash script that will run on the host, outside the sandbox, with your credentials. It asks `hiraishi_request` for `define <name>` with a `definition`, and an admitted definition goes into a dictionary that every project shares. Running an operation is not available yet; this release only builds the dictionary.

- The dictionary is `~/.pi/agent/hiraishi/operations.json` (directory mode 0700, file mode 0600). The sandbox can neither read nor write it.
- A name is lower-case letters, digits and hyphens, starting with a letter, at most 40 characters. A definition has a one-line `description` (at most 300 characters), a `script` (at most 16 KiB, no control characters other than tabs and line breaks), `args` (up to 16 upper-case names, each `text`, `name` or `int`, passed as environment variables), `env` (up to 16 host variable names to pass on) and `timeoutSeconds` (1 to 600, default 120).
- Who decides:
  - The auditor reviews the definition alone, never the agent's reason or the conversation. Allow adds it; deny refuses it; escalate asks you.
  - With `auditor: false`, every definition is your decision.
  - Without an interactive UI, a definition that needs you is refused. A host command child asks its own user. A subagent cannot define at all.
  - A host command child receives, in `{grants}` when it starts, the definitions refused in the session that started it (at most 100; a session that refused more does not start a child). The child does not refuse them: its auditor alone cannot admit them, so they go to the child's own user, and are refused where the child has no user to ask. A parent may refuse for itself what a child should still get with a person's approval. Definitions the parent did not refuse, including one refused there after the child started, are judged by the child's auditor as usual.
- Your dialog shows a summary: the name, description, arguments, environment variables, time limit, sha256, the auditor's findings, the agent's reason, the line count of the script, and how many characters other than ASCII it holds (look-alike letters can make a host name read as another). Choose `スクリプトを読む` to read the whole script with line numbers, scrolling with ↑↓ and PgUp/PgDn; Enter or Esc returns to the dialog. The dialog closes after 300 seconds, counted from the request, and nothing is defined. Closing it without choosing defines nothing and is not remembered as a refusal.
- A definition you or the auditor refused is refused for the rest of the session without asking anyone, whatever name it is asked under. A definition the auditor left to you is not put to the auditor again: it comes to you, and is refused where you cannot be asked. A script you refused comes to you again, not to the auditor, when only the other fields change. Any other changed definition is judged anew. When the same definition is refused again 3 times within 10 minutes, you are told once: as a warning on the screen, or, without a screen and in a host command child, in the session log and the request's result. `definitionRepeats` changes both numbers:

  ```json
  "definitionRepeats": { "count": 3, "minutes": 10 }
  ```

  `count` is a whole number from 1 to 100 and `minutes` a number above 0 and at most 1440. It is configuration only: `--hiraishi-grants` cannot set it.
- A name in the dictionary is never replaced. Asking for the same definition again changes nothing; another definition under that name is refused. `/hiraishi` lists the dictionary, and `/hiraishi revoke <name>` removes a definition for every project.
- Each entry stores the sha256 of its whole definition. An entry whose definition is edited by hand no longer matches it, and the dictionary is then unreadable: nothing is defined or revoked until you repair or remove the file. Sessions write the file under a lock; a lock older than 30 seconds is not taken over, and the error names the file to remove when no pi session is changing the dictionary.
- The session log records each decision with the name, and with the sha256 once the definition could be read; never the script.
- The descriptions in the dictionary are part of the tool's description in every project, from the next session or `/reload`.

## Command-line grants

An outer agent or a shell script can start pi with session-scoped permissions through `--hiraishi-grants`.

```sh
pi -e /path/to/pi-hiraishi --hiraishi-grants '{"networkMode":"http-get","readOnly":["/docs"],"readWrite":["/cache"],"denyRead":["/project/.env"]}' --print "Update the API integration from the current docs"
```

Fields of the JSON:

| Field | Meaning |
| --- | --- |
| `networkMode` | The startup mode. |
| `maxNetworkMode` | The ceiling for this run. |
| `readOnly`<br>`readWrite`<br>`denyRead` | **Added** to the configuration. Configured grants stay even if you leave them out. `denyRead` only grows. |
| `replace` | `{"readOnly": [...], "readWrite": [...]}`. Only when given, it replaces the configured grants. Giving both `readOnly` and `replace.readOnly` is an error. The result must still stay inside the session ceiling. |
| `cwd` | The expected working directory. A session whose working directory resolves elsewhere refuses to start. |
| `hostCommands` | Names of configured commands to keep; all others are dropped. Unknown names and commands with `starts` are refused. |
| `noHostCommands` | `true` drops every host command. Combined with `hostCommands`, only those names stay. |

- Every field either narrows the session or stays inside the configured ceilings. `socatPath`, `maxReadOnly` and `maxReadWrite` are rejected.
- `{"networkMode":"off","maxNetworkMode":"http-get"}` starts with the network off and allows raising it up to `http-get`. A `networkMode` above `maxNetworkMode` is rejected. A value above the configured `maxNetworkMode` needs the user's approval, and the approved value becomes the ceiling.
- An empty `hostCommands: []` drops everything, like `noHostCommands: true`.

**Requests beyond the ceiling**
- Interactive sessions ask the user: allow as requested, start with the baseline, or refuse.
- "Start with the baseline" drops only what the request adds. Restrictions still apply: added `denyRead`, `noHostCommands`, `hostCommands` and `replace` narrowing, and a lowered ceiling.
- Without an interactive UI, a refused or malformed request ends the process and prints the reason to stderr. Other startup failures leave the session running with tools unavailable.

Grant paths are canonicalized when loaded and merged. Moving a symlink over an approved path makes the next sandbox start fail. The resolved permissions become the ceiling for `/hiraishi` (alias `/hiraishi-network`), subagents and host commands.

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
