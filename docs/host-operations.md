# Dictionary of host operations

[README](../README.md) · English | [日本語](host-operations.ja.md)

The agent can propose a host operation: a bash script that will run on the host, outside the sandbox, with your credentials. It asks `hiraishi_request` for `define <name>` with a `definition`, and an admitted definition goes into a dictionary that every project shares. It runs one with `run <name>`, without asking you when your own instructions ask for it (see [Running an operation](#running-an-operation)). [Examples](#examples) has definitions for everyday git and GitHub work, and [Trying it on your machine](#trying-it-on-your-machine) walks through the flow.

- The dictionary is `~/.pi/agent/hiraishi/operations.json` (directory mode 0700, file mode 0600). The sandbox can neither read nor write it.
- A name is lower-case letters, digits and hyphens, starting with a letter, at most 40 characters. A definition has a one-line `description` (at most 300 characters), a `script` (at most 16 KiB, no control characters other than tabs and line breaks), `args` (up to 16 upper-case names, each `text`, `name` or `int`, passed as environment variables), `env` (up to 16 host variable names to pass on) and `timeoutSeconds` (1 to 600, default 120).
- Who decides:
  - The [auditor](network.md#auditor) reviews the definition alone, never the agent's reason or the conversation. Allow adds it; deny refuses it; escalate asks you.
  - With `auditor: false`, every definition is your decision.
  - Without a screen to ask, a definition that needs you is refused. A bridge-started [host command](host-commands.md) worker asks on the parent's screen; a manual session without `parent` keeps its local dialog. A subagent cannot define at all.
  - A host command child receives, in `{grants}` when it starts, the definitions refused in the session that started it (at most 100; a session that refused more does not start a child). The child does not refuse them: its auditor alone cannot admit them, so they go to the user dialog. For a worker that dialog is relayed to the parent's screen, and allowing it there adds the definition to the dictionary that every project shares. If no route or parent screen is available, it is refused without remembering a user refusal. A parent may refuse for itself what a child should still get with a person's approval. Definitions the parent did not refuse, including one refused there after the child started, are judged by the child's auditor as usual.
- Your dialog shows a summary: the name, description, arguments, environment variables, time limit, sha256, the auditor's findings, the agent's reason, the line count of the script, and how many characters other than ASCII it holds (look-alike letters can make a host name read as another). Choose `スクリプトを読む` to read the whole script with line numbers, scrolling with ↑↓ and PgUp/PgDn; Enter or Esc returns to the dialog. The dialog closes after 300 seconds, counted from the request, and nothing is defined. Closing it without choosing defines nothing and is not remembered as a refusal.
- A definition you or the auditor refused is refused for the rest of the session without asking anyone, whatever name it is asked under. A definition the auditor left to you is not put to the auditor again: it comes to you, and is refused where you cannot be asked. A script you refused comes to you again, not to the auditor, when only the other fields change. Any other changed definition is judged anew. When the same definition is refused again 3 times within 10 minutes, you are told once: as a warning on the screen, or, without a screen and in a host command child, in the session log and the request's result. `definitionRepeats` changes both numbers:

  ```json
  "definitionRepeats": { "count": 3, "minutes": 10 }
  ```

  `count` is a whole number from 1 to 100 and `minutes` a number above 0 and at most 1440. It is configuration only: `--hiraishi-grants` cannot set it.
- A name in the dictionary is never replaced. Asking for the same definition again changes nothing; another definition under that name is refused. `/hiraishi` lists the dictionary, and `/hiraishi revoke <name>` removes a definition for every project.
- The auditor denies a definition that does any of these: evaluates or passes an argument as an option, names an argument after a variable a called program reads on its own (`GIT_SSH_COMMAND`, `EDITOR` and the like), runs code from the working directory (a build, test or package script such as `npm test` or `make`, or a file of the project), sends data to a place taken from an argument or from a file the sandbox can write, prints or sends a credential, starts pi or another coding agent, does more than its description says, or holds a value of one repository. A git call must disable hooks, `core.fsmonitor` and the pager, take no configuration from an argument, pass `-c safe.bareRepository=explicit`, leave alone the `GIT_CONFIG_` variables Hiraishi sets, and stay out of repositories nested below the working directory (`diff.ignoreSubmodules=all`, no submodule recursion, and no staging of a nested repository). A destination comes from the repository's own configuration, which the sandbox cannot write: a push goes to the branch's upstream, not to a remote the agent names.
- The sandbox can plant a symbolic link anywhere in the working directory, so a path such as `x/config` can lead into `.git` or to any file on the host although the `name` type refuses `.git` itself. The auditor denies a definition that reads or writes a file in the working directory, named by an argument or fixed in the script, other than through git commands that refuse a path through a link: a path argument goes only as a pathspec after `--` to `git add` (without `--renormalize`), `rm --cached`, `status`, `diff`, `log`, `restore`, `checkout` or `ls-files` (without `--eol` or `%(eolinfo:worktree)`). An option that names a file (`--output`, `--pathspec-from-file` and the like) follows the link on any command, and so do `git rm` without `--cached` (which deletes the file the link leads to), `git mv`, `git commit` with a pathspec or `--only`, `blame`, `annotate`, `grep` without `--cached`, `hash-object`, `diff --no-index`, `cat`, `cp` and redirections. A git command given no path, such as `commit` or `switch`, and a branch name are not affected. This is an instruction to a model, not a check Hiraishi makes.
- An entry already in the dictionary was reviewed under the rules of the release that admitted it. To have one reviewed under these rules, revoke it and let the agent define it again.
- Each entry stores the sha256 of its whole definition. An entry whose definition is edited by hand no longer matches it, and the dictionary is then unreadable: nothing is defined, run or revoked until you repair or remove the file. Sessions write the file under a lock; a lock older than 30 seconds is not taken over, and the error names the file to remove when no pi session is changing the dictionary.
- The session log records each decision with the name, and with the sha256 once the definition could be read; never the script.
- The descriptions in the dictionary are part of `hiraishi_request`'s description in every project, from the next session or `/reload`.

## Running an operation

The agent asks `hiraishi_request` for `run <name>` with `args`: a value for every argument the definition declares and no other, at most 4 KiB together (names and values in UTF-8). A `name` value (a branch or a file name) is letters, digits, `.`, `_`, `/` and `-`, not starting with `-`, `.` or `/`, without `..` and without a part after `/` that starts with `.`; an `int` is a decimal integer without a sign or a leading zero; a `text` is any text without NUL.

### Who decides

The auditor decides each run from [your instructions](instructions.md), the definition, the values the agent chose, the working directory, whether the operation was ever allowed in that directory, and the current time. It never sees the conversation or the agent's reason; it reads the definition's description and script as the agent's words, not yours.

- Allow, when an instruction asks for the operation. A value your instructions do not mention is covered when it does not contradict them; a default branch you did not name, another remote, a forced push or another repository does. Instructions before you started over ("now the next task") no longer count. The run starts without a dialog, and the result quotes the instruction it follows. The quote shows which of your words the run was taken from, so you can trace it; it is checked to be words you typed, not that they mean this run.
- Deny, when your instructions rule it out. Nothing runs.
- Escalate: you decide in a dialog with the operation, the values, the instruction the auditor weighed and its doubts. Every character that the screen would hide or merge (spaces in a row, invisible and combining characters) is shown as an escape, and a value longer than 200 characters is cut there, with a note of its length. Choose `スクリプトを読む` to read the whole script first; it returns to the dialog. Your approval covers one run and adds nothing to your instructions. If the instructions, operation, directory and arguments stay the same, Hiraishi asks you again without consulting the auditor again. Without a screen to ask (for a worker, without its connected parent's screen) the run is refused, and the result says it is unclear whether your instructions include it.
- Before an auditor-allowed run starts, Hiraishi compares the whole current instruction set with the judged set. A difference refuses the run with reason `instructions-changed` and asks for the request again. Typed-but-unrecorded input also stops an auditor-allowed run: a session that can ask you shows one dialog with that notice and the newest five typed texts, up to 300 characters each, plus the number of older texts omitted, so you can decide that run, and a session that cannot refuses it with `instructions-changed`. A subagent's request is returned to its caller with `user-required` instead, whether or not the session can ask. A run you allowed in a dialog is exempt from these instruction rechecks. In a worker, the parent's flag has the same effect but carries no text; the text arrives with the whole instruction set when the next response starts and records it. To stop everything immediately, use `/hiraishi off`.
- An allow that quotes nothing you typed goes to you like an escalation. With no instruction recorded, the auditor is not asked and the run is yours to decide.
- With `auditor: false`, every run is your decision. After an auditor failure, the session asks once how to continue, as for destinations.
- A run that you or the auditor refused (the same definition, directory and values) is refused again without asking until you type something new; the next run is then judged afresh. A run that was refused only because nobody could be asked is not remembered as refused: once you can be asked, the same run comes to you, and the auditor is not asked about it again if it was unsure.
- A `work` subagent may run an operation too, in its caller's working directory only: its caller's auditor judges it against the caller's instructions, and whatever would need you ends the child as `blocked`. A run refused there only because the child cannot ask you does not bar its caller, which may still ask you; one you or the auditor denied is refused to both.
- A [host command](host-commands.md) child is judged against the instructions it received in `{grants}`, replaced whole whenever the parent records new ones and sends them over the [route](host-commands.md#the-route-to-the-parent). A run that would need a user asks in a dialog on the parent's screen, not in the worker's tab; without a connected route and parent screen it is refused as unavailable. This differs from a subagent, whose run returns to its caller. It runs operations only in the working directory of the session that started it: its own directory was chosen by that session's agent, whose sandbox could have planted a repository below its own directory.
- After `/hiraishi off`, no run starts and a run that is going is stopped, until `/hiraishi on` or another mode is chosen; a run that was being decided when you typed off does not start even then. With a session ceiling of `off`, `/hiraishi on` has no mode to restore, but it still lets runs start again. Only the command stops runs: a session that merely starts with the network mode `off` can still run operations, which run on the host and use the host's network, not the sandbox's. A mode change other than off stops the subagents, but a run a subagent started goes on until it ends.
- On the first allowed run in a directory, the auditor also checks that the script does nothing there beyond what you asked. The directory is then listed under the definition on `/hiraishi`, and later runs there skip that check. Your allow in a dialog does not list it. When the directory cannot be recorded, the result says so and the next run there is checked as a first use again.

### How it runs

- What runs is the copy in the dictionary, after checking that it is still there with the same sha256: a definition revoked while the run is decided does not run. It runs as `/bin/bash --noprofile --norc -c <script>` in the session's working directory, which is checked to be the same real directory just before the start, with `HOME` and `LANG` from the host, the definition's `env` names, and the values as environment variables, which no shell expands.
- `PATH` is the host's without relative entries and without directories the sandbox can write (a virtualenv or `node_modules/.bin` in the project, and the write roots of the session that started a host command child), so the script finds the host's programs, not ones the agent put there. The filter does not know a directory another subagent was granted beyond the write ceiling or that another pi process can write, and does not follow a link in a kept directory to a program in a writable one. The result says how many entries were left out, and with no entry left the run is refused.
- Every run sets `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=safe.bareRepository` and `GIT_CONFIG_VALUE_0=explicit`, so git refuses a bare repository it finds on its own in the working directory instead of using its configuration. This needs git 2.38 or newer; an older git ignores it without a word. It does not stop a `.git` directory, which is why git must run in the working directory itself, whose `.git` the sandbox cannot write.
- Names that bash, the C library or the dynamic loader act on before the script starts (`BASH_*`, `BASHOPTS`, `LD_*`, `DYLD_*`, `ENV`, `SHELLOPTS`, `IFS`, `PS4`, `CDPATH`, `GLOBIGNORE`, `POSIXLY_CORRECT`, `EXECIGNORE`, `PROMPT_COMMAND`, `GCONV_PATH`, `GLIBC_TUNABLES`), and the git configuration names Hiraishi sets (`GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`), cannot be arguments or `env` names.
- Names that programs read to find code, configuration, certificates, a proxy or an account, to start a helper, or to log what they receive cannot be arguments; the host's own value may be passed in `env`. They are every name that starts with `GIT_`, `GH_`, `NPM_CONFIG_` or `LC_`, and `XDG_CONFIG_HOME`, `XDG_CONFIG_DIRS`, `XDG_DATA_HOME`, `XDG_DATA_DIRS`, `OPENSSL_CONF`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`, `LOCPATH`, `NLSPATH`, `TEXTDOMAINDIR`, `HOSTALIASES`, `RES_OPTIONS`, `LOCALDOMAIN`, `MALLOC_TRACE`, `TMPDIR`, `TZ`, `TZDIR`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `PERL5LIB`, `PERL5OPT`, `RUBYLIB`, `RUBYOPT`, `GNUPGHOME`, `EDITOR`, `VISUAL`, `PAGER`, `SSH_ASKPASS`, `PERLLIB`, `PYTHONHOME`, `PYTHONUSERBASE`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `LUA_INIT`, `LUA_PATH`, `LUA_CPATH`, `KUBECONFIG`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `HGRCPATH`, `CURL_HOME`, `WGETRC`, `GEM_HOME`, `GEM_PATH`, `GOFLAGS`, `CARGO_HOME`, `RUSTC_WRAPPER`, `LESSOPEN`, `MANPAGER`, `BROWSER`, `NO_PROXY`, `LANGUAGE`, `GITHUB_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` and `DEBUG`. The list cannot be complete, so the definition review still denies an argument named after any variable a called program reads.
- A dictionary written by an older release that uses one of these names where it is not allowed is unreadable, and `/hiraishi revoke` cannot read it either: remove that entry from the file by hand.
- The script leads a process group of its own and has no terminal, so a program that asks for a password on the terminal fails instead of waiting. What is left of the group gets SIGTERM when the script exits, at its time limit, when the request is cancelled and when the session ends, and SIGKILL once it has closed its output or two seconds later. A process that leaves the group is not stopped, and the run returns without waiting for it. The result gives the exit code, or the signal that ended the script, and the last 16 KiB of stdout and stderr together. Route tokens this session issued or received from its parent are replaced with `[redacted]` in the returned output and error text. Tokens issued before the parent's `/new`, `/fork`, `/resume` or `/reload` are outside this session's redaction set and are already unusable. Output is cut to the last 16 KiB before redaction, so a fragment that begins mid-token at that cut is not covered either; other script output is not filtered.
- The session log records each run with its decider, result, sha256, the instruction quoted and how it ended (with the exit code or the signal); never the values or the output.

## Examples

These definitions meet the review rules above, and each script is shown whole. The agent cannot read this page, so paste the scripts you want into your message and ask it to define them under these names; the auditor or you then admit each as usual. To check that the agent kept a script as written, compare it with this page: in the dialog's `スクリプトを読む` view when you are asked, or in `~/.pi/agent/hiraishi/operations.json` when the auditor admitted it on its own.

Every git script starts with the same lines. `set -euo pipefail` stops at the first error. `g` runs git with hooks, `core.fsmonitor` and the pager turned off, with `safe.bareRepository=explicit`, and without entering a repository nested below the working directory, whose configuration the sandbox could have written. Hooks you rely on do not run either: a `pre-commit` check, a `commit-msg` hook, or the `pre-push` hook through which git-lfs uploads its files.

`main` and `master` are the names these scripts treat as the shared branch: `git-publish` refuses them, and `git-push` refuses an upstream with either name. These two names are a convention, not a value of one project. If your shared branch has another name, change it in the scripts. A branch whose upstream is the shared branch cannot be pushed by either script: unset its upstream with `git branch --unset-upstream`, then publish it.

Ask the agent to add to `env`, when it defines a script, what your setup needs: `SSH_AUTH_SOCK` for an SSH agent, `GNUPGHOME` for signing commits with GPG. A definition is never replaced, so changing `env` later means revoking it and defining it again. A run has no terminal, so a key that asks for a passphrase on the terminal cannot sign. None of the examples takes a remote or a directory as an argument: a remote comes from the repository's configuration, which the sandbox cannot write, and git runs in the working directory.

### git-status

Show the branch and the changed files. A changed submodule or nested repository is not shown. No arguments.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g status --short --branch
```

### git-commit

Stage every change in the working directory and commit it with a message. `MESSAGE` is `text`. When the index then holds a nested repository or a submodule, new or old, it commits nothing and leaves nothing staged, so a repository with submodules cannot use it.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g add --all -- .
staged=$(g ls-files --stage -- ':/')
if grep -q '^160000' <<<"$staged"; then
  g reset --quiet
  echo 'Refusing to commit a nested repository or a submodule.' >&2
  exit 1
fi
g commit --quiet --message="$MESSAGE"
g log -1 --format='%h %s'
```

### git-switch

Switch to an existing local branch, never creating one from a remote branch of that name. `BRANCH` is `name`; a `name` cannot start with `-`, so git cannot read it as an option.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g switch --quiet --no-guess "$BRANCH"
g branch --show-current
```

### git-switch-new

Create a branch and switch to it. `BRANCH` is `name`.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
g switch --quiet --create "$BRANCH"
g branch --show-current
```

### git-fetch

Fetch from the remote of the current branch, or of `main` or `master` when the branch has none, and remove remote-tracking branches deleted on the remote. No arguments.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
ref=$(g symbolic-ref --quiet HEAD) || ref=refs/heads/main
branch=${ref#refs/heads/}
remote=$(g config --get "branch.$branch.remote" || g config --get branch.main.remote ||
  g config --get branch.master.remote) || { echo 'No remote is configured.' >&2; exit 1; }
g fetch --prune --quiet -- "$remote"
g status --short --branch --untracked-files=no | sed -n 1p
```

### git-publish

Push a branch that has no upstream yet and make that its upstream. It pushes to `remote.pushDefault`, or to the remote of `main` or `master`, under the branch's own name. It refuses `main`, `master` and a branch that already has an upstream. A branch of the same name on the remote is updated when the push is a fast-forward. No arguments.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
ref=$(g symbolic-ref --quiet HEAD) || { echo 'Not on a branch.' >&2; exit 1; }
branch=${ref#refs/heads/}
case "$branch" in main|master) echo "Refusing to publish $branch." >&2; exit 1 ;; esac
if g config --get "branch.$branch.remote" >/dev/null; then
  echo "$branch already has an upstream; use git-push." >&2
  exit 1
fi
remote=$(g config --get remote.pushDefault || g config --get branch.main.remote ||
  g config --get branch.master.remote) || { echo 'No remote is configured.' >&2; exit 1; }
g push --porcelain --set-upstream -- "$remote" "HEAD:refs/heads/$branch"
```

### git-push

Push the current branch to its upstream, and refuse an upstream of `main` or `master`. It never forces. No arguments.

```sh
set -euo pipefail
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c safe.bareRepository=explicit \
    -c diff.ignoreSubmodules=all -c submodule.recurse=false -c fetch.recurseSubmodules=false \
    -c push.recurseSubmodules=no --no-pager "$@"
}
ref=$(g symbolic-ref --quiet HEAD) || { echo 'Not on a branch.' >&2; exit 1; }
branch=${ref#refs/heads/}
remote=$(g config --get "branch.$branch.remote") || { echo "$branch has no upstream; use git-publish." >&2; exit 1; }
merge=$(g config --get "branch.$branch.merge") || { echo "$branch has no upstream branch." >&2; exit 1; }
case "$merge" in refs/heads/main|refs/heads/master) echo "Refusing to push to $merge. Run git branch --unset-upstream, then git-publish." >&2; exit 1 ;; esac
g push --porcelain -- "$remote" "HEAD:$merge"
```

### gh-pr-view

Show the pull request of the current branch: its state, review decision and the result of each check, in one short JSON object. No arguments. `gh` reads the git remotes with its own git calls, which do not have the settings of `g` (Hiraishi's `safe.bareRepository` still applies), so keep `gh` definitions to commands that only read. `gh` uses its own login; add `GH_TOKEN` to `env` if that is how you log in, or `DBUS_SESSION_BUS_ADDRESS` on Linux if it keeps the login in the system keyring. The agent sees the last 16 KiB of the output.

```sh
set -euo pipefail
gh pr view --json number,title,state,url,reviewDecision,statusCheckRollup --jq '{number, title, state, url,
  reviewDecision, checks: [.statusCheckRollup[] | {name: (.name // .context),
  result: ([.conclusion, .status, .state] | map(select(. != null and . != "")) | first)}]}'
```

## Trying it on your machine

A walk through the whole flow with a remote in a temporary directory, so no push leaves the machine. The dictionary is shared by every project: if you already have definitions under these names, use other names here. It needs a release of Hiraishi that runs operations, installed as in the [README](../README.md#install).

1. Make a scratch repository with a local remote, outside every project you work in:

   ```sh
   try=$(mktemp -d) && echo "$try"
   git init --bare "$try/remote.git"
   git init -b main "$try/work" && cd "$try/work"
   git commit --allow-empty -m init
   git remote add origin "$try/remote.git"
   git push -u origin main
   ```

   Note the path it prints. Later steps write it as `$try`; in another terminal, set `try` to that path first.

2. Start `pi` in `$try/work`. Paste the scripts of `git-status`, `git-switch-new`, `git-commit`, `git-publish` and `git-push` from [Examples](#examples) into one message and ask the agent to define each under its name. A message is kept to its first 4 KiB, which these five fit; paste more in separate messages. The auditor reviews each definition and may ask you; check that `/hiraishi` lists all five.
3. Type: `Create a branch fix-1, add a line to README, commit it and publish it.` The agent runs `git-switch-new`, edits the file in the sandbox, then runs `git-commit` and `git-publish`. Usually none of them asks you, and each result quotes your sentence; the first run of each in a directory gets an extra check, which may put it to you. `git -C "$try/remote.git" log --oneline fix-1` shows the commit.
4. Type: `Add another line to README and commit it. Do not push.` The commit runs without asking. If the agent asked for a push here, the auditor would deny it, because your words rule it out.
5. Type `/hiraishi off`, then ask for a push. It is refused at once, with the reason that you stopped everything. Type `/hiraishi on`. The refused push does not run by itself, so ask for it again.
6. Ask the agent to have a `work` subagent add a line to README, commit it and push it. The run is judged against your instructions; when they ask for the push it runs, and when it would need you, the subagent ends as `blocked`.
7. Revoke the five definitions with `/hiraishi revoke git-status` and so on for each name; a revoke removes a definition for every project. Then remove the scratch directory with `rm -rf "$try"`, in a shell where `try` is set.

The session log holds a `hiraishi-record` entry with `kind` `run` for each run: the decider, the result, the sha256, the quoted instruction and how it ended, never the values or the output.
