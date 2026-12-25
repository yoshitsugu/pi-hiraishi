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
- `parent` is written by the Hiraishi host bridge that started the session, not by a person: it carries what the child keeps of its parent (protected names, write roots, expected directory) and `parent.route`, the [route back to the parent](host-commands.md#the-route-to-the-parent) over which the parent's off and later instructions arrive. A `parent` written into a host command's `{grants}` by the caller is rebuilt by the bridge and never reaches the child; written directly on a command line, it is the person's own choice, like `instructions`.
- `{"networkMode":"off","maxNetworkMode":"http-get"}` starts with the network off and allows raising it up to `http-get`. A `networkMode` above `maxNetworkMode` is rejected. A value above the configured `maxNetworkMode` needs the user's approval, and the approved value becomes the ceiling.
- An empty `hostCommands: []` drops everything, like `noHostCommands: true`.
- A session started with a non-empty `--hiraishi-grants` never asks its user about a [host operation run](host-operations.md#running-an-operation): a run that would need a person is refused. When the session was started by another Hiraishi session, it runs operations only in that session's working directory.

## Requests beyond the ceiling

- Interactive sessions ask the user: allow as requested, start with the baseline, or refuse.
- "Start with the baseline" drops only what the request adds. Restrictions still apply: added `denyRead`, `noHostCommands`, `hostCommands` and `replace` narrowing, and a lowered ceiling.
- Without an interactive UI, a refused or malformed request ends the process and prints the reason to stderr. Other startup failures print the reason to stderr too, and leave the session running with tools unavailable.

Grant paths are canonicalized when loaded and merged. Moving a symlink over an approved path makes the next sandbox start fail. The resolved permissions become the ceiling for `/hiraishi` (alias `/hiraishi-network`), subagents and host commands.
