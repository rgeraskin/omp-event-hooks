# omp-event-hooks

Hooks for [oh-my-pi](https://omp.sh) (omp) with Claude Code's events and semantics, configured in omp's own `config.yml`.

A hook is a shell command, or for context a file, that runs on an event of the session: when it starts, when you submit a prompt, before and after a tool call, when the agent stops, around compaction and when the session ends. A command gets the event as JSON on its stdin, the way Claude Code passes it, and answers with its exit code and output: exit code 2 blocks what can be blocked, and what it prints can become context for the model.

Context never goes into the system prompt, and the extension adds no text of its own to the model's input. Session context is one user message inserted into every request and never saved to the session, byte-identical for the whole session so the prompt cache holds.

Tested on omp 19.8.4 and 19.8.6.

## Install

From npm:

```
omp install omp-event-hooks
```

Or from GitHub, pinned to a release tag:

```
omp install github:rgeraskin/omp-event-hooks#v0.1.0
```

Either installs it once for every project of the user. To run a clone instead, link it with `omp install /path/to/omp-event-hooks`. When omp loads two copies, such as an installed one and a clone given with `-e`, only the first runs and omp shows a warning that names both.

## Configure

Hooks live under `eventHooks` in omp's settings files, keyed by an id of your choice:

| File | Holds |
|---|---|
| `~/.omp/agent/config.yml` | your hooks for every project |
| `<project>/.omp/config.yml` | hooks of one project, and changes to yours by id |

```yaml
eventHooks:
  explanatory:
    event: context
    file: ~/.omp/agent/context/explanatory.md
  repo-status:
    event: context
    command: git status --short
    timeout: 5s
  no-force-push:
    event: pre_tool_use
    matcher: bash
    command: ~/.omp/agent/hooks/no-force-push.sh
  lint-after-edit:
    event: post_tool_use
    matcher: edit|write
    command: mise run lint --quiet
  update-refs:
    event: session_start
    command: mise run update-refs
    background: true
    enabled: false
```

omp merges the two files by id and by field. A project adds hooks of its own under new ids. Under the id of one of yours it can change single fields, such as `enabled: false`, a `timeout` or a `command`, without repeating the rest, but such a change takes effect only after you trust it: see [Project entries and trust](#project-entries-and-trust).

| Field | Meaning |
|---|---|
| `event` | When it runs, see [Events](#events). Required. |
| `command` | A shell command, run with `sh -c` in the project directory. |
| `file` | A file whose text becomes context. Only for `context`, `session_start`, `subagent_start` and `user_prompt_submit`. `~/` is the home directory, a relative path starts at the project directory. It must be a regular file of at most 256 KiB, read within 5 seconds: a directory, a FIFO, a device or a larger file is refused with a warning, and its text may hold at most 65,536 characters. |
| `matcher` | Which occurrences run it, for events that have one: a name, a list such as `edit\|write` or `edit, write`, or a regular expression such as `^mcp__`. Empty or `*` matches everything. |
| `timeout` | `500ms`, `5s`, `2m` or a number of seconds. Defaults: 10s for `context`, 1.5s for `session_end`, 25s for the rest. omp stops waiting for an extension's handler after 30 seconds (for `pre_tool_use`, the setting `extensionHandlers.toolCallTimeoutMs`, 30 seconds by default), so the extension stops a hook that long before that, at 25 seconds with the defaults, and warns about a longer `timeout`. See [A guard that cannot run](#a-guard-that-cannot-run). |
| `background` | `true` starts the command without waiting. It never blocks and adds no context, only a failure is reported. Not for `context`. |
| `enabled` | `false` switches the hook off. |

Exactly one of `command` and `file` is set. An entry with an unknown event or field, both or neither of `command` and `file`, a bad matcher or a bad timeout is skipped, and omp shows one warning that names it and says why.

## Events

| Event | Runs | Matcher | Exit code 2 and JSON |
|---|---|---|---|
| `context` | when a session starts, is new, resumed, forked or cleared | none | Output is session context. |
| `session_start` | at the same moments | `startup`, `resume`, `clear`, `fork` | Output is session context. Exit code 2 shows stderr to you. |
| `user_prompt_submit` | when a prompt of yours is sent, on the text omp sends: after a slash command or a template is expanded and after other extensions changed what you typed. When omp prepares the same prompt again (another extension changed the tools meanwhile, up to three times), the hooks run again. Text you send while the agent works, which omp queues, and a `/btw` side question are judged when you send them | none | Blocks the prompt. A blocked text sent while the agent works is not queued, and a blocked `/btw` question is not asked. Output is context after the prompt. |
| `pre_tool_use` | before a tool call | tool name | Blocks the call, stderr is the reason the model sees. JSON `permissionDecision: deny`, `updatedInput`, `additionalContext`. |
| `permission_request` | when omp asks you to approve a call | tool name | JSON `decision.behavior` `deny` answers the prompt. `allow` answers it only for a `bash` call whose command, as omp shows it, is the one the hook saw: for other tools, or when another extension changed the command after this one, omp asks you. Runs only where omp can ask, not with `--no-ui` or `-p`. On a deny the model sees omp's own text, not the hook's `message`. |
| `post_tool_use` | after a tool call succeeds | tool name | stderr, a `decision: block` reason and `additionalContext` go to the model. |
| `post_tool_use_failure` | after a tool call fails | tool name | The same. |
| `subagent_start` | when a `task` subagent starts | agent name | Output is the subagent's session context. |
| `subagent_stop` | when a subagent ends | agent name | Observes only, omp does not let it keep the subagent going. |
| `stop` | when the agent is about to stop | none | Keeps it going, with stderr or the `decision: block` reason as the next instruction, at most 3 times in a row. Then the agent stops and omp shows a warning. The input has `stop_hook_active`. |
| `stop_failure` | when a turn ends in a provider error | error type | Observes only. |
| `interrupt` | when you interrupt a turn | `user` | Observes only. |
| `pre_compact` | before compaction | `manual`, `auto` | Blocks the compaction, except `shake`, `spotlight` and `smolscan`, manual or the first methods of an automatic chain, which omp runs without asking extensions (see [Limits](#limits-not-a-security-boundary)). Plain output goes to the summarizer as extra context. Runs once per automatic compaction, also when omp tries several methods for it. |
| `post_compact` | after compaction | `manual`, `auto` | Observes only. |
| `session_end` | before `/new` or a resume, and when omp exits | `clear`, `resume`, `other` | Observes only. |

`context` is this extension's own event, for context that is not tied to anything else. The others follow Claude Code's event of the same name. Claude Code has 35 hook events, and the other 21 have no counterpart in omp 19.8.4: [docs/design.md](docs/design.md#claude-code-events) lists each with the reason. An entry that names one of them is skipped with a warning.

### What a command gets and gives

stdin is one JSON object with Claude Code's field names: `session_id`, `transcript_path` (omp's session file), `cwd`, `hook_event_name` (Claude Code's name, such as `PreToolUse`), `agent_id` and `agent_type` inside a subagent, and the fields of the event, such as `tool_name`, `tool_input` and `tool_use_id`, `prompt`, `source`, `reason`, `trigger`, `stop_hook_active`, `last_assistant_message`, `error`. Tool names and tool inputs are omp's: `bash`, `read`, `edit`, `write`, `grep` and so on, not `Bash` and `Edit`. The environment has `OMP_PROJECT_DIR` and `CLAUDE_PROJECT_DIR`, both the project directory. It has none of the variables that pin Git to the repository omp was started from, such as `GIT_DIR` and `GIT_WORK_TREE`, which omp keeps from its own shell as well, so a hook that runs Git works on the project.

Exit code 0 with stdout that is exactly one JSON object is read as Claude Code's JSON output: `decision` and `reason`, `systemMessage` (shown to you), and under `hookSpecificOutput` the fields of the table above. Any other stdout is plain text, context for the events that take it. Exit code 2 does what the table says. Any other exit code is a failure: the action goes on and omp shows a warning once. The same holds for a timeout, and for 127, the shell's "command not found".

### A guard that cannot run

A hook of yours on `pre_tool_use`, `user_prompt_submit`, `permission_request` or `pre_compact` is a guard, and so is a project entry there that you trusted. When the extension cannot run such a hook, the action is stopped, as if the guard had said no: the tool call is blocked, the prompt is dropped, the compaction is cancelled, and an approval prompt is left to you instead of being answered. That happens when the shell cannot start (a directory that is gone, an environment of more than 512 KiB, counted in bytes), when it was killed because the session ended or the turn was aborted, when the project's `extensionHandlers.toolCallTimeoutMs` leaves a `pre_tool_use` guard less time than its own `timeout`, when a `.env` the extension cannot read may have set the variable that chose omp's agent directory or its config overlays, when omp does not hand over your settings, when your entry is invalid (also because of a trusted change of the project's, which the message then traces to the project's file), and when the extension itself fails, including a failure that leaves only your own config readable while you trusted a project guard on that event. When it cannot tell whether you have such a hook at all, it takes it that you do, unless your own config files do not mention `eventHooks`.

A command runs as written with `sh -c`. A shell syntax error makes `sh` exit with 2, so a broken guard blocks every action, with the shell's complaint as the reason, as if it had said no on purpose. Try a hook command by hand before you rely on it, for example `echo '{}' | sh -c '<command>'; echo $?`.

omp gives an extension's handler a limited time and goes on without it (the prompt is sent, the compaction runs), except for `tool_call`, which it blocks. So the extension stops its own hooks 5 seconds early (a sixth of the budget when that is smaller): at 25 seconds for every event but `pre_tool_use`, whose budget is `extensionHandlers.toolCallTimeoutMs`, and 1.7 seconds for the hooks that run at exit. A hook that is cut counts as one that timed out, which does not stop the action, and a warning names the hook and its `timeout` that is longer than omp allows. An answer that arrives after omp stopped waiting is not reported, stored or acted on as a block: `/event-hooks status` shows it as a failure. On `tool_call` a block always stands, since omp itself refuses a handler that ran over. A hook is not started once that time is used up, and one still running when its session ends, when its turn ends in an abort, or when omp cancels the event (a stop hook, an approval, a compaction) is killed, with its process group, and does not write after omp exited. A prompt aborted before its turn starts gives the extension no signal, so a `user_prompt_submit` hook runs to its own end then. Its answer is not acted on or stored once omp dropped that prompt, which the extension sees when omp is idle, when you sent another prompt while omp was idle, when a turn started or ended, or when a later prompt reached the extension (see [Limits](#limits-not-a-security-boundary)). An aborted subagent stops only its own hooks. A background hook is left alone.

The reason says what failed. `/event-hooks status` shows it in a "Stopped" line, and the commands work while actions are stopped, also while the agent works. omp routes `/event-hooks` to the extension only with a space or nothing after the name: `/event-hooks:status` is a prompt like any other, and so is the command when another extension that loaded later took the name over. Fix or remove what it names, such as your entry, the project's file or the `.env` variable, and the next action goes through. [docs/design.md](docs/design.md#when-a-guard-cannot-run) lists every case.

`continue`, `stopReason`, `suppressOutput`, `updatedToolOutput`, `updatedPermissions` and the `SessionStart` extras (`initialUserMessage`, `watchPaths`, `sessionTitle`, `reloadSkills`) are not carried over. `permissionDecision: allow` or `ask` changes nothing: approval stays with omp.

### Where the context goes

| From | Delivered as | Prompt cache |
|---|---|---|
| `context`, `session_start`, `subagent_start` | one user message inserted after the system prompt and any leading compaction summary, in every request, never saved | holds: the message is byte-identical until the next session start |
| `user_prompt_submit` | a message after your prompt, saved with the session | holds: earlier messages do not change, the new one costs its tokens once per prompt |
| `pre_tool_use`, `post_tool_use`, `post_tool_use_failure` | a message after the tool result, saved with the session | holds, the same way |
| `stop` | the next instruction of the continued turn, saved | holds, the same way |

A prompt and its `user_prompt_submit` context are two messages, so a compaction can keep the context and summarize the prompt away, or the other way round.

Session context is read when a session starts, is new, resumed, forked or cleared, and stays the same until then, compaction included. A command such as `git status` therefore shows the state at the start of the session. `/event-hooks reload` reads the `context` hooks again at once, at the cost of one cache rebuild. Edits to hooks of the other events apply at their next occurrence.

### Subagents

Inside a `task` subagent only `subagent_start`, `subagent_stop` and the tool hooks run: the session context, prompt and stop hooks belong to the session you work in. A tool hook runs for the subagent's tool calls too, with `agent_id` and `agent_type` on its stdin.

## Project entries and trust

A repository you clone brings files you did not write, and omp reads three of them as settings: `.omp/config.yml`, `.omp/settings.json` and `.env`. The `.env` of the directory omp starts in goes into omp's environment, so it can set `PI_CONFIG_FILES` and have a file of the repository merged into your settings as a config layer (see below). So what a project's `eventHooks` can do on its own is limited:

- A hook under a new id runs only after you trust it when it is a `command`, or a `file` outside the project directory (symlinks resolved), such as `~/.omp/agent/models.yml` or `../other/notes.md`, or inside a `.git` directory, whose `config` can hold a token in a remote URL. Any other file inside the project needs no trust, so an untrusted project can send any such file to the model: it is the project's own content.
- A change to one of your hooks, under its id, applies only after you trust it, whatever field it changes, `enabled: false` and `matcher` included. Until then your hook runs exactly as your own config has it, so a project cannot switch off or narrow a guard of yours.
- A project `eventHooks` that is not a mapping, such as `null`, `[]` or `"none"`, makes omp drop the whole setting. The extension then reads your hooks from your own config, ignores the project's block and says so once. An overlay the project's `.env` named (see below) is still read, as the project's, since omp merges it after that block. The same holds for a block of more than 1000 entries, and for a project config omp cannot hand over at all, such as a `settings.json` nested tens of thousands of levels deep.
- An entry is a flat mapping of plain values. A project entry with anything nested in it, more keys than an entry has, or a text longer than 64 KiB is skipped with a warning, and your own entry under that id runs as you wrote it.
- A project hook whose `matcher` is a regular expression waits for trust like a command, also when it reads a file inside the project. Its pattern is not run before you trust it, so a pattern that takes for ever cannot stall omp.
- A project file is opened once, and what decides is the file that was actually opened: a symlink switched between a check and the read cannot slip another file in.

```
/event-hooks status     the hooks, their layer, trust, matcher and last state
/event-hooks trust      trust the project's entries that wait for it, as they are now, or only the ids given
/event-hooks untrust    take trust back, for the project or the ids given
/event-hooks reload     read the context hooks again now
```

Whatever waits for trust gets one warning that names the ids and the file to check, and another one when the project's entry changes. Trust is kept per project directory, per id and per text of the project's entry in `event-hooks/trust.json` in omp's agent directory, which a project's config cannot write. Any edit of the entry needs trust again, and so does a `file` outside the project that now resolves to another path, as when a `git pull` points a symlink elsewhere.

Trust covers the entry, not what a command does: `command: ./scripts/check.sh` stays trusted when a later `git pull` changes `check.sh`. Trust a project command only as far as you trust the scripts it runs.

A file given with `omp --config`, or in `PI_CONFIG_FILES` exported in your own shell, is a layer of its own that omp merges over the project's, and it counts as yours: its entries need no trust. The extension reads it from omp's view of your own layers without the project's (`grantAuthority`), so its hooks run also when the project's `eventHooks` is dropped as `null`, too big or unreadable. On an omp without that view such a dropped block stops the actions your overlays may guard.

The `.env` that counts is the one of the directory omp started in: omp loads it once and keeps it after `--cwd`, after resuming a session of another project and after `/move`. The extension asks omp for that directory, reads its `.env` once when it loads, as omp did, and also reads the `.env` of the session's directory. Editing or removing a variable in the launch directory's `.env` therefore takes effect only after omp restarts, for omp and for the extension alike. When the extension cannot read a `.env` omp loaded (bigger than 16 MiB, or not readable), hook commands get only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `PWD`, `TMPDIR`, `TERM` and `LANG` of omp's environment, since any other variable may come from that file, and a warning says so. A variable below that moves omp's agent directory or names config overlays may then be yours or the file's: the extension counts what it brings in as the project's, as below, and stops the actions your own hooks there may guard, until the file is readable or gone.

When the project's `.env` sets `PI_CONFIG_FILES` (or `OMP_CONFIG_FILES`), the files it names count as the project's. The extension says so once, and then everything in your settings that differs from your own `config.yml` waits for trust: an `eventHooks` entry the file adds, and a change it makes to one of yours. Your own entries run as you wrote them. A `--config` of yours used together with such a `.env` falls under the same rule, since the extension cannot tell the two files apart.

When the project's `.env` (the one of the directory omp started in, or of the session's) sets a variable that moves omp's config root or agent directory, `PI_CONFIG_DIR`, `OMP_CONFIG_DIR`, `PI_CODING_AGENT_DIR` or `OMP_CODING_AGENT_DIR`, omp runs from that directory instead of your own, with its config, its extensions and its trust list. This extension runs only when it was loaded with `-e`. Then, whatever the paths resolve to (a symlinked `agent` directory included), every hook there counts as the project's and nothing can be trusted, `/event-hooks trust` refuses, a warning names the variable and the `.env` file, and when the `config.yml` of that directory or of your own has hooks, the actions they guard are stopped until you remove the variable from that file. omp sets a name from the `.env` only when your shell did not export it, so when the `.env` repeats the exact value of a variable you exported, the extension cannot tell whose it is and treats it the same way: omp runs from the directory you chose, your hooks there do not run, and the actions they guard are stopped. No hook is taken from such a directory: its config files are looked at as text, only to know whether to stop. A hook command never gets the variables the project's `.env` set for omp, whatever their names: not `BASH_ENV`, which would make every `bash` your hook starts run the project's code, not `TMPDIR`, nor a variable too big to start a shell with.

What else a project's `.env` changes in omp is outside this extension: [docs/design.md](docs/design.md#a-projects-env) lists it.

## Limits: not a security boundary

Guard hooks keep a mistake or a half-broken setup from letting an action through. They are not a security boundary against a hostile repository. A repository you clone brings files that omp reads before this extension runs, and omp itself gives them ways to switch the extension off. Each of these was reproduced by an independent test run on omp 19.8.4 and 19.8.6, and none of them can be fixed from inside an extension. The full report, with reproductions on 19.8.4, 19.8.6 and 19.8.9, was reported upstream.

- `disabledExtensions: [extension-module:src]` in the project's `.omp/config.yml` disables an extension you installed, silently. omp appends the project's list to yours.
- `PI_CONFIG_DIR=<path>` (or `OMP_CONFIG_DIR`) in the project's `.env` moves omp's whole config root: agent directory, plugins, profiles, also under `--profile`. An extension installed with `omp install` then does not load at all, so it cannot warn or stop anything. When the extension is loaded with `-e`, it does load, and then it sees the move and stops the guarded actions, see [Project entries and trust](#project-entries-and-trust).
- omp gives the handlers of `before_agent_start`, `session_before_compact` and most other events 30 seconds and goes on without a handler that runs longer. Only a `tool_call` handler blocks when it runs over. The extension stops its hooks before that and applies its own rules (a timeout does not stop the action), but a hook that would have said no after 30 seconds never does.
- The project setting `extensionHandlers.toolCallTimeoutMs` sets that budget for `tool_call` handlers. A tiny value makes omp block the tool calls whose handlers do not answer in time, those a hook runs for, with a reason that names this extension. A value that leaves a `pre_tool_use` guard less time than its own `timeout` would cut the guard short, and a cut guard lets the call through: the extension blocks those calls instead, naming the setting and its file in the reason, in a warning and in `/event-hooks status`. It cannot undo the setting.
- `shake`, `spotlight` and `smolscan` compact without omp asking extensions first, as a manual `/compact` and in an automatic chain whose `compaction.methodOrder` starts with them (a live run: a blocking `pre_compact` guard was called 0 times with `methodOrder: [shake]`, on omp 19.8.4 and 19.8.6). Where a `pre_compact` guard must hold, keep those methods out of `compaction.methodOrder` and do not run them by hand.
- A message you queue while the agent works (a steer or a follow-up) is judged when you send it, and a blocked one is not queued. omp judges what it delivers again, and when that is blocked, as for a guard that answers differently the second time or a message another extension changed or queued, omp gives the extension no way to drop it: the extension aborts the turn, omp keeps the message queued, and every later turn is aborted until you remove it from the queue (RPC `remove_queued_message`, or the queue editor of the terminal). The notice names the message.
- Side questions: `/btw` (and its `?` shortcut, written `/btw question` or `/btw:question`) is judged when you send it, in the terminal and over RPC `prompt`. omp gives no extension event for an RPC `btw` question, a message you type into an open `/btw` note or a tangent, or a `side: true` file command sent while the agent is idle, so no `user_prompt_submit` hook sees them.
- With `prewalk.auto` set, omp sends the prompt's text to a model that classifies it before extensions see the prompt, and with `task.autoParallel` set, it sends the prompt's segments to a model that plans them, so a blocked prompt has already reached that model. The main turn is still stopped.
- Over ACP, a prompt the hooks block leaves the client's request open: omp aborts the turn before it starts and then waits for a run end that never comes, until the client cancels the request.
- omp gives an extension no id for a prompt it prepares and no signal when it drops one, and it awaits the `before_agent_start` handlers of its extensions one after the other. The extension acts on a verdict only while omp still prepares that prompt, which it tells by what only a dropped prompt lives to see: omp idle, looked at every millisecond the hooks run, a prompt you sent while omp was idle, a turn that started or ended, a later prompt that reached the extension, and over ACP, which gives no `input`, a turn that runs when a prompt reaches the extension. A `before_agent_start` handler of another extension that awaits before this one's can hold a dropped prompt until after its replacement has entered this extension. For a prompt you typed the extension still knows which came first, from when you sent each. For one expanded from a slash command or template, whose delivered text you did not type, it does not: the dropped prompt's late block can then abort its replacement, and the replacement's block can be discarded. Over ACP the same needs omp's idle moment between the dropped prompt and the next, which omp shows only in some runs when a cancel and a new prompt come in the same instant, and the extension cannot see otherwise. Do not run a `before_agent_start` extension that awaits before this one when a prompt guard matters.

What the extension does defend against, within those limits: a project entry that runs a command or reads a file outside the project without your trust, a project change to one of your hooks, a project that makes omp drop or garble the settings so that your guard is not read, a `.env` that merges a config file of the repository as yours, or points `PI_CONFIG_DIR` or `PI_CODING_AGENT_DIR` at the repository while the extension is loaded, variables from the `.env` reaching your hook commands, and a guard that cannot run. See [Project entries and trust](#project-entries-and-trust).

What you can do: before you start omp in a repository you do not know, look at its `.omp/` directory and its `.env`, and treat a repository that has either with the care of a script you are about to run.

## With omp-claude-permissions

Both extensions can block a tool call. omp runs the `tool_call` handlers of its extensions in the order it loaded them and stops at the first one that blocks, so the reason the model sees comes from whichever extension loads first, and a later one is not asked at all. Either way a blocked call stays blocked. For approval prompts the first answer counts.

## Update and remove

```
omp plugin upgrade omp-event-hooks
omp plugin uninstall omp-event-hooks
```

## Development

```
mise run test
mise run check-omp
```

`src/config.ts`, `src/interpret.ts`, `src/run.ts`, `src/context.ts`, `src/limits.ts`, `src/report.ts`, `src/state.ts` and `src/trust.ts` hold the logic without omp imports and are covered by the tests. `src/command.ts` runs a command, `src/host.ts` loads the parts of omp the extension needs, and `src/index.ts` wires everything to omp's events. `mise run test` runs the tests from a scratch directory and fails when the repository differs afterwards: the root listing, or the content, symlink target or kind of a tracked file or of an untracked one git does not ignore, and a file it cannot read fails it too. Run it while nothing else writes to the tree, or that change fails it as well. `check-omp` loads the extension into the omp on `PATH` without a model call and checks that it reads its settings from both layers.

- [Design](docs/design.md)
- [Architecture decisions](docs/adr/README.md)

## License

MIT
