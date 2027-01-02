# Configuration

[README](../README.md) · English | [日本語](configuration.ja.md)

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

## Settings

The session working directory is readable and writable, including deletion. Everything else is granted with these settings:

| Setting | Purpose |
| --- | --- |
| `readOnly` | Reference repositories, documentation, skills and toolchains (read only). |
| `readWrite` | Caches and other directories that tools may modify. |
| `denyRead` | Files or directories to hide, such as `.env`. Missing paths are accepted. |
| `networkMode` | The startup network mode (see [Network](network.md)). Defaults to `allowlist`. |
| `maxNetworkMode` | The highest mode that can be reached while running. Modes are ordered `off` < `allowlist` < `http-get` < `http-all`. Defaults to `http-all`, so a person can always raise the mode. |
| `network` | `allow` and `deny` host lists for the network (see [Network](network.md)). Both are empty by default. |
| `auditor` | Who judges a `get` request for a destination outside the allow list (see [Auditor](network.md#auditor)). Omitted: the auditor uses the session's model and thinking. `false`: the user decides. |
| `definitionRepeats` | When you are told that a refused definition is asked for again (see [Dictionary of host operations](host-operations.md)). Defaults to 3 times within 10 minutes. |
| `protectedNames` | Names the sandbox may never write below the working directory or a `readWrite` directory. Defaults to `[".git", ".pi"]` (see [Safety and protected names](#safety-and-protected-names)). |
| `socatPath` | The absolute path of socat, when it is not on PATH. |
| `hostCommands` | Host programs the agent may call through `hiraishi_host` (see [Host commands](host-commands.md)). |
| `maxReadOnly`<br>`maxReadWrite` | Path ceilings for requests that need no confirmation (next paragraph). |

`maxReadOnly` and `maxReadWrite` grant nothing by themselves. They widen the path ceiling that `--hiraishi-grants`, `hiraishi_subagent`, a host command's `{cwd}` and a [`read` request](#opening-a-directory-while-a-session-runs) are checked against before a dialog. The session working directory and the configured `readOnly` and `readWrite` grants are already inside that ceiling, so requests for them need no dialog. Add an entry here to accept, without asking, a request for a path outside them. `maxReadWrite` also counts as a read ceiling. On the host, Hiraishi runs [no program from a directory in `maxReadWrite`](host-commands.md#where-the-programs-may-be), because a subagent may write there.

If socat is not on PATH, set `"socatPath": "/absolute/path/to/socat"`.
Apply changes with a new session or `/reload`.

## Paths

- Use absolute paths or `~/...`. Globs are rejected.
- Grants must name existing directories.
- A `readOnly` grant may contain the working directory or a `readWrite` directory: those writable roots stay writable, while their siblings under the grant remain read-only.
- A `readOnly` grant inside the working directory or a `readWrite` directory changes nothing: what it names stays writable. To keep a name from being written there, add it to `protectedNames`, and repeat `.git` and `.pi`, because the setting replaces the default. It covers every entry of that name down to three levels below a writable root.
- A path you configure may be a symlink: the grant is for the directory it leads to when the configuration is read.
- A symlink inside a granted directory never widens the grant: what it leads to can be read only where a grant covers it. Around a writable root, a grant is opened entry by entry, and the symlinks among those entries do not appear in the sandbox at all, even when they lead to something it can read. Use the real path instead; for a target outside the grant, add the target, or the directory that holds it when it is a file, to `readOnly` first.
- Those entries are listed when the session starts. One that appears later can be read after `/reload`. Until then the agent can ask for it as [below](#opening-a-directory-while-a-session-runs), without a dialog and for a limited time; for a file, it asks for the directory that holds it.
- The paths are checked again for every command. A `readOnly` directory that was replaced by a symlink is not opened, and a working directory that was replaced by one, or a `readWrite` directory that is not inside another writable one, stops every command until it is put back. A change of the network mode starts the sandbox again: if a configured directory is missing, replaced or unreadable at that moment, the sandbox stops for good. Put the directory back and use `/reload` or a new session.
- Do not name a path inside a directory that some session can write: a symlink its sandbox leaves there is followed when the next session or worker reads the configuration, like a symlink you made.
- HOME and pi's state directory cannot be granted whole. Grant the specific subdirectories you need.

## Opening a directory while a session runs

The agent can ask for a directory it cannot read yet with `hiraishi_request` and the effect `read <directory>`: an absolute path or `~/...`, never a file. The grant opens the directory and everything below it for reading only, for a limited time (60 minutes by default, at most 120), and ends with the session. The auditor is not asked, because a directory cannot be judged by its name.

- Inside `readOnly`, `maxReadOnly` or `maxReadWrite`, the directory opens without a dialog. A host command worker does not receive the last two settings. Everywhere else you decide, in a dialog that shows the real path, the minutes and the reason. A request that reaches its deadline is [held](network.md#requests-you-did-not-answer-in-time).
- These are refused without asking: HOME and the directories above it, pi's state directory, this session's log, known credential paths, `denyRead`, `/proc`, `/sys` and `/dev`. When one of them lies inside a directory that opens, it stays hidden. The refusal tells the agent whether a directory exists.
- A grant applies from the next command, without a restart. Every command checks its expiry and its path again, so a grant whose directory was moved or replaced by a symlink is dropped, and the agent is told. A command that is already running when the grant ends keeps it. A swap in the short time between the last check and the mount is not caught. This session's sandbox cannot make one, because it cannot write to the path; a host program, or another session that can write there, could.
- The agent uses the absolute path. A grant adds no name to the sandbox's HOME, so `~/...` does not reach the directory from a shell command.
- When the directory contains the working directory or a `readWrite` directory, its entries are opened one by one: symlinks beside the writable directory are left out, and more than 1,000 entries are refused as too wide.
- A directory you refuse stays refused for the session, with everything below it and every directory around it, and held requests for those leave the list. A grant you gave earlier runs to its end, and what lies inside `readOnly`, `maxReadOnly` or `maxReadWrite` still opens. To take a refusal back, use `/reload` or `/new`.
- `/hiraishi off` suspends the grants, tells the agent so, and refuses new requests until `/hiraishi on`; their time keeps running. `networkMode: "off"` does not affect them. `/tree`, `/new`, `/fork`, `/resume` and `/reload` drop them.
- A [host command worker](host-commands.md#worker-dialogs) asks for its own grants, and its dialog appears on the parent's screen. A subagent cannot ask: its request returns to its caller. Neither receives the grants of the session that started it.

## Safety and protected names

- Tools get a fresh HOME and temporary directory, and no credentials from the host environment.
- Known credential paths are denied automatically. Hide any other secrets inside allowed directories with `denyRead`.
- Writes change host files directly. Keep a separate copy of work you cannot lose.
- `protectedNames` (default `[".git", ".pi"]`) names what the sandbox may never write below the working directory or a `readWrite` directory. The name directly below each of those roots is kept out of reach whether or not it exists, so the sandbox cannot create one; every entry with that name down to three levels below a root is denied whole, as a file or a directory. Matching ignores case. Names you add (`".hg"`, `".svn"`, `".bundle"`) are protected the same way.
  - `.git` holds what git on the host executes: hooks, configuration such as `core.fsmonitor`, a `commondir` that redirects to another git directory, and the git directories of submodules and worktrees. Files in the work tree stay writable and `git status`, `git diff` and `git log` work at the repository root (a subdirectory cannot look up the repository through the kept-out `.git`), but `git init`, `git commit`, `git add`, `git stash` and other commands that change the repository fail; run them through a registered [host command](host-commands.md) (`hostCommands` with `hiraishi_host`).
  - `.pi` holds what pi reads when it starts: project extensions, settings, MCP servers, the system prompt and themes. A sandbox that could write it would get code executed on the host at the next start, so editing a project's `.pi` also goes through a registered host command.
- A writable directory that holds a protected name as a symlink refuses to start: the sandbox could remove the link and put an entry of its own in its place. Use a real directory instead.
- Not covered: entries deeper than three levels below a writable root, entries that appear after the sandbox starts (whether the sandbox or the host created them, for example a clone during the session), and metadata that a different name points to (Git's `--separate-git-dir`, a `gitdir:` file, a `commondir`). Add that name to `protectedNames` to protect it. Treat a directory the sandbox wrote like an untrusted checkout and start a new session after such a change. Project trust reaches directories below the trusted one, so do not start pi in a subdirectory the sandbox wrote.
