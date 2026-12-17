# opencode-smart-subagents

[![OpenCode compatibility workflow status](https://github.com/Thas-Tayapongsak/opencode-smart-subagents/actions/workflows/opencode-compatibility.yml/badge.svg)](https://github.com/Thas-Tayapongsak/opencode-smart-subagents/blob/main/.github/workflows/opencode-compatibility.yml)

Two-way subagents for [OpenCode 2](https://opencode.ai). A child can send its parent updates and questions while it works, the parent can steer it mid-run, children can message each other, and writers can run in isolated git worktrees that you merge back.

<!-- compatibility:start -->
No OpenCode runtime version is verified yet. `@opencode/plugin` 2.0.29 is verified. All OpenCode releases are unverified. See [Compatibility](#compatibility).
<!-- compatibility:end -->

The plugin replaces OpenCode's built-in `subagent` tool. When that tool exists, the plugin preserves its description and appends its own delta, uses its own input schema covering every host field plus `fork_turns`, `isolation`, and `capability`, drops any host output schema, and replaces `execute`. When the host tool is absent, the plugin registers a standalone fallback description with that same schema. Like the built-in tool, `subagent` runs every child in the background and returns at once.

## Quick start

This path installs the plugin, confirms OpenCode loaded it, and runs one child.

### Prerequisites

- OpenCode 2 with a configured model provider.
- An agent that can run as a subagent, such as the default `general` agent.
- A local checkout of this repository. OpenCode loads it directly; there is no install or build step.
- Git, only for worktree isolation. Other features do not need it.

### Install

Clone the repository, or use an existing checkout, at a path you keep. Merge the checkout's absolute path into the existing `plugins` array in `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-smart-subagents"]
}
```

### Restart OpenCode

Restart the OpenCode service so it loads the plugin. Restarting interrupts active sessions.

### Verify the plugin loaded

Ask OpenCode to call `subagent_status` without arguments. When the plugin is loaded and no child exists, the tool returns `You have no subagents.` Seeing `subagent` reports alone does not prove the plugin loaded, because OpenCode's built-in tool also reports. A missing tool means OpenCode did not load the plugin: check the checkout path in `plugins` and restart.

### Try it

Ask for a subagent explicitly. The bundled skill tells the model to delegate only when you ask for subagents, delegation, or parallel work.

With this repository checkout open in OpenCode, ask:

> Use the `general` subagent to list the TypeScript files under `src` and summarize what each module does.

The call returns at once. The child's report arrives later in the parent session as a message. On success the message shows state `completed` and contains the summary. In another project, replace `src` with a folder that exists there.

## Task guides

### Update, move, or remove

- Update: pull the latest changes in the checkout, then restart OpenCode.
- Move: move or rename the checkout, update its absolute path in `plugins` in `~/.config/opencode/opencode.json`, then restart OpenCode.
- Remove: remove the plugin entry from `plugins` in `~/.config/opencode/opencode.json`, then restart OpenCode. Delete the checkout if you no longer need it.

### Use worktree isolation

Use a worktree when a writer should work away from your checkout. The source checkout must be clean, with no uncommitted or untracked changes, because the worktree starts from `HEAD`. OpenCode creates the worktree using your `worktree.directory` setting and runs the child there on its own branch.

Ask OpenCode to start the child with `isolation: "worktree"`:

> Use the `general` subagent with `isolation: "worktree"` to make a small edit to `<path>` and report what changed.

Wait for the child's report or stop it. Then ask OpenCode to call `subagent_apply` with the child's `sessionID`. See [subagent_apply](#subagent_apply) for the actions.

When your permission rules require approval, OpenCode asks for edit permission on the source checkout before creating a worktree. It asks for edit permission on every path that `patch`, `cherry-pick`, or `merge` can change. `discard` asks for edit permission on the worktree path; `inspect` asks for nothing. If your rules deny the action or you reject the prompt, the call fails before the action runs. A plain rejection ends the current step. An "Always allow" reply saves edit permission for this project.

## Reference

### What the agent gets

The main session gets these tools:

| Tool | What it does |
| --- | --- |
| `subagent` | Starts a child, or continues one by `sessionID`, and returns at once with its session ID and status `running`. Its report arrives later as a message. Continuing a running child steers it and returns. |
| `subagent_batch` | Starts several children at once and returns at once with each child's session ID and status `running`; each report arrives as its own message. |
| `subagent_message` | Answers a child's question, steers a running child, corrects its scope, relays new user instructions, or gives an idle child its next task. Do not use it to tell a running child to hurry or wrap up on your own. |
| `subagent_status` | Shows a snapshot of children, their status and pending questions, and the latest output of the ones you name. Never waits. Use it when the user asks, a child seems stuck, or a coordination decision needs a snapshot; do not call it repeatedly to wait. |
| `subagent_stop` | Stops running or waiting children and keeps their sessions. |
| `subagent_apply` | Inspects, patches, cherry-picks, merges, or discards a worktree child's changes. |

Children started by these tools keep OpenCode's normal tools under their permissions, get the plugin tools below, and do not get the plugin's parent-only tools:

| Tool | What it does |
| --- | --- |
| `message_parent` | Sends the parent an update without stopping. It reaches the parent at its next step and does not wake an idle parent. |
| `ask_parent` | Asks the parent a question. The child ends its turn and the answer arrives as its next message. |
| `list_peers` | Lists the other children of the same parent. |
| `message_peer` | Sends a sibling a message, which steers it or starts its next turn. |

OpenCode can start child sessions itself, such as from a command with `subagent: true`. Those children report through OpenCode and do not get these plugin tools until you pass their `sessionID` to `subagent` or `subagent_message`.

The plugin also registers the `smart-subagents` skill, which tells the model how to delegate.

### Inputs on subagent and subagent_batch

Every spawn requires `agent`, `description`, and `prompt`.

Inherited OpenCode fields:

- `agent` (required): any OpenCode agent that can run as a subagent, including agents you define in configuration. Each brings its own model, permissions, and description. OpenCode's default agents include `general` and `explore`.
- `description` (required): short 3-5 word label shown to the user.
- `prompt` (required): complete task, including goal, context, paths, scope, and the report you expect.
- `model`: overrides the agent's model as `providerID/modelID` or `providerID/modelID#variant`. Without it, the child uses the agent's model, or the parent's when the agent has none.
- `sessionID` (`subagent` only): continues an existing child session instead of starting a new one. A running child takes the new prompt mid-run. While a child is running, `agent` must match its current agent and `model` cannot be set; the call fails and asks you to wait for its report. When the child is not running, `subagent` can switch its agent or model for the next run.

Plugin additions:

- `fork_turns`: copies the parent conversation into a new child. Accepts an integer from 0 to 10. Omitted or `0` copies nothing; a positive `N` copies the last `N` complete parent exchanges, with no truncation. A trailing user message attaches to the previous exchange and does not count as one of the `N`. Only user messages and finished assistant text are copied, never tool calls or reasoning. `fork_turns` applies only when starting a new child; passing a non-zero value with `sessionID` fails.
- `isolation`: `"none"` (the default) or `"worktree"`. `"worktree"` creates a worktree through OpenCode using your `worktree.directory` setting and runs the child inside it on its own branch. The source checkout must be clean, because the worktree starts from `HEAD`. Applies only when starting a new child; with `sessionID`, omit it or pass `"none"`.
- `capability`: `"read-only"` denies edits and shell, `"execute"` denies edits, `"read-write"` denies shell, and `"all"` keeps the agent's permissions. Without it, the child keeps the agent's own permissions. This covers OpenCode's edit, write, patch, and shell tools; tools from MCP servers and other plugins keep the agent's permissions. Applies only when starting a new child; with `sessionID`, omit it or pass `"all"`.

`subagent_batch` takes one required input, `tasks`: a non-empty array of new-child spawn inputs. Each item requires `agent`, `description`, and `prompt`, and accepts `model`, `fork_turns`, `isolation`, and `capability`. It accepts no `sessionID`. All children run in the background; if one fails to start, the call interrupts any it already started and returns an error.

### subagent_apply

`subagent_apply` takes the child's `sessionID` (required) and an optional `action`. The default action is `patch`. The child must have run with `isolation: "worktree"`.

- `inspect`: reports changed files, commits, uncommitted status, worktree path, and branch. Leaves the source checkout unchanged.
- `patch`: applies every change since the starting commit, committed or uncommitted, to the source checkout.
- `cherry-pick` and `merge`: require a clean source checkout. They commit uncommitted work in the worktree, try the operation in a temporary worktree first, and touch the source checkout only if the trial succeeds.
- `discard`: removes the worktree and deletes its branch.

While the child is running or waiting for an answer, only `inspect` is allowed. Wait for its report, answer it, or stop it before `patch`, `cherry-pick`, `merge`, or `discard`. Every action fails if the child has no isolated worktree.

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

- `resultDelivery`: `"steer"` (the default) or `"queue"`; see [Report delivery](#report-delivery). An invalid value logs a warning and falls back to `"steer"`.

### Report delivery

- `subagent` returns at once with one child's session ID and status `running`; `subagent_batch` returns at once with each child's session ID and status `running`. Each child's report arrives later in the parent session as a message with state `completed`, `error`, or `cancelled`.
- A report arrives as a message and wakes the parent. To wait, end the turn; do not poll, call `subagent_status` repeatedly, or run `sleep` or timer commands. Use `subagent_message` to answer a question, steer a running child, correct scope, or relay new user instructions; do not tell running children to hurry or wrap up on your own. When a report arrives while a sibling is still running, the message reminds the parent to wait for that sibling's report; when a sibling is waiting for an answer, it reminds the parent to answer with `subagent_message`. A child delivering its own report is excluded from those checks, so the last report and reports delivered at the same time carry no false reminder. Status snapshots are bounded to 1,000 entries.
- With `resultDelivery: "steer"` (the default), a report lands at the parent's next step. With `"queue"`, the report waits until the parent's current run ends. If the parent is idle, the report starts a new turn.
- A child that calls `ask_parent` sends its question to the parent as a `<subagent_question>` message, ends its turn, and waits. A pending question survives a server restart. Answer with `subagent_message`; the child resumes and its report arrives later as a message. `subagent_stop` cancels running or waiting children. `message_parent` updates arrive at the parent's next step and do not wake an idle parent.

### Limits

- Children started by these tools cannot use OpenCode's tools to move or rename sessions or to create or remove worktrees.
- After a server restart, children that were running report back once a client or session touches their project again. A report already in the parent's inbox appears when the parent session next runs.

### Compatibility

- Verified plugin API: `@opencode/plugin` 2.0.29. Other versions are unverified.
- No OpenCode runtime version is verified yet. The plugin warns at startup for every OpenCode version, then loads.

## Project history and credit

This project started as a fork of [shariqriazz/opencode-smart-subagents](https://github.com/shariqriazz/opencode-smart-subagents). The current repository is [Thas-Tayapongsak/opencode-smart-subagents](https://github.com/Thas-Tayapongsak/opencode-smart-subagents), maintained by Thas Tayapongsak.

## Contributor documentation

Contributor documentation: [tutorial](docs/TUTORIAL.md), [reference](docs/REFERENCE.md), [development](docs/DEVELOPMENT.md), [architecture](docs/ARCHITECTURE.md), and [agent rules](AGENTS.md).

## License

MIT
