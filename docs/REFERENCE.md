# Reference

This file holds contributor lookup facts. The [documentation ownership table](DEVELOPMENT.md#documentation-ownership) lists update triggers for every document.

## Repository map

The toolchain is pinned in [mise.toml](../mise.toml). Bun manages dependencies through [bun.lock](../bun.lock), and tests run under Node's built-in test runner with native TypeScript. OpenCode loads the TypeScript sources directly, so there is no build step.

- [README.md](../README.md): end-user manual.
- [AGENTS.md](../AGENTS.md): agent-facing operating rules and guardrails.
- [docs/TUTORIAL.md](TUTORIAL.md): tutorial for a first change.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md): explanation of design intent, child lifecycle, worktree behavior, and decisions.
- [docs/DEVELOPMENT.md](DEVELOPMENT.md): contributor hub and how-to guides.
- [docs/REFERENCE.md](REFERENCE.md): this lookup reference.
- [index.ts](../index.ts): directory entry that re-exports [src/index.ts](../src/index.ts).
- [src/](../src): plugin source modules; responsibilities are in [Module responsibilities](#module-responsibilities).
- [skills/smart-subagents/SKILL.md](../skills/smart-subagents/SKILL.md): bundled delegation playbook.
- [test/plugin.test.ts](../test/plugin.test.ts): test suite; layout is in [Validation and tests](#validation-and-tests).
- [package.json](../package.json), [bun.lock](../bun.lock), [mise.toml](../mise.toml), [mise.lock](../mise.lock), and [tsconfig.json](../tsconfig.json): package scripts, dependency and toolchain pins, and TypeScript configuration.
- [.github/workflows/ci.yml](../.github/workflows/ci.yml): CI workflow; commands and flags are in [CI](#ci).
- [LICENSE](../LICENSE): MIT license.

## Commands

- `mise install`: install the pinned Bun and Node.
- `mise exec -- bun install`: install locked dependencies into `node_modules`.
- `mise exec -- bun run check`: typecheck with `tsc --noEmit -p tsconfig.json`.
- `mise exec -- bun run test`: run `node --test test/*.test.ts`.
- `mise exec -- bun run validate`: run `check`, then `test`, stopping if typechecking fails.
- `mise exec -- bun run pack:inspect`: run `npm pack --dry-run --ignore-scripts`. It lists the files and size a tarball would contain, creates no tarball, and runs no lifecycle scripts. Run it after changing `package.json`, `files`, or `skills/`.

CI passes `--locked` to `mise`, as shown in [CI](#ci). Locally, omit `--locked` when your global mise configuration declares tools that are not recorded in [mise.lock](../mise.lock); `--locked` warns or fails because those global tools are missing from this repository's lockfile.

## CI

Pushing to `main` or opening a pull request runs CI on `ubuntu-latest` in [.github/workflows/ci.yml](../.github/workflows/ci.yml). The workflow uses `jdx/mise-action` with caching and runs these commands:

- `mise exec --locked -- bun install --frozen-lockfile --ignore-scripts`: `--locked` makes `mise` require the tool versions recorded in [mise.lock](../mise.lock), `--frozen-lockfile` makes Bun fail if [bun.lock](../bun.lock) would change, and `--ignore-scripts` skips package install scripts.
- `mise exec --locked -- bun run validate`: `--locked` applies to `mise`; the script runs typechecking and then tests.
- `mise exec --locked -- bun run pack:inspect`: `--locked` applies to `mise`; the script checks the package payload without creating a tarball.

There is no release or npm publish workflow. OpenCode loads the local checkout directly, and users install from a checkout as described in [README.md](../README.md#install).

## Validation and tests

`mise exec -- bun run validate` runs `check` and then `test`, stopping if typechecking fails (see [Commands](#commands)). The test command runs `node --test test/*.test.ts`. To run one test file, use:

```sh
mise exec -- node --test test/plugin.test.ts
```

[test/plugin.test.ts](../test/plugin.test.ts) drives the plugin against an in-memory fake of the plugin context: tool registration and the parent and child tool split, background and foreground runs, questions, batches, peers, report delivery, and restart recovery. The worktree tests run real git commands in temporary repositories. The fake ends a child's run only after the child's own tool calls finish, as OpenCode does; keep that ordering when adding cases.

## Module responsibilities

- [src/index.ts](../src/index.ts): plugin entry point. Registers the tools and bundled skill, adds the session context hook that controls tool visibility, and forwards server events to the coordinator.
- [src/tools.ts](../src/tools.ts): tool definitions for parents and children. `subagent` replaces OpenCode's built-in tool of the same name.
- [src/coordinator.ts](../src/coordinator.ts): process-wide child state, persistence, completion watchers, report delivery, and event handling.
- [src/messages.ts](../src/messages.ts): reads session context messages, gathers reports, errors, and forked transcripts, and builds child prompts.
- [src/worktree.ts](../src/worktree.ts): git operations for isolated worktree children.
- [src/capability.ts](../src/capability.ts): capability modes and child management denials as session permission rules.
- [src/options.ts](../src/options.ts): reads plugin options and parses model references.
- [src/prompt.ts](../src/prompt.ts): prompt text that shapes model behavior, including tool and parameter descriptions, injected notes, and shared message formats.
- [skills/smart-subagents/SKILL.md](../skills/smart-subagents/SKILL.md): the delegation playbook bundled with the plugin.

## Runtime invariants

- OpenCode runs one plugin instance per project location and can unload idle instances. Instances in one server process share `globalThis`, the event bus, and plugin storage.
- The coordinator keeps process-wide child state on `globalThis` and persists each child record through plugin storage. Another location or a restarted server can recover the record from storage.
- Each child has at most one active report watcher, because duplicate watchers send duplicate reports.
- For a background child, the watcher delivers the synthetic report before saving the final status. If delivery fails, the record stays `running` so a later attempt retries.
- `ask_parent` saves the question, marks the child `waiting`, and returns immediately. It never waits for or polls the parent, which avoids deadlock and survives instance unloads and server restarts.
- The session context hook decides tool visibility before each model request. Every child loses parent tools; only children with a record keep child tools and receive the reporting note. Each tool also checks its session, so a stale tool list cannot bypass the split.

## Compatibility contract

This section covers the result metadata and message formats that consumer plugins read.

- `subagent` keeps OpenCode's built-in tool name and every input field that tool accepts.
- The `subagent` tool result carries metadata fields `sessionID` and `status`. A foreground completion returns the report in `<subagent sessionID="..." state="completed">` ... `</subagent>` content with status `completed`; background starts, steering returns, and foreground question returns use status `running`.
- `subagent_batch` result metadata carries `sessionIDs` and `status: "running"`.
- Synthetic background result reports keep OpenCode's report message format and metadata fields `{ source: "subagent", childID, agent, state }`. The report text uses `<subagent sessionID="..." state="..." description="...">` followed by the report and closing `</subagent>`, where `state` is `completed`, `error`, or `cancelled`.
- Question messages sent to the parent use `<subagent_question sessionID="..." description="...">` followed by the question, closing `</subagent_question>`, and the waiting instruction, with metadata `{ source: "subagent-question", childID }`.
- Update messages sent by `message_parent` use `<subagent_update sessionID="..." description="...">`, the update, and closing `</subagent_update>`, with metadata `{ source: "subagent-update", childID }`.
- OpenCode finds the tool by name so it can append the list of available agents to the tool description.
- Other user-installed plugins, such as `opencode-smart-compaction`, read the result and report metadata. Renaming or removing these fields breaks those plugins without failing this repository's tests.

## OpenCode upgrade checklist

This section is tied to the `@opencode/plugin` version in [package.json](../package.json). Recheck these paths and behaviors whenever that version is raised; type checking does not cover them. The upgrade procedure is in [DEVELOPMENT.md](DEVELOPMENT.md#upgrading-opencode).

- `packages/core/src/tool/plugin/subagent.ts`: the built-in tool's name, input fields, result metadata, and its `context` hook that appends available agents.
- `packages/core/src/session/subagent-completion.ts`: the report message format and metadata the plugin mirrors.
- `packages/core/src/plugin/host.ts`: `session.create` ignoring `location` when `parentID` is set, and which session methods the plugin context exposes.
- `packages/core/src/session.ts`: explicit `permissions` on `session.create` replacing the parent's permissions.
- `packages/core/src/tool/plugin/opencode.ts` and `packages/core/src/tool/runtime.ts`: the `opencode` namespace tool names and the `<namespace>_<tool>` effective names that child denials match.
- `packages/core/src/session/move.ts`: moves going through the inbox.
- `packages/core/src/session/run-coordinator.ts`: `awaitIdle` following successor runs.
- `packages/core/src/location-activity.ts`: the idle timeout that unloads location instances.
- The `session.execution.started` event and the `outcome` field on sessions.
- Restart behavior: plugins load lazily per location, and sessions with pending inbox items do not wake after a restart.
- Interrupted runs: `session.outcome` can describe the previous run during shutdown, so the coordinator checks the newest assistant error first.

## Related docs

- [README.md](../README.md): end-user manual covering Quick start, installation, tools, inputs, options, report delivery, limits, and compatibility.
- [AGENTS.md](../AGENTS.md): agent-facing operating rules and guardrails.
- [docs/TUTORIAL.md](TUTORIAL.md): tutorial for a first change.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md): design intent, child lifecycle, worktree behavior, and decisions.
- [docs/DEVELOPMENT.md](DEVELOPMENT.md): contributor hub and how-to guides.
