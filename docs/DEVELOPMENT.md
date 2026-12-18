# Development

This is the contributor hub for workflow, setup, validation, live tests, upgrades, and documentation editing. It owns the [documentation ownership table](#documentation-ownership); update triggers are listed there.

## Start here

1. [README.md](../README.md) explains what the plugin does, how users install and use it, the tool and input reference, limits, and verified versions.
2. [AGENTS.md](../AGENTS.md) lists agent-facing rules and guardrails, including the document map, validation gate, approval constraints, and commit format.
3. [docs/TUTORIAL.md](TUTORIAL.md) is the tutorial for a first change.
4. [docs/REFERENCE.md](REFERENCE.md) holds contributor lookup facts: the repository map, commands, CI, validation and tests, module responsibilities, runtime invariants, the compatibility contract, and the OpenCode upgrade checklist.
5. [docs/ARCHITECTURE.md](ARCHITECTURE.md) explains design intent, child lifecycle, worktree behavior, and decisions.
6. [docs/DEVELOPMENT.md](DEVELOPMENT.md) is this contributor hub for workflow, setup, validation, live tests, upgrades, documentation editing, and the ownership table.

## Branch and pull request workflow

Work in your project repository, `origin`. Track issues and open pull requests there; do not open issues or pull requests upstream. Start each change from `main`:

```sh
git fetch origin --prune
git switch main
git pull --ff-only origin main
git switch -c fix/short-description origin/main
```

Make changes, then run validation before every commit as required by [AGENTS.md](../AGENTS.md#validation-gate) using the commands in [REFERENCE.md](REFERENCE.md#commands). Commit with the subject format in [AGENTS.md](../AGENTS.md#commit-format):

```sh
git status --short --branch
git diff
git add <files>
git commit -m "fix(scope): short description"
git push -u origin HEAD
```

Open a pull request from the branch into `main`. After merging, update local `main`:

```sh
git switch main
git pull --ff-only origin main
```

Never force-push `main`.

## Local checkout setup

Install the checkout as described in [README.md](../README.md#install). OpenCode loads [index.ts](../index.ts) at the checkout root, which re-exports [src/index.ts](../src/index.ts), with no build step. Restart the OpenCode service to load code or configuration changes; restarting interrupts active sessions. Keep live testing on a separate server as described in [Test against a live OpenCode](#test-against-a-live-opencode).

## Run validation and tests

Run validation before every commit as required by the [validation gate](../AGENTS.md#validation-gate). The commands are listed in [REFERENCE.md](REFERENCE.md#commands).

- `mise exec -- bun run check` runs the typecheck. Fix the first reported TypeScript error, then run the command again.
- `mise exec -- bun run test` runs the test suite. To rerun one file while fixing a failure, use `mise exec -- node --test test/subagent.test.ts`.
- `mise exec -- bun run validate` runs `format:check`, `check`, and then `test`. When validate prints test output, formatting and typechecking passed; when it stops before the tests, fix the reported failure first.

The test suite layout and fake-context rules are in [REFERENCE.md](REFERENCE.md#validation-and-tests).

## Test against a live OpenCode

Test on a separate server so the live service and its sessions stay untouched. It reads the normal configuration, including the plugin entry, but keeps its own sessions and plugin storage. Prepare the checkout as described in [Local checkout setup](#local-checkout-setup); the commands are in [REFERENCE.md](REFERENCE.md#commands). Choose the setup for your shell.

### POSIX

```bash
testRoot="${TMPDIR:-/tmp}/smart-subagents-test"
mkdir -p "$testRoot/data" "$testRoot/state"
XDG_DATA_HOME="$testRoot/data" XDG_STATE_HOME="$testRoot/state" \
  opencode serve --hostname 127.0.0.1 --port 4199
```

### PowerShell

```powershell
$testRoot = Join-Path $env:TEMP 'smart-subagents-test'
New-Item -ItemType Directory -Force -Path "$testRoot\data", "$testRoot\state" | Out-Null
$env:XDG_DATA_HOME = "$testRoot\data"
$env:XDG_STATE_HOME = "$testRoot\state"
opencode serve --hostname 127.0.0.1 --port 4199
```

The server prints its password on start; the API uses HTTP basic auth with the user `opencode`. Create sessions with `POST /api/session` (`location`, `model`, `agent`), prompt them with `POST /api/session/<id>/prompt`, list children with `GET /api/session?parentID=<id>`, and read transcripts with `GET /api/session/<id>/message?order=asc`. Use a cheap model for the parent session; a child inherits the parent's model unless its agent has one or the test call sets `model`.

Use a scratch git repository with one commit as the session location, and run these scenarios:

1. A child started with `subagent`: the call returns at once with its session ID and status `running`; its report arrives in the parent as a `<background-result>` message and starts a parent turn.
2. A child that calls `ask_parent`: the question arrives as a `<subagent_question>` message, `subagent_message` answers it, the child resumes, and its report arrives later as a message. OpenCode can report the idle child after it asks the question and ends its turn; that report is not its final result, and `subagent_message` answers the question.
3. A child started with `capability: "read-only"` lists the four child tools plus read-only OpenCode tools such as `read` and `grep`, with no edit or shell tools, and cannot edit. A child waiting after `ask_parent` is cancelled by `subagent_stop`, and stopping it adds no new completion report.
4. `subagent_batch` with three children started at once, where one messages another with `message_peer`, sends `message_parent`, and a third is stopped with `subagent_stop`: the peer message wakes its target, the update arrives, and the stopped child reports `cancelled`.
5. `fork_turns: 10` after the parent was told a fact: the child repeats it.
6. `isolation: "worktree"`: the child's `pwd` is the worktree; `subagent_apply` with `inspect`, `merge`, and `discard` reports the change, merges it into the scratch repository, and removes the worktree and its branch. If your permission rules require approval, approve the edit permission prompts in the parent session.
7. A prompt sent straight to a child session through the server API: its report reaches the parent and its status is recorded.
8. Restart the test server while a child started with `subagent` runs `sleep 60`: after the restart, touch the location (`GET /api/plugin?location[directory]=<repo>`), and `subagent_status` in the parent lists the child as `cancelled`.

Afterward, stop the test server, delete the test root, and remove any worktrees created in the scratch repository.

## Upgrading OpenCode

Compatibility verification is the live check against a real OpenCode runtime and the scenarios in the upgrade checklist. Updating [package.json](../package.json), [compatibility.json](../compatibility.json), and the README compatibility status block records the result after those checks pass. Do not change those versions or close the compatibility issue before verification succeeds.

1. Recheck every item in [REFERENCE.md](REFERENCE.md#opencode-upgrade-checklist) and run the live scenarios in [Test against a live OpenCode](#test-against-a-live-opencode) against the target OpenCode version.
2. Follow the [compatibility contract](REFERENCE.md#compatibility-contract) when raising versions: update `devDependencies` and `peerDependencies` in [package.json](../package.json) and `verifiedOpenCode`, `verifiedPluginApi`, `peerRange`, and `verifiedAt` in [compatibility.json](../compatibility.json).
3. Run `mise exec -- bun install` (see [REFERENCE.md](REFERENCE.md#commands)). Then run `mise exec -- bun run compatibility:render` to regenerate the compatibility status block in [README.md](../README.md#compatibility). Complete these updates before validation. The test suite checks that both `package.json` dependencies and the README block match [compatibility.json](../compatibility.json).
4. Run validation.
5. Update the [compatibility contract](REFERENCE.md#compatibility-contract), the verified compatibility notes in [README.md](../README.md#compatibility), and any other document named by the triggers in [Documentation ownership](#documentation-ownership).
6. Close the matching compatibility issue after verification. The manual [OpenCode compatibility workflow](../.github/workflows/opencode-compatibility.yml) resolves the latest stable OpenCode version and matching `@opencode/plugin` version and checks drift against the verified versions. When verification is needed, it creates or updates a bot-authored issue. That issue is labeled `compatibility` and contains the `<!-- opencode-drift -->` marker. Close that workflow-generated issue once the latest OpenCode and matching `@opencode/plugin` versions are verified.

Type checking does not cover session internals, event names, report metadata, or worktree behavior.

## Edit documentation

Each rule has one owning file. Use the [Documentation ownership](#documentation-ownership) table to find the file that owns a rule.

1. Update the owning file. Other documents link to it instead of copying the rule.
2. If the scope or update triggers changed, update the matching row in [Documentation ownership](#documentation-ownership).
3. If you add, rename, or split a tracked document, update [Start here](#start-here), the contributor links in [README.md](../README.md), the document map in [AGENTS.md](../AGENTS.md#document-map), and the ownership table.
4. Check every relative link and anchor in the changed documents by hand. No validation script checks documentation links.

## Documentation ownership

Each rule has one owning file; other documents link to the owner instead of copying it. Update a document when a trigger in its row changes.

| Document | Scope | Update when |
| --- | --- | --- |
| [README.md](../README.md) | End-user manual: what the plugin does, Quick start, task guides, tool and input reference, report delivery, limits, generated OpenCode compatibility status block and verified compatibility notes, project history and credit, and license. | Installation, update, removal, or worktree steps, tools, inputs, report delivery, limits, verified versions, compatibility status block, compatibility notes, credit, or license change. |
| [AGENTS.md](../AGENTS.md) | Agent-facing operating rules and guardrails: document map, content and design placement rules, compatibility verification guardrail, validation gate, approval constraints, and commit format. | Agent rules, document map, content or design guardrails, compatibility verification guardrail, validation gate, approval constraints, or commit format change. |
| [docs/TUTORIAL.md](TUTORIAL.md) | Tutorial for a first change. | First-change steps or tutorial walkthrough change. |
| [docs/REFERENCE.md](REFERENCE.md) | Contributor lookup facts: repository map, commands and toolchain pins, CI workflows and flags, validation and test layout, module responsibilities, runtime invariants, compatibility contract, and the OpenCode upgrade checklist. | Commands, scripts, or toolchain pins change; CI workflows or flags change; distribution behavior changes; test layout changes; module responsibilities, runtime invariants, compatibility contract, or upgrade checklist change; or repository paths change. |
| [docs/ARCHITECTURE.md](ARCHITECTURE.md) | Explanation: design intent, child lifecycle and states, persisted state, worktree behavior, and decisions and trade-offs. | Child lifecycle, child states, persisted state, worktree behavior, or decisions and trade-offs change. |
| [docs/DEVELOPMENT.md](DEVELOPMENT.md) | Contributor hub and how-to guides: reading order, branch and pull request workflow, local checkout setup, validation and test runs, POSIX and PowerShell live tests, upgrade procedure, documentation editing, and this ownership table. | Workflow, checkout, validation, or live-test steps change; upgrade procedure changes; documentation editing steps change; or document ownership changes. |

Adding, renaming, or splitting a tracked document updates this table, [Start here](#start-here), the contributor links in [README.md](../README.md), and the document map in [AGENTS.md](../AGENTS.md#document-map).

## Related docs

- [README.md](../README.md): end-user manual covering Quick start, installation, tools, inputs, report delivery, limits, and compatibility.
- [AGENTS.md](../AGENTS.md): agent-facing operating rules and guardrails.
- [docs/TUTORIAL.md](TUTORIAL.md): tutorial for a first change.
- [docs/REFERENCE.md](REFERENCE.md): repository map, commands, CI, validation, module responsibilities, runtime invariants, compatibility contract, and upgrade checklist.
- [docs/ARCHITECTURE.md](ARCHITECTURE.md): design intent, child lifecycle, worktree behavior, and decisions.
