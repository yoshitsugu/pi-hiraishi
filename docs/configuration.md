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

`maxReadOnly` and `maxReadWrite` grant nothing by themselves. They widen the path ceiling that `--hiraishi-grants`, `hiraishi_subagent` and a host command's `{cwd}` are checked against before a dialog. The session working directory and the configured `readOnly` and `readWrite` grants are already inside that ceiling, so requests for them need no dialog. Add an entry here to accept, without asking, a request for a path outside them. `maxReadWrite` also counts as a read ceiling.

If socat is not on PATH, set `"socatPath": "/absolute/path/to/socat"`.
Apply changes with a new session or `/reload`.

## Paths

- Use absolute paths or `~/...`. Globs are rejected.
- Grants must name existing directories.
- A `readOnly` grant may contain the working directory or a `readWrite` directory: those writable roots stay writable, while their siblings under the grant remain read-only.
- HOME and pi's state directory cannot be granted whole. Grant the specific subdirectories you need.

## Safety and protected names

- Tools get a fresh HOME and temporary directory, and no credentials from the host environment.
- Known credential paths are denied automatically. Hide any other secrets inside allowed directories with `denyRead`.
- Writes change host files directly. Keep a separate copy of work you cannot lose.
- `protectedNames` (default `[".git", ".pi"]`) names what the sandbox may never write below the working directory or a `readWrite` directory. The name directly below each of those roots is kept out of reach whether or not it exists, so the sandbox cannot create one; every entry with that name down to three levels below a root is denied whole, as a file or a directory. Matching ignores case. Names you add (`".hg"`, `".svn"`, `".bundle"`) are protected the same way.
  - `.git` holds what git on the host executes: hooks, configuration such as `core.fsmonitor`, a `commondir` that redirects to another git directory, and the git directories of submodules and worktrees. Files in the work tree stay writable and `git status`, `git diff` and `git log` work at the repository root (a subdirectory cannot look up the repository through the kept-out `.git`), but `git init`, `git commit`, `git add`, `git stash` and other commands that change the repository fail; run them through a registered [host command](host-commands.md) (`hostCommands` with `hiraishi_host`).
  - `.pi` holds what pi reads when it starts: project extensions, settings, MCP servers, the system prompt and themes. A sandbox that could write it would get code executed on the host at the next start, so editing a project's `.pi` also goes through a registered host command.
- A writable directory that holds a protected name as a symlink refuses to start: the sandbox could remove the link and put an entry of its own in its place. Use a real directory instead.
- Not covered: entries deeper than three levels below a writable root, entries that appear after the sandbox starts (whether the sandbox or the host created them, for example a clone during the session), and metadata that a different name points to (Git's `--separate-git-dir`, a `gitdir:` file, a `commondir`). Add that name to `protectedNames` to protect it. Treat a directory the sandbox wrote like an untrusted checkout and start a new session after such a change. Project trust reaches directories below the trusted one, so do not start pi in a subdirectory the sandbox wrote.
