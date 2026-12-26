# Command-line grants

[README](../README.md) · English | [日本語](command-line-grants.ja.md)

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
| `replace` | `{"readOnly": [...], "readWrite": [...]}`. Only when given, it replaces the configured grants. Giving both `readOnly` and `replace.readOnly` is an error. The result must still stay inside the session ceiling ([Configuration](configuration.md#settings)). |
| `cwd` | The expected working directory. A session whose working directory resolves elsewhere refuses to start. |
| `hostCommands` | Names of configured commands to keep; all others are dropped. Unknown names and commands with `starts` are refused. |
| `noHostCommands` | `true` drops every host command. Combined with `hostCommands`, only those names stay. |

- Every field either narrows the session or stays inside the configured ceilings. `socatPath`, `maxReadOnly` and `maxReadWrite` are rejected.
- `parent` is written by the Hiraishi host bridge that started the session, not by a person: it carries what the child keeps of its parent (protected names, write roots, expected directory) and `parent.route`, the [route back to the parent](host-commands.md#the-route-to-the-parent) over which the parent's off, later instructions and [worker dialogs](host-commands.md#worker-dialogs) travel. A `parent` written into a host command's `{grants}` by the caller is rebuilt by the bridge and never reaches the child; written directly on a command line, it is the person's own choice, like `instructions`.
- `{"networkMode":"off","maxNetworkMode":"http-get"}` starts with the network off and allows raising it up to `http-get`. A `networkMode` above `maxNetworkMode` is rejected. A value above the configured `maxNetworkMode` needs the user's approval, and the approved value becomes the ceiling.
- An empty `hostCommands: []` drops everything, like `noHostCommands: true`.
- A manual session started with a non-empty `--hiraishi-grants` and no `parent` keeps its previous behavior: a [host operation run](host-operations.md#running-an-operation) that would need a person is refused. A bridge-started worker instead asks in a dialog on the parent's screen; without a connected route and parent screen it is refused as unavailable. When the session was started by another Hiraishi session, it runs operations only in that session's working directory.

## Requests beyond the ceiling

- Interactive sessions ask the user: allow as requested, start with the baseline, or refuse.
- A worker's startup request above the ceiling is refused before the route connects, even when its own terminal has a UI; it is not relayed.
- "Start with the baseline" drops only what the request adds. Restrictions still apply: added `denyRead`, `noHostCommands`, `hostCommands` and `replace` narrowing, and a lowered ceiling.
- Without an interactive UI, a refused or malformed request, like any other startup failure, prints the reason to stderr and leaves the tools unavailable. Pi's print and JSON modes still answer the prompt, and their exit code does not show it, so a script must check stderr.

Grant paths are canonicalized when loaded and merged. Moving a symlink over an approved path makes the next sandbox start fail. The resolved permissions become the ceiling for `/hiraishi` (alias `/hiraishi-network`), subagents and host commands.

## Resuming a session

Nothing that reopens a session carries `--hiraishi-grants`: not the resume command pi tells some terminals, not the one it prints when it exits, and not `pi --session` or `pi --continue`. Without the flag, the session would lose what the flag set: the permissions it added, the restrictions it placed (so the session could do more than before), and the route to the parent. Text typed into it would also count as your own instruction.

Hiraishi therefore marks the log of a session opened with a non-empty `--hiraishi-grants`, even if that start then failed; only a value that is not JSON leaves no mark. When that session, or a copy made with `pi --fork`, starts without the flag, its tools stay unavailable, `/fork` and `/clone` are refused, and pi shows why.

- To continue it, start pi with the flag again and the grants you intend. `'{}'` gives the configuration's permissions, but the session still counts as started by a caller: what you type is not recorded as your instruction, and a host operation run that needs a person is refused.
- To work as yourself, use `/new`, or open another session with `/resume`, in a pi started without the flag. In a pi started with it, both belong to the caller too.
- A session that another Hiraishi session started does not get its route back from grants you write yourself. Start the work again from the parent.
- The mark stays. A session of your own that you open from a pi started with the flag is marked too.
- Sessions that ran before this check, or with `--no-session`, carry no mark. A branch written out with `/export` may lack it.
