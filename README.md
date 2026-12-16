# opencode-smart-subagents

[![OpenCode compatibility workflow status](https://github.com/Thas-Tayapongsak/opencode-smart-subagents/actions/workflows/opencode-compatibility.yml/badge.svg)](https://github.com/Thas-Tayapongsak/opencode-smart-subagents/blob/main/.github/workflows/opencode-compatibility.yml)

Two-way subagents for [OpenCode 2](https://opencode.ai). A child can send its parent updates and questions while it works, the parent can steer it mid-run, children can message each other, and writers can run in isolated git worktrees that you merge back.

<!-- compatibility:start -->
No OpenCode runtime version is verified yet. `@opencode/plugin` 2.0.29 is verified. All OpenCode releases are unverified. See [Compatibility](#compatibility).
<!-- compatibility:end -->

This is the end-user manual. It owns installation and use of the plugin, task guides, the tool and input reference, options, report delivery, limits, compatibility, credit, and license. The [documentation ownership table](docs/DEVELOPMENT.md#documentation-ownership) lists update triggers for every document.

The plugin replaces OpenCode's built-in `subagent` tool with a compatible version: same name, the same inputs, and the same result metadata and report messages, so anything that reads subagent results, such as the `opencode-smart-compaction` plugin, keeps working. It adds `fork_turns`, `isolation`, `capability`, and `background` on top, with foreground as the default. Consumer metadata and report-message contracts are in the [compatibility contract](docs/REFERENCE.md#compatibility-contract).

## Quick start

This path installs the plugin, confirms OpenCode loaded it, and runs one child.

### Prerequisites

- OpenCode 2 with a configured model provider.
- An agent that can run as a subagent, such as the default `general` agent.
- A local checkout of this repository. The plugin is not published to npm, so OpenCode loads the checkout directly. There is no install or build step for users.
- Git, only for worktree isolation. Other features do not need it.

### Install

Clone the repository, or use an existing checkout, at a path you keep. Merge the checkout's absolute path into the existing `plugins` array in `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-smart-subagents"]
}
```

### Restart OpenCode

Restart the OpenCode service so it loads the plugin. Restarting interrupts active sessions. Code and configuration changes take effect after a restart.

### Verify the plugin loaded

Ask OpenCode to call `subagent_status` without arguments. When the plugin is loaded and no child exists, the tool returns `You have no subagents.` A missing tool means OpenCode did not load the plugin: check the checkout path in `plugins` and restart.

### Try it

Ask for a subagent explicitly. The bundled skill tells the model to delegate only when you ask for subagents, delegation, or parallel work.

With this repository checkout open in OpenCode, ask:

> Use the `general` subagent with `background: true` to list the TypeScript files under `src` and summarize what each module does.

The call returns at once. The child's report arrives later in the parent session as a message. On success the message shows state `completed` and contains the summary. In another project, replace `src` with a folder that exists there.

## Task guides

### Update

Pull the latest changes in the checkout, then restart OpenCode. Restarting interrupts active sessions. The plugin has no build step and no dependency install step for users. If you moved the checkout, update its path in `plugins` first; see [Move the checkout](#move-the-checkout).

### Move the checkout

Move or rename the checkout. Update its absolute path in `plugins` in `~/.config/opencode/opencode.json`, then restart OpenCode. Restarting interrupts active sessions.

### Remove

Remove the plugin entry from `plugins` in `~/.config/opencode/opencode.json`, then restart OpenCode. Restarting interrupts active sessions. Delete the checkout if you no longer need it.

### Confirm delegation and two-way messaging

`subagent_status` is registered only by this plugin. Seeing `subagent` reports does not prove the plugin loaded, because OpenCode's built-in tool also reports. The plugin is loaded when `subagent_status` exists and returns `You have no subagents.` before any child starts.

To confirm two-way messaging, have the child ask a question. With this checkout open in OpenCode, ask:

> Use the `general` subagent with `background: true`. Ask me one question with `ask_parent` before you finish, wait for my answer, then report the answer in one line.

The child calls `ask_parent` and ends its turn. The parent session receives a `<subagent_question>` message with the question, and `subagent_status` lists the child as waiting. Answer with `subagent_message`, or ask OpenCode to answer the question with `subagent_message`. The answer starts the child's next run. The child's report then arrives as a separate message with state `completed` on success.

Built-in subagents do not have `ask_parent` or `subagent_message`, so a `<subagent_question>` message and a waiting entry in `subagent_status` come only from this plugin.

### Use worktree isolation

Use a worktree when a writer should work away from your checkout. The source checkout must be clean, with no uncommitted or untracked changes, because the worktree starts from `HEAD`. OpenCode creates the worktree using your `worktree.directory` setting and runs the child there on its own branch.

Ask OpenCode to start the child with `isolation: "worktree"`:

> Use the `general` subagent with `isolation: "worktree"` to make a small edit to `<path>` and report what changed.

Wait for the child's report or stop it. Then ask OpenCode to call `subagent_apply` with the child's `sessionID`:

- `inspect` reports changed files, commits, uncommitted status, worktree path, and branch without changing your checkout.
- `patch` (the default action) applies every change since the starting commit, committed or uncommitted.
- `cherry-pick` and `merge` require a clean source checkout. They commit uncommitted work in the worktree, try the operation in a temporary worktree, and leave your checkout unchanged if the trial conflicts.
- `discard` removes the worktree and deletes its branch.

`subagent_apply` accepts only `inspect` while the child is running. Wait for its report or stop it before `patch`, `cherry-pick`, `merge`, or `discard`.

## Reference

### What the agent gets

The main session gets these tools:

| Tool | What it does |
| --- | --- |
| `subagent` | Starts one child, or continues one by `sessionID`; a running child takes the new prompt mid-run. Foreground (the default) waits for the report; `background: true` returns at once and the report arrives later as a message. Adds `fork_turns`, `isolation`, `capability`, and `background` to OpenCode's inputs. |
| `subagent_batch` | Starts several background children. Either all of them start or none do, and each report arrives as its own message. |
| `subagent_message` | Steers a running child, answers its question, or gives an idle child its next task. |
| `subagent_status` | Lists children, their status and pending questions, and the latest output of the ones you name. Never waits. |
| `subagent_stop` | Stops running children and keeps their sessions. |
| `subagent_apply` | Inspects, patches, cherry-picks, merges, or discards a worktree child's changes. |

Children get these instead, and never see the main session's tools:

| Tool | What it does |
| --- | --- |
| `message_parent` | Sends the parent an update without stopping. It reaches the parent at its next step and does not wake an idle parent. |
| `ask_parent` | Asks the parent a question. The child ends its turn and the answer arrives as its next message. |
| `list_peers` | Lists the other children of the same parent. |
| `message_peer` | Sends a sibling a message, which steers it or starts its next turn. |

The plugin also registers the `smart-subagents` skill, which tells the model when to delegate, how to write a complete assignment, how to wait for reports without polling, and how to review what comes back. By default the model delegates only when you ask for subagents, delegation, or parallel work.

### Inputs on subagent and subagent_batch

Every spawn requires `agent`, `description`, and `prompt`.

Inherited OpenCode fields:

- `agent` (required): any OpenCode agent that can run as a subagent, including agents you define in configuration. Each brings its own model, permissions, and description. OpenCode's default agents include `general` and `explore`.
- `description` (required): short 3-5 word label shown to the user.
- `prompt` (required): complete task, including goal, context, paths, scope, and the report you expect.
- `model`: overrides the agent's model as `providerID/modelID` or `providerID/modelID#variant`. Without it, the child uses the agent's model, or the parent's when the agent has none.
- `sessionID` (`subagent` only): continues an existing child session instead of starting a new one. A running child takes the new prompt mid-run. While a child is running, `agent` must match its current agent and `model` cannot be set; the call fails and asks you to wait for its report. After the child is idle, `subagent` can switch its agent or model for the next run.

Plugin additions:

- `fork_turns`: copies the parent conversation into a new child. Accepts `"all"`, `"none"` (the default), or a positive number of recent user turns as a string, such as `"3"`. Only user messages and finished assistant text are copied, never tool calls or reasoning.
- `isolation`: `"none"` (the default) or `"worktree"`. `"worktree"` creates a worktree through OpenCode using your `worktree.directory` setting and runs the child inside it on its own branch. The source checkout must be clean, because the worktree starts from `HEAD`.
- `capability`: `"read-only"` denies edits and shell, `"execute"` denies edits, `"read-write"` denies shell, and `"all"` keeps the agent's permissions. Without it, the child keeps the agent's own permissions. This covers OpenCode's edit, write, patch, and shell tools; tools from MCP servers and other plugins keep the agent's permissions.
- `background` (`subagent` only, default `false`): with `true`, the call returns at once and the report arrives later as a message. Foreground, the default, waits for the child and returns its report as the tool result.

`subagent_batch` takes one required input, `tasks`: an array with at least one item. Each item accepts the same spawn fields as a new `subagent` call: `agent`, `description`, and `prompt` are required; `model`, `fork_turns`, `isolation`, and `capability` are optional. Tasks have no `sessionID` or `background`. It starts every listed child in the background. If one task fails to start, any already started children are interrupted and the call returns an error.

### subagent_apply

`subagent_apply` takes the child's `sessionID` (required) and an optional `action`. The default action is `patch`. The child must have run with `isolation: "worktree"`.

- `inspect`: reports changed files, commits, uncommitted status, worktree path, and branch. Leaves the source checkout unchanged.
- `patch`: applies every change since the starting commit, committed or uncommitted, to the source checkout.
- `cherry-pick` and `merge`: require a clean source checkout. They commit uncommitted work in the worktree, try the operation in a temporary worktree first, and touch the source checkout only if the trial succeeds.
- `discard`: removes the worktree and deletes its branch.

While the child is running, only `inspect` is allowed. Wait for its report or stop it before `patch`, `cherry-pick`, `merge`, or `discard`. Every action fails if the child has no isolated worktree.

### Options

Pass options with the object form of the plugin entry:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-smart-subagents",
      "options": { "resultDelivery": "queue" }
    }
  ]
}
```

- `resultDelivery` (default `"steer"`): `"steer"` delivers a report at the parent's next step; `"queue"` holds it until the parent's current run ends. An invalid value logs a warning and falls back to `"steer"`.

### Report delivery

- A foreground `subagent` call waits for the child and returns its report as the tool result. If the child asks a question with `ask_parent`, the call returns the question at once with status `running`, the child continues in the background, and its report arrives later as a message.
- A background child's report arrives in the parent session as a message with state `completed`, `error`, or `cancelled`. `subagent_batch` starts all of its children in the background, and each report arrives as its own message.
- With `resultDelivery: "steer"` (the default), a report lands at the parent's next step. With `"queue"`, the report waits until the parent's current run ends. If the parent is idle, the report starts a new turn.
- A child that calls `ask_parent` ends its turn and sends no other message until the parent answers. `subagent_message` starts its next run, and its next report arrives as a message. Updates from `message_parent` reach the parent at its next step and do not wake an idle parent.
- If you type a prompt into a child session yourself, the child's next report still goes to the parent.
- Children that OpenCode starts itself, such as subagents from a command with `subagent: true`, report through OpenCode and do not get the child tools. Passing one's `sessionID` to `subagent` or `subagent_message` adopts it, and its later reports come from the plugin.

### Limits

- The plugin does not cap how many children run at once, matching OpenCode's built-in tool.
- Children cannot start subagents of their own. The nesting depth is one, whatever `experimental.subagent_depth` says.
- Children cannot move or rename sessions, or create or remove worktrees, through OpenCode's `opencode` code-mode tools. The parent and the plugin own those.
- A foreground call cannot be moved to the background from the TUI, as OpenCode's built-in tool allows. Use `background: true` instead.
- OpenCode starts plugins for a project when something uses that project. After a server restart, children that were running when it stopped report back once a client or session touches their project again. A report that had already reached the parent's inbox before the shutdown appears when the parent session next runs.
- Children also see the `smart-subagents` skill in their skill list; the guidance in it is written for the parent.

### Compatibility

The compatibility status block at the top of this file is generated from [compatibility.json](compatibility.json). Do not edit it by hand.

- Supported plugin API: `@opencode/plugin` 2.0.29, the exact version in `peerDependencies` and `devDependencies` in [package.json](package.json). Other versions are unverified.
- OpenCode runtime: no OpenCode runtime version is verified yet. OpenCode 2.5.1 is unverified. At startup, the plugin reads the running version from OpenCode. It logs one warning when no runtime version is verified. It also warns when the running version is missing or not a standalone stable semver version such as `2.5.1`. Examples are `"local"` and `"unknown"`. It warns when the running major or minor version differs from the verified version. Patch releases of a verified major and minor version do not trigger the warning. The plugin still loads and registers its tools after the warning.
- The manual [OpenCode compatibility workflow](.github/workflows/opencode-compatibility.yml) checks the latest stable OpenCode release and opens or updates a compatibility issue when verification is needed.
- Known differences in OpenCode 2.5.1: native subagents always run in the background, and the core sends completion reports. This plugin keeps a foreground default and a `background` flag.

## How reports reach the parent

The parent model sees only a child's final message and the messages the child sends it. For a background child, the plugin watches the child session and, when the child goes idle, sends the child's newest report to the parent as a message. Within the plugin, one watcher per child prevents duplicate plugin reports, and the watcher follows runs started by steering, later messages, or a prompt typed into the child session.

A foreground call works differently because the parent is blocked inside the tool call. The call waits for the child and returns the report itself. A foreground child that asks a question cannot get an answer while the call is blocked, so the call returns the question and the child continues in the background. The parent answers with `subagent_message`, and the next report arrives as a message.

`resultDelivery` controls when a background report enters the parent. `"steer"` lands at the parent's next step so the parent can react while its current run continues; `"queue"` holds the report until the current run ends. An idle parent starts a new turn for a report. An update from `message_parent` does not wake an idle parent because it is progress information, not a result that needs action.

OpenCode can start child sessions on its own, such as a subagent launched by a command with `subagent: true`. Those children report through OpenCode and do not get the plugin's child tools. Passing such a child's `sessionID` to `subagent` or `subagent_message` adopts it, so later runs go through the plugin's watcher and report to the parent.

A child that calls `ask_parent` saves its question, ends its turn, and waits. It does not hold its run open waiting for the parent, so the question survives plugin instance unloads and server restarts. The next message to the child starts a new run and a new report watcher.

## Project history and credit

This project started as a fork of [shariqriazz/opencode-smart-subagents](https://github.com/shariqriazz/opencode-smart-subagents). The current repository is [Thas-Tayapongsak/opencode-smart-subagents](https://github.com/Thas-Tayapongsak/opencode-smart-subagents), maintained by Thas Tayapongsak.

## Contributor documentation

- [docs/TUTORIAL.md](docs/TUTORIAL.md): contributor tutorial for making a first change, from toolchain setup through validation and commit.
- [docs/REFERENCE.md](docs/REFERENCE.md): developer reference for the repository map, commands, CI, validation and tests, module responsibilities, runtime invariants, compatibility contract, and the OpenCode upgrade checklist.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): contributor hub for workflow, setup, validation runs, live OpenCode testing, the OpenCode upgrade procedure, documentation editing, and documentation ownership.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): design reference for design intent, child lifecycle, worktree behavior, and decisions and trade-offs.
- [AGENTS.md](AGENTS.md): agent-facing operating rules and guardrails.

## License

MIT
