# Architecture

This document explains the design intent, child lifecycle, worktree behavior, and decisions. The [documentation ownership table](DEVELOPMENT.md#documentation-ownership) lists update triggers for every document.

When this document conflicts with code or tests, code and tests win; fix this file in the same change.

The plugin is a thin layer over OpenCode's own sessions. Every child is an ordinary OpenCode child session; the plugin adds tools, a persisted record of each child, and a watcher that tracks a child going idle and updates its stored status.

Module responsibilities, runtime invariants, the compatibility contract, and the OpenCode upgrade checklist are lookup facts in [REFERENCE.md](REFERENCE.md).

## Child lifecycle

```mermaid
stateDiagram-v2
  [*] --> running: subagent / subagent_batch
  running --> waiting: ask_parent
  waiting --> running: subagent_message, or any new run
  running --> completed
  running --> failed
  running --> cancelled: subagent_stop or interruption
  waiting --> cancelled: subagent_stop
  running --> running: subagent_message or subagent with its sessionID (steer)
  completed --> running: subagent_message, message_peer, or continue
  failed --> running
  cancelled --> running
```

A `subagent` call sends the first prompt, starts a watcher, and returns at once with one child's session ID and status `running`. A `subagent_batch` call does the same for each task and returns each child's session ID. The watcher follows runs that begin while it waits, such as a steer or a later message. When the child goes idle, the watcher reads its outcome, updates stored status, and saves the record. OpenCode reports the settled child to its parent and wakes the parent; the watcher never sends a completion message.

A child waiting after `ask_parent` ends its turn because the question already reached the parent as a message. OpenCode can report the idle child when it ends that turn; that report is not the child's final result, and the parent answers the pending question with `subagent_message`. The next message to the child sets it back to `running` and starts a new watcher. `subagent_stop` cancels running or waiting children.

Any run of a known child that the plugin did not start, such as a run started through the server API, starts a watcher from OpenCode's run-start event. Every plugin instance receives every event, so handled event IDs are deduplicated.

During shutdown, a session outcome can still describe the previous run. The coordinator checks the newest assistant message's error before trusting that field.

## Worktree isolation

`subagent` requires a clean parent checkout and edit permission on the source checkout, asks OpenCode to create a worktree so it lands in the configured directory and OpenCode's worktree inventory, and gives the detached worktree its own branch. OpenCode creates a child session in its parent's location regardless of the requested location. The plugin therefore moves the child into the worktree, waits for the move to apply, and checks the location before the first prompt.

`subagent_apply` works with git directly. Before running `patch`, `cherry-pick`, or `merge`, the plugin checks edit permission on every source-checkout path the action can change, including both sides of a rename. `discard` checks edit permission on the worktree path. `inspect` is read-only.

- `inspect` reports pending changes without touching the parent checkout.
- `patch` applies every change since the starting commit, committed or uncommitted.
- `cherry-pick` and `merge` first commit uncommitted work in the worktree, then try the operation in a temporary detached worktree. They touch the parent checkout only when that trial succeeds.
- `discard` removes the worktree through OpenCode and deletes its branch.

## Decisions and trade-offs

User-facing tools and inputs are owned by [README.md](../README.md). The user-facing [limits](../README.md#limits) are owned there too.

- The plugin overrides the built-in `subagent` tool instead of adding a second launcher. One launch tool is clearer for the model, and keeping the built-in name and metadata while covering its input fields preserves compatibility with consumers. The host description is preserved with the plugin delta appended, the plugin's own input schema replaces the host input schema, and any host output schema is dropped.
- The watcher leaves completion messages to OpenCode. OpenCode reports every settled child session to its parent, so the watcher only updates stored status and avoids a duplicate report.
- `ask_parent` does not block. A tool call waiting for the parent would hold the child's run open across instance unloads and restarts.
- Capability modes deny only `edit` and `shell`. Denying everything and then allowing reads would also override OpenCode's built-in access to tool-output and temporary directories. The trade-off is that MCP and plugin tools keep the agent's permissions.
- Every child gets session rules denying OpenCode's session move and rename tools and worktree create and remove tools. A wholly denied tool drops out of the code-mode catalog. Explicit session permissions replace inherited ones, so the parent's session rules are copied in first.
- Profiles are OpenCode agents. The plugin adds no profile system; agents already carry a model, permissions, and a description.

## Related docs

- [README.md](../README.md): end-user manual covering Quick start, installation, tools, inputs, report delivery, limits, and compatibility.
- [AGENTS.md](../AGENTS.md): agent-facing operating rules and guardrails.
- [docs/TUTORIAL.md](TUTORIAL.md): tutorial for a first change.
- [docs/REFERENCE.md](REFERENCE.md): repository map, commands, CI, validation, module responsibilities, runtime invariants, compatibility contract, and upgrade checklist.
- [docs/DEVELOPMENT.md](DEVELOPMENT.md): contributor hub and how-to guides.
