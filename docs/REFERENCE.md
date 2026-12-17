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
- [compatibility.json](../compatibility.json): records the verified OpenCode runtime version, verified `@opencode/plugin` version, exact peer range, and verification date.
- [index.ts](../index.ts): directory entry that re-exports [src/index.ts](../src/index.ts).
- [src/](../src): plugin source modules; responsibilities are in [Module responsibilities](#module-responsibilities).
- [scripts/compatibility.ts](../scripts/compatibility.ts): compatibility registry CLI for `render`, `check`, and `drift`; details are in [Commands](#commands) and [Compatibility contract](#compatibility-contract).
- [skills/smart-subagents/SKILL.md](../skills/smart-subagents/SKILL.md): bundled delegation playbook.
- [test/plugin.test.ts](../test/plugin.test.ts) and [test/compatibility.test.ts](../test/compatibility.test.ts): test suites; layout is in [Validation and tests](#validation-and-tests).
- [package.json](../package.json), [bun.lock](../bun.lock), [mise.toml](../mise.toml), [mise.lock](../mise.lock), and [tsconfig.json](../tsconfig.json): package scripts, dependency and toolchain pins, and TypeScript configuration.
- [.github/workflows/ci.yml](../.github/workflows/ci.yml): CI workflow; commands and flags are in [CI](#ci).
- [.github/workflows/opencode-compatibility.yml](../.github/workflows/opencode-compatibility.yml): manually run OpenCode compatibility drift workflow and issue management; details are in [CI](#ci).
- [.github/ISSUE_TEMPLATE/opencode-compatibility.yml](../.github/ISSUE_TEMPLATE/opencode-compatibility.yml): issue form for OpenCode compatibility verification.
- [LICENSE](../LICENSE): MIT license.

## Commands

- `mise install`: install the pinned Bun and Node.
- `mise exec -- bun install`: install locked dependencies into `node_modules`.
- `mise exec -- bun run check`: typecheck with `tsc --noEmit -p tsconfig.json`.
- `mise exec -- bun run test`: run `node --test test/*.test.ts`.
- `mise exec -- bun run validate`: run `check`, then `test`, stopping if typechecking fails.
- `mise exec -- bun run compatibility:render`: regenerate the README compatibility status block between `<!-- compatibility:start -->` and `<!-- compatibility:end -->` from [compatibility.json](../compatibility.json). It exits nonzero when either marker is missing or repeated.
- `mise exec -- bun run compatibility:check`: validate the registry values (including that a set `verifiedOpenCode` equals `verifiedPluginApi` and that `peerRange` equals `verifiedPluginApi`), check that `package.json` `peerDependencies["@opencode/plugin"]` and `devDependencies["@opencode/plugin"]` match the registry, and check that the README status block matches the rendered block.
- `mise exec -- node scripts/compatibility.ts drift <latest-opencode> <latest-plugin>`: compare the latest stable OpenCode and `@opencode/plugin` versions with their verified versions by major and minor only. It exits 0 when both are up to date, 1 when either needs verification (including an unverified `null` `verifiedOpenCode`), and 2 for an invalid version, wrong number of arguments, mismatched latest major/minor versions, or an invalid registry.
- `mise exec -- bun run pack:inspect`: run `npm pack --dry-run --ignore-scripts`. It lists the files and size a tarball would contain, creates no tarball, and runs no lifecycle scripts. Run it after changing `package.json`, `files`, or `skills/`.

The validation workflow [.github/workflows/ci.yml](../.github/workflows/ci.yml) passes `--locked` to `mise`, as shown in [CI](#ci). The compatibility workflow passes `--locked` to its `node` and `npm view` commands but leaves `mise latest opencode` unlocked because OpenCode is not recorded in [mise.lock](../mise.lock). Locally, omit `--locked` when your global mise configuration declares tools that are not in [mise.lock](../mise.lock). `--locked` warns or fails because those global tools are missing from this repository's lockfile.

## CI

Pushing to `main` or opening a pull request runs CI on `ubuntu-latest` in [.github/workflows/ci.yml](../.github/workflows/ci.yml). The workflow uses `jdx/mise-action` with caching and runs these commands:

- `mise exec --locked -- bun install --frozen-lockfile --ignore-scripts`: `--locked` makes `mise` require the tool versions recorded in [mise.lock](../mise.lock), `--frozen-lockfile` makes Bun fail if [bun.lock](../bun.lock) would change, and `--ignore-scripts` skips package install scripts.
- `mise exec --locked -- bun run validate`: `--locked` applies to `mise`; the script runs typechecking and then tests.
- `mise exec --locked -- bun run pack:inspect`: `--locked` applies to `mise`; the script checks the package payload without creating a tarball.

The [OpenCode compatibility workflow](../.github/workflows/opencode-compatibility.yml) is run manually with `workflow_dispatch`. Its concurrency group prevents overlapping runs. It has only `contents: read` and `issues: write` permissions. It resolves the latest stable OpenCode version with `mise latest opencode`, then resolves the matching `@opencode/plugin` version for that OpenCode version with `mise exec --locked -- npm view "@opencode/plugin@<opencode>" version` and fails unless the returned version equals the OpenCode version. It validates both version formats. Then it runs `scripts/compatibility.ts drift` with `mise exec --locked -- node` and both latest versions and does not run OpenCode or live tests. The drift script rejects latest OpenCode and `@opencode/plugin` inputs whose major or minor versions differ.

When verification is needed, the workflow writes the step summary and fails the job so the compatibility badge reflects drift. It creates or updates one open issue labeled `compatibility` whose body contains `<!-- opencode-drift -->`. When both latest versions match their verified major and minor, it writes the step summary and closes matching issues with a short verified comment. The issue lookup selects only open issues where `.author.login == "app/github-actions"` and the body contains the marker. Manually created `compatibility` issues are not touched. The workflow does not create labels, so the repository needs a one-time `compatibility` label before it can open compatibility issues.

There is no release or npm publish workflow. OpenCode loads the local checkout directly, and users install from a checkout as described in [README.md](../README.md#install).

## Validation and tests

`mise exec -- bun run validate` runs `check` and then `test`, stopping if typechecking fails (see [Commands](#commands)). The test command runs `node --test test/*.test.ts`. To run one test file, use:

```sh
mise exec -- node --test test/plugin.test.ts
```

[test/plugin.test.ts](../test/plugin.test.ts) drives the plugin against an in-memory fake of the plugin context, including the running OpenCode `app` version: tool registration and the parent and child tool split, `subagent` starts and steering, questions, batches, peers, report delivery, restart recovery, and the startup compatibility warning. The worktree tests run real git commands in temporary repositories. The fake ends a child's run only after the child's own tool calls finish, as OpenCode does; keep that ordering when adding cases. [test/compatibility.test.ts](../test/compatibility.test.ts) tests OpenCode and plugin version drift, status block rendering, shared registry validation, package and README consistency checks, CLI behavior, and the runtime warning helper without modifying repository files.

## Module responsibilities

- [src/index.ts](../src/index.ts): plugin entry point. Registers the tools and bundled skill, emits the startup compatibility warning, adds the session context hook that controls tool visibility, and forwards server events to the coordinator.
- [src/compatibility.ts](../src/compatibility.ts): stable version parsing, major/minor verification comparison, runtime compatibility warning text, shared registry validation, and runtime reading of [compatibility.json](../compatibility.json).
- [src/tools.ts](../src/tools.ts): tool definitions for parents and children. `subagent` updates OpenCode's built-in tool of the same name when present, or registers a standalone fallback.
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
- For every child, the watcher delivers the synthetic report before saving the final status. While a child is delivering, it is marked in shared state so concurrent deliveries exclude it and do not treat it as an active sibling. If delivery fails, the record stays `running` so a later attempt retries.
- `ask_parent` saves the question, marks the child `waiting`, and returns immediately. It never waits for or polls the parent, which avoids deadlock and survives instance unloads and server restarts.
- The session context hook decides tool visibility before each model request. Every child loses parent tools; only children with a record keep child tools and receive the reporting note. Parent sessions with the `subagent` tool receive the parent wait note. Each tool also checks its session, so a stale tool list cannot bypass the split.
- `subagent_status` records a deterministic child-status snapshot per parent in shared state, bounded to 1,000 entries with the oldest evicted first. Repeating a check with no child state change appends the no-change note; a state change clears it. Each parent's snapshot is independent. An empty child list returns the no-subagents text before recording a snapshot, so repeated empty checks never append the no-change note.
- A child completion report appends reminders after the closing `</subagent>` tag separated by blank lines: running siblings get the wait-for-report reminder, and waiting siblings get the answer-with-`subagent_message` reminder. A child currently delivering a report is excluded from those sibling checks, so the final report and simultaneous reports carry no false reminder.

## Compatibility contract

This section covers the compatibility registry, runtime warning, and the result metadata and message formats that consumer plugins read.

- [compatibility.json](../compatibility.json) records `verifiedOpenCode`, `verifiedPluginApi`, `peerRange`, and `verifiedAt`. The runtime and `compatibility:check` validate these fields with the same rules.
- OpenCode and `@opencode/plugin` use the same release version numbers. A compatibility verification covers matching versions of both. `verifiedOpenCode` and `verifiedPluginApi` are upgraded together and carry the same version. `peerRange` must equal `verifiedPluginApi`. Validation rejects mismatches: when `verifiedOpenCode` is set, it must equal `verifiedPluginApi`, and `peerRange` must equal `verifiedPluginApi`.
- `verifiedOpenCode` and `verifiedAt` stay `null` until an OpenCode runtime version is verified. When `verifiedOpenCode` is set, `verifiedAt` must be a valid `YYYY-MM-DD` calendar date. When `verifiedOpenCode` is `null`, `verifiedAt` must be `null`.
- The README compatibility status block between `<!-- compatibility:start -->` and `<!-- compatibility:end -->` is generated from `compatibility.json`. `compatibility:render` updates it and `compatibility:check` verifies it. Both commands handle LF and CRLF files, and `render` preserves the README newline style. The supported `@opencode/plugin` peer range is exact `2.0.29`. `package.json` `peerDependencies` must match `compatibility.json.peerRange`, and `devDependencies` must match `verifiedPluginApi`.
- During plugin setup, the plugin reads the running version from `ctx.app.version` and the verified runtime from `compatibility.json`. It logs exactly one warning through the plugin warning logger when no runtime version is verified, and continues loading and registering tools. It also warns when the running version is missing or not a standalone stable semver version. Examples of non-standalone versions are `"local"`, `"unknown"`, `"v2.5.1"`, and `"2.5"`; standalone versions look like `2.5.1`. It warns when the running major or minor version differs from the verified version. A matching major and minor version does not warn, including a patch difference. Missing or malformed `compatibility.json` logs one warning and does not block plugin loading.
- The compatibility workflow compares the latest stable OpenCode and `@opencode/plugin` major and minor versions with `verifiedOpenCode` and `verifiedPluginApi` respectively. An unverified `null` `verifiedOpenCode` or a major or minor difference for either pair needs verification; patch differences alone do not.
- `subagent` keeps OpenCode's built-in tool name and covers every input field that tool accepts. When the host tool exists, the plugin preserves its description and appends the plugin delta, uses its own input schema covering every host field plus `fork_turns`, `isolation`, and `capability`, drops any host output schema, and replaces `execute`; when it is absent, the plugin registers a standalone fallback description with that same schema.
- The `subagent` and `subagent_message` tool results carry metadata fields `sessionID` and `status: "running"` on every successful start, steer, answer, or continue. Starting a new child with `subagent` also returns `fork: { messages, characters }`, the copied message count and character count from `fork_turns`; steering or continuing a child omits `fork`. The tool result never carries the report.
- `subagent_batch` result metadata carries `sessionIDs`, `status: "running"`, and `forks`: one `{ sessionID, messages, characters }` entry per started child.
- Synthetic result reports carry metadata fields `{ source: "subagent", childID, agent, state }`. The report text uses `<subagent sessionID="..." state="..." description="...">` followed by the report and closing `</subagent>`, where `state` is `completed`, `error`, or `cancelled`; when another child of the same parent is still running or waiting for an answer, the corresponding reminder follows the closing tag. OpenCode 2.5.1's native subagent reports instead use `<background-result kind="subagent" ...>`.
- Question messages sent to the parent use `<subagent_question sessionID="..." description="...">` followed by the question, closing `</subagent_question>`, and the waiting instruction, with metadata `{ source: "subagent-question", childID }`.
- Update messages sent by `message_parent` use `<subagent_update sessionID="..." description="...">`, the update, and closing `</subagent_update>`, with metadata `{ source: "subagent-update", childID }`.
- OpenCode finds the tool by name so it can append the list of available agents to the tool description.
- Other user-installed plugins, such as `opencode-smart-compaction`, read the result and report metadata. Renaming or removing these fields breaks those plugins without failing this repository's tests.

## OpenCode upgrade checklist

This section is tied to the `@opencode/plugin` version in [package.json](../package.json). Recheck these paths and behaviors whenever that version is raised; type checking does not cover them. The upgrade procedure is in [DEVELOPMENT.md](DEVELOPMENT.md#upgrading-opencode).

- [compatibility.json](../compatibility.json): update `verifiedOpenCode` and `verifiedPluginApi` to the same version, set `peerRange` to that same version, and set the `YYYY-MM-DD` `verifiedAt` date. Run `mise exec -- bun run compatibility:render` to regenerate the README compatibility status block and `mise exec -- bun run compatibility:check` to verify consistency.
- `package.json`: keep `peerDependencies["@opencode/plugin"]` equal to `compatibility.json.peerRange` at the exact tested version. Keep `devDependencies["@opencode/plugin"]` equal to `compatibility.json.verifiedPluginApi`.
- `Plugin.Context.app.version`: the plugin reads the running OpenCode version from this field for the startup compatibility warning. Confirm the field still exists and returns the running version.
- `packages/core/src/tool/plugin/subagent.ts`: the built-in tool's name, input fields, result metadata, and its `context` hook that appends available agents.
- `packages/core/src/session/subagent-completion.ts`: the native report message format and metadata. OpenCode 2.5.1 uses `<background-result kind="subagent" ...>`; this plugin's synthetic reports keep the older `<subagent ...>` format.
- `packages/core/src/plugin/host.ts`: `session.create` ignoring `location` when `parentID` is set, and which session methods the plugin context exposes.
- `packages/core/src/session.ts`: explicit `permissions` on `session.create` replacing the parent's permissions.
- `packages/core/src/tool/plugin/opencode.ts` and `packages/core/src/tool/runtime.ts`: the `opencode` namespace tool names and the `<namespace>_<tool>` effective names that child denials match.
- `packages/core/src/session/move.ts`: moves going through the inbox.
- `packages/core/src/session/run-coordinator.ts`: `awaitIdle` following successor runs.
- `packages/core/src/location-activity.ts`: the idle timeout that unloads location instances.
- The `session.execution.started` event and the `outcome` field on sessions.
- Restart behavior: plugins load lazily per location, and sessions with pending inbox items do not wake after a restart.
- Interrupted runs: `session.outcome` can describe the previous run during shutdown, so the coordinator checks the newest assistant error first.
- After verification, close the matching workflow-generated compatibility issue after updating `compatibility.json` and regenerating the README status block.

## Related docs

- [README.md](../README.md): end-user manual covering Quick start, installation, tools, inputs, options, report delivery, limits, and compatibility.
- [AGENTS.md](../AGENTS.md): agent-facing operating rules and guardrails.
- [docs/TUTORIAL.md](TUTORIAL.md): tutorial for a first change.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md): design intent, child lifecycle, worktree behavior, and decisions.
- [docs/DEVELOPMENT.md](DEVELOPMENT.md): contributor hub and how-to guides.
