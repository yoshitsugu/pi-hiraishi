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
- Any other directory asks the user in interactive sessions; without an interactive UI the request is refused. The dialog names the command and the resolved `cwd`, then shows what the child would hold beyond the session. New read and write paths carry `+`, a dropped or replaced value carries `±`, write paths and `denyRead` paths the session already holds say "same as the session". Network is compared with the mode the session has now (a child may use the session's own mode without a question), delegation with the session ceiling, and reads say "no additions beyond the session ceiling" because the child's read set may be narrower than the ceiling. Every shown path and value is stripped of control, ANSI and bidi characters, so a path cannot forge a line. Read paths are shortened to `~` and folded to three plus a remainder; write destinations, hidden paths and delegable commands are listed in full. The danger level and its reasons come from four deterministic conditions: a write outside the working directory, network enabled, delegation to a child, and a relaxed `denyRead`. The choices are 実行 (run), 拒否 (refuse) and 詳細 (details); a high danger level puts 拒否 first, so the first Enter does not grant it. 詳細 shows every path and the normalized grants, then returns to the same dialog. Only 実行 starts the command. An operation that does not use `{grants}` says so and shows no diff or danger level. The task text appears last, on one line with control and bidi characters removed: it is information for the user, not a permission argument.
- A child workspace is writable, so a read-only path outside the write ceiling cannot be used.
- Pass a subdirectory to narrow the child's working directory and default read/write root. `{cwd}` does not narrow its permissions: the configured `readOnly` and `readWrite` grants inside the session ceiling still pass to the child, and `denyRead` in `{grants}` can hide parts of them, including inside `{cwd}`.
- A write outside `{cwd}` can be silently discarded. Have the child write deliverables inside `{cwd}`.

## Operations that start a child

`{grants}` is required on the operation named by `starts` and on any operation that uses `{hiraishi}`, so a child cannot fall back to its own configuration and bypass the ceilings.
An operation that starts the host `pi` without `{hiraishi}` runs outside Hiraishi; in that case write both placeholders.

The bridge rebuilds the child's permissions every time:
- The requested paths are passed, together with every configured `readOnly` and `readWrite` grant that stays inside the session ceiling. `{grants}` does not have to request those.
- A `{grants}` that names no `networkMode` gives the child the mode the session has now (lowered to a requested `maxNetworkMode`). The destination lists (`network.allow`, `network.deny`) are the ones in the configuration the child reads.
- The child may use up to the mode the session has now. A `{grants}` that asks for more asks the user, and without an interactive UI it is refused. A mode or ceiling above the session ceiling (`maxNetworkMode`) is refused without asking.
- The session `denyRead` is added.
- The expected working directory is pinned (the child verifies it).
- `maxReadOnly` and `maxReadWrite` are not passed.
- Commands with `starts` are not passed, so a child cannot delegate again.
- A requested path the configuration cannot hold is refused, not dropped.
- Your instructions are passed (see [Recording your instructions](instructions.md)). A `{grants}` that carries `instructions` itself is refused.

Operations that take `{name}` reach only children started by the same command in the same session. Switching sessions or cancelling clears that list and aborts a running host call. Only the direct host process stops: a child the program started in the background keeps running, and this session can no longer control it.

## Environment variables (`env`)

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

## Commands kept for children (`delegable`)

A command with `"delegable": true` stays available to delegated children. The default is `false`.

- It cannot be combined with `starts` (rejected at load time).
- Its operations cannot use `{hiraishi}` or `{grants}`.
- Only commands the parent still has are passed. `{grants}` cannot add names.
- A kept command runs host programs with the child's permissions. Mark only fixed commands you are sure are safe to delegate, such as a dedicated wrapper that runs tests inside a sandbox.
