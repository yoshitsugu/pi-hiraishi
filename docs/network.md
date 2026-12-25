# Network

[README](../README.md) · English | [日本語](network.ja.md)

## Modes and `/hiraishi`

The default mode is `allowlist`: only the hosts in `network.allow` are reachable, over HTTPS (port 443) and only with GET and HEAD. The human command is `/hiraishi`:

- `/hiraishi` shows this session only: the mode, how many destinations the auditor has admitted and the limit (`監査役の許可 3/20`), and every grant in force with its effect, destination, remaining time and how often it was extended. A session that started children lists them as `作業者: <name>(未接続 / 接続中 / 切断)`; a child session shows `親との経路: 接続中 / 切断 / なし`.
- `/hiraishi off` stops everything: the allow list and the grants in force are refused, and the tools and subagent sandboxes that are running are stopped — even when the mode is already `off`. A [host operation](host-operations.md#running-an-operation) that is running is stopped too, and none starts until `/hiraishi on` or another mode is chosen. The off also reaches every worker this session started that still holds the [route](host-commands.md#the-route-to-the-parent): their network, running host operations and subagents stop like a local off, and while the parent is off their `/hiraishi on` and mode names are refused (their own off still passes), and their subagents asking for more network than the child's current mode are refused without a dialog. A host command that is already running is not stopped, and a worker whose route is cut keeps the state it had when the connection closed. Every off has a count: repeating off while already off is delivered again and stops work started since the previous off; an instructions-only state with the same count stops nothing. The screen then says that nothing passes and which mode `/hiraishi on` returns to.
- `/hiraishi on` restores the mode that was in force just before the off; with nothing remembered (the session started with `off`) it returns to `allowlist`, and with a session ceiling (`maxNetworkMode`) of `off` there is nothing to restore and it says so. It restores the mode only: a subagent stopped by `off` stays stopped, so start it again. If an off was issued while this on was still waiting its turn, the on ends without restoring anything and without lifting the stop of host operations, and is recorded as failed. In a child whose parent is off, the prohibition survives the child's own `/new` and `/reload`: the process remembers the last whole state heard on the route token, and a child that cannot reconnect starts off if that state was off and uses its instructions instead of the argv ones. If the parent has already returned on before the child's `/new` or `/reload`, the child starts in its startup mode, just as after a local off. While the route is cut, the refusal tells you to restart pi rather than to wait for the parent.
- `/hiraishi <mode>` still switches directly, and `/hiraishi-network` is the older name of the same command: the same screen, the same arguments, the same `off` and `on`.

| Mode | Allowed traffic |
| --- | --- |
| `off` | No external access from the sandbox. The allow list is stopped too. A [host operation](host-operations.md) runs on the host and still reaches the network, unless you stopped it with `/hiraishi off`. |
| `allowlist` (default) | GET and HEAD over HTTPS (port 443) to the hosts in `network.allow`. |
| `http-get` | HTTP/HTTPS GET and HEAD to public DNS hostnames, on any port. |
| `http-all` | All HTTP methods to public DNS hostnames, on any port. |

- Changing the mode stops running tools and connections. Interrupted calls must be retried, and completed effects cannot be undone.
- An off that arrives after a switch has entered `changeMode` is queued and takes effect immediately after that switch finishes.
- Switching sessions or running `/reload` restores the configured mode, except that an off typed after `stop()` during a same-instance `/tree` is kept: the next start applies and records that user off and starts off.

## Allow and deny lists

`network.allow` and `network.deny` are host names and are empty by default:

```json
"network": { "allow": ["registry.npmjs.org"], "deny": [] }
```

- A host in `network.deny` is refused in every mode, before any list admits it.
- The lists take public DNS host names only: no scheme, port, IP address, `localhost` or single-label name, and no wildcard.
- The lists admit HTTPS on port 443 only. A plain HTTP request, or any other port, needs `http-get` or `http-all`.
- In `allowlist`, a host that relays to another host (a proxy that fetches by path or URL, a CDN that serves any repository) is admitted only when you write it into `network.allow`.

## Asking for a destination (`get` and `send`)

- A host that is not in the allow list is refused. To ask for one, use `hiraishi_request` with the effect `get <host>`: GET and HEAD to that host over HTTPS for a limited time (60 minutes by default, at most 120), ending with the session.
- To send a body or use a method that changes the remote, ask for `send <host>`: every HTTP method to that host over HTTPS for the same kind of limited time. A grant covers port 443 only — a `get` grant admits GET and HEAD, a `send` grant admits every method; nothing a grant covers opens another port, a CONNECT tunnel, an Upgrade, or a GET or HEAD with a body.
- The auditor decides that request with one model call. It sees only the destination, the name of the working directory and the destinations this session already admits — never the conversation, the task, a child's output or the agent's reason. It answers allow, deny or escalate; an escalate asks you in a dialog, refusal first.
- `auditor: false` makes every such request your decision in a dialog. If the auditor fails twice, the session asks once how to continue: keep the auditor, decide these requests yourself, or refuse them.
- A `send` is never put to the auditor: only you decide it, in a dialog that names the effect and says that every method is admitted and that the remote can be changed. The dialog offers three answers: allow, refuse sending only, or refuse the destination; closing it without choosing is the refusal to send only. Refusing sending closes every method except GET and HEAD, so reads to that host keep working through the allow list; refusing the destination closes it whole, like a refusal in a get dialog. Either refusal is remembered for the rest of the session. When the mode is already `http-all`, every method is admitted without a grant, so no dialog appears. A send grant is your decision and is not capped by the session's `maxNetworkMode`, so a session whose ceiling is lower is told that in the dialog before you answer.
- The dialog that decides an effect waits at most 300 seconds, counted from the request itself. The dialog closes at the deadline and the request is refused: the agent goes on without the effect and reports it as unresolved. Nothing is left pending, no grant is made, and the destination is not remembered as refused. The same deadline covers a `get` you decide yourself; the auditor's own timeout is separate and runs inside it.
- A get grant and a send grant for the same host are separate rows with their own expiry, so granting one never shortens the other.
- A grant lives in memory only. After it expires, new connections and new requests are refused, while a transfer already under way is not cut. `off`, `network.deny` and the shapes no grant opens stay refused.
- A bash result adds one line while a grant has less than 15 minutes left, so a long command can be planned before the grant runs out.

## Auditor

```json
"auditor": false
"auditor": { "model": "ollama-cloud/glm-5.3-flash", "thinking": "low" }
```

The auditor is one model call with no tools. `model` is `provider/model`; `thinking` is one of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Omit either to use the session's. `false` turns the auditor off and leaves every `get` to you. It is configuration only: `--hiraishi-grants` cannot set it, so a caller cannot choose who approves its own request.

- The auditor may admit 20 destinations in one session (a provisional number, not a setting). It counts destinations, not grants: asking again for the same host after its grant expired, or extending it, does not use another one. Once all 20 are used, a `get` is refused without asking the auditor or you, and the result says how to ask for more: send the same `get` with the marker `枠の追加 <件数>` (`addHosts`, 1 to 20) and a reason that says what the destinations are for, which hosts are needed and how many. If that add is put to you, the dialog names the destination and says that allowing the increase admits that destination too, so one answer never admits a host you were not shown. The auditor does not take that reason on trust: it is checked against this session's refusals and the destinations it already admitted, and an unsure answer asks you in a dialog. An add stays for the session even if the request it came with is refused, and one add never exceeds 20 destinations.
- A grant the auditor made for a `get` can be extended with the marker `延長 <分>` (`extendMinutes`) instead of opening a new one. While the grant is in force the extension is added to its own expiry, so a short extension never shortens a grant; once it has run out, the extension starts from now. Either way it cannot outlast the session. The reason is shown to the auditor, which checks it against this session's record of that destination: how many connections it opened and when it was last used. A grant you decided yourself, and a `send` grant, are not extended; ask again after they expire. Neither marker opens a destination the rules refuse.
- For a marked request the auditor sees one fixed JSON object: the destination, the working directory's name, the destinations this session already had admitted, the claim (the reason), and the record it is checked against, which is the use of that destination (connections and last use) or the session's refusals (destination, classification and time). It is never given a command, a request body, a header or a credential.

## Refusals

- A destination you refused in the dialog stays refused for the session, without asking the auditor or you again. It is refused in the runner too, in every mode, like `network.deny`. A refusal to send is narrower: it is handed to the runner as well and refused in every mode, but only for the methods other than GET and HEAD.
- A refused tool result names each destination it was refused, the reason (not in the allow list, an expired grant, `network.deny`, `off`, a form no mode opens) and the route that still reaches it: `network.allow`, `hiraishi_request`, or a mode change where one helps. A refusal that belonged to no single running command is listed in every command that was running at the time as attribution unknown. The text is guidance to the model; the sandbox enforces the permissions.

## Child sessions

These rules cover children started through [host commands](host-commands.md); the second also covers [subagents](subagents.md). How a subagent treats a destination you refused is in [Subagents](subagents.md).

- A host command child receives every destination you refused when it starts, in `{grants}`; nothing is dropped. A send to one of them is bounced once as well, so a send is not a way around your refusal. A session that has refused more than 400 destinations does not start a child (400 host names of the longest legal length are what one argument can carry), and says so instead of sending a shorter list. Its first request for one is bounced, and a re-ask with a reason goes to that child's own user, not to the auditor. The child's runner refuses such a destination in every mode until that child's user grants it, and the grant opens it in that child only. A destination you refuse after the child has started is not sent to it.
- A destination you refused to send to (送信だけ拒否) reaches both kinds of child too, a host command child in `{grants}` and a subagent from this session. The child's runner refuses every method but GET and HEAD to it, and no grant there reopens sending. For a host command child the two lists together count toward the 400. A refusal made after the child started does not reach it.
- In a session a caller started (a host command child), the auditor still decides a get and nothing about it is asked of you, with one exception: a destination you refused before that child started, asked again with a reason, is put to the child's own user. A `send` is put to the child's own user as at the top level. Without an interactive UI it is refused.

## Always blocked, and caveats

- A GET or HEAD that carries a body is refused in every mode.
- Connections to the model provider work in every mode, including `off`. So do the [host operations](host-operations.md#running-an-operation) a session runs, which run on the host, until you type `/hiraishi off`.
- Blocked: literal IPs, localhost, private addresses, host Unix sockets, SSH, arbitrary TCP/UDP, SOCKS and WebSocket upgrades.
- HTTPS is inspected through SRT's TLS proxy. Clients that pin certificates or use mTLS may fail.
- **GET alone can still disclose data or trigger remote changes.** `http-all` also allows uploads and remote updates. Readable content may be sent to the model provider.
