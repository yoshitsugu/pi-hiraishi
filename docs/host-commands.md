# Host commands

[README](../README.md) · English | [日本語](host-commands.ja.md)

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

A program that ends by itself with status 0 gives its output, up to 4 MiB. Any other end is named first, with the output that had arrived: the exit code, the signal, the time limit (`timeoutSeconds`, 120 seconds by default), more than 4 MiB of output, a cancellation, or the reason why it could not be started. At a limit and on a cancellation the program gets SIGTERM, and what it prints after that is lost, and sometimes the last lines before that as well. At a limit the call returns once the program has ended, on a cancellation at once. It may have done part of its work, so the result asks the agent to check before it repeats the call. `Host command cancelled before it started.` means that nothing ran.

## Placeholders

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
- The session workspace, write grants and anything inside [`maxReadWrite`](configuration.md#settings) are used without asking.
- Any other directory asks the user; without a screen to ask (for a worker, without its connected parent's screen) the request is refused. The dialog names the command and the resolved `cwd`, then shows what the child would hold beyond the session. New read and write paths carry `+`, a dropped or replaced value carries `±`, write paths and `denyRead` paths the session already holds say "same as the session". Network is compared with the mode the session has now (a child may use the session's own mode without a question), delegation with the session ceiling, and reads say "no additions beyond the session ceiling" because the child's read set may be narrower than the ceiling. Every shown path and value is stripped of control, ANSI and bidi characters, so a path cannot forge a line. Read paths are shortened to `~` and folded to three plus a remainder; write destinations, hidden paths and delegable commands are listed in full. The danger level and its reasons come from four deterministic conditions: a write outside the working directory, network enabled, delegation to a child, and a relaxed `denyRead`. The choices are always 拒否 (refuse), 実行 (run) and 詳細 (details), in that order. 詳細 shows every path and the normalized grants, then returns to the same dialog. Only 実行 starts the command. An operation that does not use `{grants}` says so and shows no diff or danger level. The task text appears last, on one line with control and bidi characters removed: it is information for the user, not a permission argument.
- A child workspace is writable, so a read-only path outside the write ceiling cannot be used.
- Pass a subdirectory to narrow the child's working directory and default read/write root. `{cwd}` does not narrow its permissions: the configured `readOnly` and `readWrite` grants inside the session ceiling still pass to the child, and `denyRead` in `{grants}` can hide parts of them, including inside `{cwd}`.
- A write outside `{cwd}` can be silently discarded. Have the child write deliverables inside `{cwd}`.

## Operations that start a child

`{grants}` is required on the operation named by `starts` and on any operation that uses `{hiraishi}`, so a child cannot fall back to its own configuration and bypass the ceilings.
An operation that starts the host `pi` without `{hiraishi}` runs outside Hiraishi; in that case write both placeholders.

The bridge rebuilds the child's permissions every time:
- The requested paths are passed, together with every configured `readOnly` and `readWrite` grant that stays inside the session ceiling. `{grants}` does not have to request those.
- A `{grants}` that names no `networkMode` gives the child the mode the session has now (lowered to a requested `maxNetworkMode`). The destination lists (`network.allow`, `network.deny`) are the ones in the configuration the child reads.
- The child may use up to the mode the session has now. A `{grants}` that asks for more asks the user, and without a screen to ask it is refused. A mode or ceiling above the session ceiling (`maxNetworkMode`) is refused without asking.
- The session `denyRead` is added.
- The expected working directory is pinned (the child verifies it).
- `maxReadOnly` and `maxReadWrite` are not passed.
- Commands with `starts` are not passed, so a child cannot delegate again.
- A requested path the configuration cannot hold is refused, not dropped.
- Your instructions are passed (see [Recording your instructions](instructions.md)). A `{grants}` that carries `instructions` itself is refused.
- The route back to this session is passed as `parent.route` (see below). A `parent` a caller writes into `{grants}` is rebuilt and never reaches the child.

Operations that take `{name}` reach only children started by the same command in the same session. Switching sessions or cancelling clears that list and aborts a running host call. Only the direct host process stops: a child the program started in the background keeps running. The host process's standard input is closed immediately after it starts. Only a start stopped before its program starts — by the bridge's checks, or because it could not be started — revokes the token. A program that started and then failed or was cancelled keeps the token so a late child can still receive the parent's off, later instructions and dialog answers. After such a failure or cancellation, the worker row stays hidden until the child connects; it then appears, `{name}` operations reach it, and another start with the same name is refused. Switching sessions still ends the route.

## The route to the parent

Every child this session starts receives `parent.route` in `{grants}`: the path of a Unix socket in a 0700 directory under the host's temporary directory, and a token of 32 random bytes as hex, bound to the child's name. Any operation that runs `{hiraishi}` receives it, not only the command's `starts` operation. The directory and socket are created when the first child start is attempted, even if a later check cancels that start, and remain until the end of the session; a session that never attempts one creates nothing. If no socket can be created — the temporary directory is unusable, or the path would exceed the 107 bytes or carry a control character that the child's own grants parser refuses — the child starts without a route, the start itself does not fail, and the user is told once per session in one line. Each child whose start was attempted is recorded as `route-absent` by name. In a session without a UI, route warnings and the failure of a startup, an off, an `on`, a mode name or a `/tree` also go to standard error; a `/tree` failure is not shown if pi exits right after the move. The child connects before its sandbox starts and says hello with the token; the parent answers with its whole state — whether it is off, its off count, whether typed input is not recorded yet (a flag only, never the text), the instructions it holds, and whether it has a screen — and sends the whole state again on every change. A connection whose state could not be sent is closed and receives no resend. One warning names the worker, and `route-send-failed` is recorded. After updating Hiraishi, end the running workers, `/reload` or restart every running parent too, and start the workers again from it. Parent and child running different versions do not connect: the parent's off does not arrive, and the child's screen reports that the route could not be connected.

- The parent's `/hiraishi off` reaches the child over this route: the child stops its network, its running host operations and its subagents like a local off. While the parent is off, the child's `/hiraishi on` and mode names are refused with the reason (its own off still passes). When the parent turns on again, only that prohibition lifts: the child stays off until its own user types `/hiraishi on`, which returns to the last selected mode, or the startup mode if none was selected ([details](network.md#modes-and-hiraishi)). A child that starts while the parent is off starts with the network off and never opens it. Its ceiling is off too — the child's ceiling is the mode the parent had at its start — so the parent's later on does not reopen it: it must be started again. Every off carries a count: repeating `/hiraishi off` while already off is delivered again and stops work started since the previous off, while an instructions-only state with the same count stops nothing. If the parent has returned on before the child's own `/new` or `/reload`, the child starts in its startup mode, just as after a local off.
- Instructions the parent records later arrive whole over the route, and the child replaces the instructions it holds; its judgments and its subagents' judgments use the replaced set.
- While the parent is off, a request to start a child with more network than the session has is refused without a dialog: the child would start off anyway, so the answer would decide nothing. A child that asks for no wider network starts as before.
- Guards: the directory is 0700; a token is accepted once at a time, and the parent still refuses it while the previous connection is open (a reconnect after that connection closed is accepted, for the child's `/reload` and `/new`; if a connection opened but closed before the first state, the child retries three times, 100 ms apart, inside the original 3-second deadline, while a missing socket and a broken state are not retried); an unknown token, a first line that is not hello, a line after hello other than a valid dialog ask or cancellation, a line over 256 KiB, or no hello within 5 seconds ends the connection without an answer. The child gives up on a route whose first state does not arrive within 3 seconds, records the absence and is told in one line, and starts as without one. The sandbox cannot connect to the socket at all, even in a readable place. Dialogs, records and notifications omit the token. Every result and error text the bridge returns, including dictionary operation results, is redacted for the tokens this session issued, revoked ones included, and for the token this session received from its parent. That guarantee covers only contiguous tokens known to this session: a token issued before the parent's `/new`, `/fork`, `/resume` or `/reload` (already unusable), one split across a terminal line wrap, another process's token, a token this session does not know, and a fragment that begins mid-token at the 16 KiB cut in dictionary operation output are not covered. The sandbox cannot connect to the socket even with the token.
- Accepted risks: a worker that keeps the connection open but does not read it, such as a stopped process, may receive no off and produce no notice. A child whose connection closes keeps the state it had when the connection closed — if the parent was off, the prohibition stays, and it survives the child's own `/new` and `/reload`: the process remembers the last whole state heard on that route token, so a child that cannot reconnect uses those instructions instead of its argv and starts off if that state was off; restoring then means starting the worker again from the parent (the refusal says so). Typing in the parent while it is waiting for the worker keeps auditor-only approvals from proceeding until that call ends; if the route closes with the unrecorded-input flag set, they stay blocked. If the parent is still running, the worker can reconnect with its own `/new` or `/reload`; if it cannot connect, start the worker again from the parent. `/tree`, `/fork`, `/new`, `/resume` and `/reload` in the parent end the route and it does not come back. A worker's own `/tree` replaces only its sandbox and keeps its parent route connected. After a parent switch, Hiraishi tells you once how many workers were connected, even if the new session fails to start; a cancelled parent switch leaves the route connected. Quitting shows no notice. The new session's screen lists no worker — the old ones do not appear as 切断. A child whose own Hiraishi startup fails after connecting closes its route as well, so the parent never lists an unusable worker as connected. Host processes running as the same uid are outside the boundary: the token travels in the child's argv, where the same uid can read it. Mode-changing commands run one at a time in the order they arrive, whether typed in the child or received from the parent. A command still waiting in line when a later off was issued ends without switching and without lifting the stop, and is recorded as failed; a command already mid-switch finishes as it was, and an off that arrives while that switch is in progress takes effect after any switch or startup that began earlier has finished. An off typed before or during `/tree`, including while its summary is being made, stays in force: the new branch starts off. Mode memory, configuration reloading, unavailable sandboxes and the handoff of an off during these switches follow [Modes and `/hiraishi`](network.md#modes-and-hiraishi). An off preserved by `/tree` shows one recovery notice; while the parent is off, it says to wait for the parent, or to start the worker again from the parent if the route is cut, rather than suggesting `/hiraishi on`. A remembered parent off still applies when the child cannot reconnect, as above.

## Worker dialogs

- A worker is a child whose `{grants}` contains `parent`. Its network, `read`, definition, run, auditor-failure, host-command and subagent approval questions travel over the route and appear on the parent's screen, never in the worker's tab. A `--print` worker can ask too. A manually started session whose grants have no `parent` keeps its local dialogs.
- The parent's own questions and every worker's questions share one FIFO. They appear one at a time, whether the parent is idle, running a tool, already showing its own dialog, or two workers ask together; answers cannot swap between questions. Reading a script or approval details and returning keeps the original question's place. The worker's 300-second deadline includes queueing, and a deadline, cancellation or disconnect withdraws or closes the question. An `off`, in the parent or in the worker, also takes back the worker's questions whose answers it made useless; a definition can still be decided. The parent's own questions wait in the same queue, so one behind a worker's question can reach its deadline without being shown.
- The parent prefixes `要求元: 作業者 <名前>("<場所>")。以下の「このセッション」はこの作業者のことです`, using the name and launch directory it knows, not the worker's claim. The worker name also appears at the end of the title. Control and invisible formatting characters are made visible. Both sides check that an answer is one of the choices currently shown. The answer changes only the worker's grants, refusals and quota; the parent's own decisions do not change. A definition you allow is the exception: it goes into the [dictionary every project shares](host-operations.md).
- Before display, the same redaction function used for tool results replaces this session's issued tokens (revoked ones included) and the token received from its parent with `[redacted]` in titles, continuation text and scripts. A token in any choice is a shape violation and disconnects the connection; choices are never rewritten or mapped.
- If the route is absent or disconnected, or the parent has no screen, the question is unavailable: the request is refused, no user refusal is remembered, and the worker is told to report it to the session that started it. A startup request that exceeds the ceiling is refused before the route connects. A worker disconnect or the parent's `/new` closes its displayed and queued questions.
- Both sides record the same UUID; the parent's record also names the worker and is not attached to a coincidentally running parent tool. `queuedMs`, `shownMs` and `waitMs` separate time in the queue from time on screen. A script-reading record (`dialogKind: 'read'`) stays on the side that displayed it.
- A worker's `get`, `send` or `read` that reaches the deadline is [held](network.md#requests-you-did-not-answer-in-time) and listed in the parent, with a code the parent gives it. Only the parent decides it: `/hiraishi allow` and `/hiraishi deny` in the worker's tab are refused and recorded, because an agent can type there. Your answer travels to the worker, which runs the rules on its own session, makes its own grant or refusal, and starts its agent again after an allow; the parent's permissions do not change. After a parent `off`, the worker stays off until `/hiraishi on` in its own tab, so turn both on before you allow. The requests of a worker disappear when its connection ends, and with the parent's `/tree`.
- After hello, only valid dialog asks and cancellations, held requests (at most 16 on one connection), their withdrawal, and the replies to your answers are accepted. A title is at most 64 KiB in UTF-8 and the actual JSON-escaped line at most 256 KiB; a script is at most 16 KiB, there are at most 6 choices of 200 Unicode code points each, without control or invisible formatting characters, and one connection may wait on 4 questions. A malformed or over-limit line, or an active ID reused on one connection or across connections, disconnects that connection; the parent keeps accepting valid work.
- The parent closes each question 310 seconds after receipt, even if the worker stalls, so the next question can proceed.
- Accepted risk: while questions are waiting, the next one opens as soon as you answer, so you reach the editor to type `/hiraishi off` only after the last one. Each worker can have at most 4 questions waiting. A screen another extension opens over a question is outside this queue, and the question under it takes keys as soon as that screen closes.
- A dialog can open while you type in the parent. In the terminal, each new screen ignores keys, including Enter and Esc, until input pauses for one second. This also applies when opening details or returning to the original question.

## Where the programs may be

A host command runs outside the sandbox, so Hiraishi takes no program from a place that an agent can write. An agent could have replaced it. Those places are the working directory, `readWrite`, `maxReadWrite` (a subagent can be given it without a question) and, in a worker, the same places of the sessions that started it.

- A `path` in one of them, or reached through a link in one of them, is refused, and nothing runs. Put the program somewhere else, such as `~/.local/bin` or `/usr/local/bin`, and change its `path`.
- `PATH` is the one pi was started with, without the directories in those places and without relative entries. The rest are passed as real paths, and an entry that cannot be read is left out. A script that calls `git` therefore gets the host's own, not one in the project's `node_modules/.bin` or virtualenv. When a command ends with an error of its own, the result names the entries that were left out because of these places, and relative ones. If it needs a program from one of them, install that program elsewhere. A `pi` that a host command starts itself has this `PATH` too, also for the commands in its sandbox.
- With no `PATH` entry left, no host command starts.
- The same `PATH` rule holds for bubblewrap, socat and ripgrep, which start the sandbox itself. If one of them is only in such a place, or `socatPath` is in one, the session does not start, and the message says so.
- A wide `maxReadWrite` has a price here. With `~` in it, a program anywhere in your home is refused, `~/.local/bin` included. List the directories you want to delegate instead. System directories such as `/usr` are never affected, because no sandbox can be given one.

What this check does not know:

- A directory that you allowed a subagent to write beyond `maxReadWrite`, one that another pi process can write, and one that was in these settings earlier. After you take a directory out of `readWrite` or `maxReadWrite`, look at the programs in it before you use them on the host.
- What a program loads by itself, and a link in a kept `PATH` directory that leads to a program in one of those places.
- A second name for the same file or directory: a hard link into the project, or a bind mount of it.

## Environment variables (`env`)

An allowlist of variable names to pass from the host `pi` process to that command.

- They are added to the fixed environment (`HOME`, `PATH` [as above](#where-the-programs-may-be), `TERM`, locale, XDG and D-Bus entries). `PATH` in `env` changes nothing.
- Names must match `[A-Za-z_][A-Za-z0-9_]*` and are checked when the configuration loads.
- A value is passed only if the host process has it. Setting it in `~/.bashrc` alone is not enough: the shells that start a host command or the sandbox do not read that file. Set it where pi is started.
- Configuration only; rejected in `--hiraishi-grants`.
- Hiraishi adds no tool-specific variables. If a program needs an inherited variable, such as the caller's identity for a terminal control client, name it here.

```json
"env": ["CONTROL_SOCKET", "SERVICE_TOKEN"]
```

Passed values become ordinary environment for the command. A token or a socket path gives it the authority that goes with it. Declare only trusted programs and pass only the names they need.

## Commands kept for children (`delegable`)

A command with `"delegable": true` stays available to delegated children. The default is `false`.

- It cannot be combined with `starts` (rejected at load time).
- Its operations cannot use `{hiraishi}` or `{grants}`.
- Only commands the parent still has are passed. `{grants}` cannot add names.
- A kept command runs host programs with the child's permissions. Mark only fixed commands you are sure are safe to delegate, such as a dedicated wrapper that runs tests inside a sandbox.
