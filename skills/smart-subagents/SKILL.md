---
name: smart-subagents
description: Use only when the user explicitly asks OpenCode to use subagents, delegate work, run agents in parallel, or names this skill. Do not use merely because a task is large, complex, multi-domain, or could run in parallel.
---

# Smart subagents

Each subagent is an OpenCode child session with its own context window. It does not get the parent-only plugin tools, and the user can read its transcript.

## Activation boundary

Delegate only when the user explicitly asks for it. Task size or convenience is not authorization. If the user asks only to set up or explain delegation, do not start productive work beyond that request.

## Choose the operation

- `subagent` starts one child and returns at once with its session ID and status `running`. Its report arrives later as a message; use it for work that can run while you do something else.
- `subagent_batch` starts several independent children at once; each report arrives as its own message. If one fails to start, already-started children are interrupted and the call returns an error.
- `subagent_message`: answers a child's question, steers a running child, corrects its scope, relays new user instructions, or gives an idle child its next task. Use it instead of starting a duplicate. Do not tell a running child to hurry or wrap up on your own because other children finished or time passed; do that only when the user asks.
- To continue a finished child, or with a different agent or model, call `subagent` with its `sessionID`. The call returns at once and the report arrives as a message. The child keeps its full session history.
- `subagent_status`: shows a snapshot of your children, their status, and pending questions, and shows the latest output of children you name. It never waits. Use it when the user asks, a child seems stuck, or a coordination decision needs a snapshot; do not call it repeatedly or in a loop to wait.
- `subagent_stop` stops exact running or waiting children and keeps their sessions.

## Wait by notification

A child's report arrives as a message and wakes you. While you are working, it lands at your next step; when you are idle, it starts your next turn.

After dispatching children:

1. Continue only work that is independent of every running child.
2. If none remains, end the turn now with a one-line status. Ending the turn is the waiting mechanism; reports arrive as messages and wake you.
3. When a report arrives, treat it as that child's result and continue the original task: reconcile it, launch any queued follow-up work, and otherwise keep waiting for the remaining reports. Do not call a status tool to fetch the same result. A report from a child with a pending question is not its final result; answer the question with `subagent_message`, or ask the user when the decision needs their authority.
4. When some children have reported and others are still active, never end a turn with an empty message; to the user that looks like a freeze. Write one short line, such as `3 of 5 workers done; waiting on the rest`, and end the turn.
5. Do not call `subagent_status` repeatedly or in a loop to wait. Check it only when the user asks, a child has run far longer than its task should take, an interruption left its state unclear, or the answer changes an immediate coordination decision. After a check, act on it or end the turn.
6. Never use a loop, timer, `sleep`, or background shell to wait.
7. Do not tell a running child to hurry or wrap up on your own because other children finished or time passed; do that only when the user asks.

## Write complete assignments

Without `fork_turns`, the child sees only its prompt. State:

- the objective and the report or artifact you expect;
- relevant paths, sources, and current facts;
- allowed scope and what it must not touch;
- whether it may edit files or run commands;
- the validation and evidence required before it reports done.

Leave `fork_turns` unset for implementation, testing, and documentation work. Use a positive integer from 1 to 10 only when recent history materially matters; it copies that many complete preceding exchanges without truncation, attaches a trailing user message to the previous exchange, and copies only user messages and finished assistant text, never tool calls or reasoning. `fork_turns: 0` or omitting it copies nothing, and `fork_turns` applies only when starting a new child, never non-zero with `sessionID`.

## Agents, access, and isolation

Pick an agent from the list on the `subagent` tool. Each OpenCode agent brings its own model, permissions, and description, and agents the user defines in configuration appear there too.

Give each child the narrowest access that can finish the work. `capability` narrows the agent's permissions for one child:

- `read-only`: no edits and no shell. The child can still read, glob, and grep, so it can find files.
- `execute`: shell but no edits. Use it for audits and checks, and tell the child to run only non-mutating commands.
- `read-write`: edits but no shell.
- `all`, or no capability: the agent's own permissions.

Capability limits the built-in edit and shell tools. Tools from MCP servers and other plugins keep the agent's permissions.

Leave `model` unset so the child uses its agent's model, or yours when the agent has none. Never move children to a more expensive model or variant unless the user asked; a batch of ten children multiplies that cost by ten.

Leave `isolation` unset for read-only work and for writers with clearly separate files. When two or more children will write concurrently in a repository that compiles or typechecks, give each writer `isolation: "worktree"`, because half-finished edits in one checkout break each other's builds. OpenCode creates the worktree where its worktree settings say. Isolation needs a clean source checkout, so commit or stash first or run the writers one after another. Isolation does not authorize publishing.

## Coordinate and integrate

Parallelize independent reads freely, and concurrent writes only across clearly separate files. You stay responsible for resolving contradictions and validating the combined result.

Children can send you updates (`<subagent_update>`), ask questions (`<subagent_question>`), and message their peers. A child that calls `ask_parent` sends its question as a message, ends its turn, and waits. OpenCode can report the idle child after it ends that turn; that report is not the child's final result. Answer with `subagent_message`; the child resumes and its report arrives later as a message. When the answer needs the user's authority, ask the user instead of inventing one.

Inspect a finished worktree child with `subagent_apply` and `action: "inspect"` before integrating it. Prefer `patch` when the source checkout has unrelated changes. Use `cherry-pick` or `merge` only on a clean checkout; both are tried in a temporary worktree first. Use `discard` only when losing that worktree is intended.

## Completion gate

A child's report is evidence to review, not proof. Before answering the user:

1. Read the complete report.
2. Inspect the changed files or live state.
3. Check the work against the original request and boundaries.
4. Run proportionate validation when integration could cause regressions.
5. Report verified results separately from claims you could not confirm.