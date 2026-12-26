# Subagents (`hiraishi_subagent`)

[README](../README.md) · English | [日本語](subagents.ja.md)

Each call runs a child in its own sandbox.

- By default: the network mode the parent has now, working directory only. Configured extra grants are not inherited; configured `denyRead` rules are.
- `review` mode (default): `read` and `bash`, with the working directory mounted read-only. The child runs `git diff`, `git status` or any other inspection itself; a command that writes the workspace fails, and only its temporary directory and home (both discarded at the end) are writable. A command that exits non-zero comes back to the child unless a destination was refused; a refused destination, or a command that never exits, goes to the parent. A review child cannot be given `readWrite` grants. Only the files are read-only: `bash` has the network the child is given, so pass `permissions.networkMode: "off"` (a narrowing, no approval) when the review needs none.
- `work` mode: also `write` and `edit`, and the workspace is writable.
- A child also starts with the parent's `get` grants that are still in force (more than a second left), with the same expiry; extending them stays the parent's. A `send` grant is not passed on, nor a grant for a destination the parent's user refused, and nothing is passed on while the parent is `off`.
- In `work` mode a child may call `hiraishi_request` for a `get` (see [Network](network.md)) when a destination is refused. The parent's [auditor](network.md#auditor) decides it, the parent's quota counts it, and the grant ends with the call; the parent does not keep it. What the child's mode, lists and grants already admit needs no request, and what the rules refuse is refused as at the top level. A child cannot define a host operation; it may [run one](host-operations.md#running-an-operation) in the parent's working directory (not in a narrowed `workspace`), judged by the parent's auditor against the parent's instructions. Anything else that would need the parent or the user — a `send`, `extendMinutes`, `addHosts`, a destination the parent's user refused, an auditor escalation or failure, a full quota — is refused without a dialog, and the run ends there as `blocked` so the parent receives it. The parent's `/hiraishi` screen counts the child's destinations in the auditor's quota, but does not list the child's grants, which ended with it.
- A child cannot delegate recursively or change its own permissions (it can only ask for a `get` or a run as above).
- Choose a model with `model: { "provider": "...", "id": "..." }`. Omit it to use the parent's model. An unknown model or a provider failure stops the run without switching models. Pi handles authentication on the host; credentials never reach the sandbox.

## Adding permissions (`permissions`)

- `networkMode`, `readOnly`, `readWrite` and a `reason`. They apply to that call only.
- The network mode a child may use starts at the mode the parent has now; asking for more (raising `networkMode`) asks the user, whatever `approval` says. In a host command worker this approval appears on the parent's screen, not in the worker's tab. Without a screen to ask, the call is refused. A mode above the session ceiling (`maxNetworkMode`) is refused without asking, as it is for a host command child. Directories must stay inside the session's [path ceiling](configuration.md#settings) (configured grants plus `maxReadOnly` / `maxReadWrite`). A [`read` grant](configuration.md#opening-a-directory-while-a-session-runs) of the caller is not passed on, and a child that asks for one is refused: the caller asks for the directory itself or names it in `permissions.readOnly`.
- Requests beyond the path ceiling are refused unless `"approval": "user"` is set; then the user is asked to cancel, run with default permissions, or run as requested, again on the parent's screen for a worker. Without a screen to ask the call stops.
- These dialogs approve starting the subagent. Requests the started child makes through `hiraishi_request` still follow the caller-only rule above and do not open a dialog.
- The parent is instructed to request only what the user's approved task covers. That is guidance to the model; SRT enforces the permissions that are chosen.

## Narrowing permissions (`permissions`)

- `denyRead`: paths only this child cannot read. They are added to the session and configuration `denyRead`, which can never be removed.
- `workspace`: an existing directory inside the parent's working directory, used as the child's working directory and default read/write root. A path outside the parent, a missing path, or a symlink that resolves outside is refused.
- Both only narrow the child, so no approval is needed.
- Hiding a file the child needs makes its reads fail. The child reports this as a constraint instead of probing other paths.
- If `workspace` names only part of a repository, the child cannot read `.git`, so `git` in a `review` child does not work.

## Limits

- Controls are path based. Hard links, bind mounts and other aliases can reach the same data through an allowed path, so this is not a complete data boundary.
- A write outside `workspace` can be silently discarded instead of failing. Have the child write deliverables inside `workspace`, and check from the parent when they matter.

## Example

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
