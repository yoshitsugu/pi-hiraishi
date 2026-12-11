# Dictionary of host operations

[README](../README.md) · English | [日本語](host-operations.ja.md)

The agent can propose a host operation: a bash script that will run on the host, outside the sandbox, with your credentials. It asks `hiraishi_request` for `define <name>` with a `definition`, and an admitted definition goes into a dictionary that every project shares. Running an operation is not available yet; this release only builds the dictionary.

- The dictionary is `~/.pi/agent/hiraishi/operations.json` (directory mode 0700, file mode 0600). The sandbox can neither read nor write it.
- A name is lower-case letters, digits and hyphens, starting with a letter, at most 40 characters. A definition has a one-line `description` (at most 300 characters), a `script` (at most 16 KiB, no control characters other than tabs and line breaks), `args` (up to 16 upper-case names, each `text`, `name` or `int`, passed as environment variables), `env` (up to 16 host variable names to pass on) and `timeoutSeconds` (1 to 600, default 120).
- Who decides:
  - The [auditor](network.md#auditor) reviews the definition alone, never the agent's reason or the conversation. Allow adds it; deny refuses it; escalate asks you.
  - With `auditor: false`, every definition is your decision.
  - Without an interactive UI, a definition that needs you is refused. A [host command](host-commands.md) child asks its own user. A subagent cannot define at all.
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
- The descriptions in the dictionary are part of `hiraishi_request`'s description in every project, from the next session or `/reload`.
