# AGENTS.md

Agent-facing operating rules and guardrails for this repository. The [documentation ownership table](docs/DEVELOPMENT.md#documentation-ownership) lists document scopes and update triggers.

## Document map

- [README.md](README.md): end-user manual.
- [docs/TUTORIAL.md](docs/TUTORIAL.md): contributor tutorial for a first change.
- [docs/REFERENCE.md](docs/REFERENCE.md): contributor lookup facts for the repository map, commands, CI, validation and tests, module responsibilities, runtime invariants, compatibility contract, and upgrade checklist.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): explanation of design intent, child lifecycle, worktree behavior, and decisions and trade-offs.
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): contributor hub for workflow, setup, validation runs, live testing, upgrades, documentation editing, and ownership.
- [Documentation ownership](docs/DEVELOPMENT.md#documentation-ownership): document scopes and update triggers.

## Project

An OpenCode 2 plugin that replaces the built-in `subagent` tool with two-way subagents. Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for design and lifecycle and [docs/REFERENCE.md](docs/REFERENCE.md) for module responsibilities and runtime invariants before changing the coordinator, tool split, or worktree handling.

## Content and design

- Each rule has one owning file. [Documentation ownership](docs/DEVELOPMENT.md#documentation-ownership) lists the owners; other files reference the owner instead of copying the rule.
- Put prompt text that shapes model behavior in [src/prompt.ts](src/prompt.ts): tool and parameter descriptions, injected guidance, and shared message formats.
- Put the delegation playbook in [skills/smart-subagents/SKILL.md](skills/smart-subagents/SKILL.md).
- Keep text that reports a specific tool result, validation failure, or Git error with the code that detects it, because it depends on local state.
- Keep tool and parameter descriptions short. OpenCode sends every registered tool description to the model on every request.
- Users define agent descriptions, models, and permissions in OpenCode configuration. Resolve the selected agent with `ctx.agent.get({ agentID })` and pass its id when creating a child session.
- Do not add plugin options, config, or tool inputs for profiles, tiers, or model presets. The `capability` field only narrows one child's permissions for a call.

## Compatibility verification

Before editing [compatibility.json](compatibility.json) or closing a compatibility issue, follow [Upgrading OpenCode](docs/DEVELOPMENT.md#upgrading-opencode). Editing the registry records verification; it does not perform it.

## Validation gate

Run `mise exec -- bun run validate` before every commit. The full command list and the package-check trigger are in [docs/REFERENCE.md](docs/REFERENCE.md#commands).

## Approval constraints

- Never restart or test against the user's running OpenCode service, because that interrupts their active sessions. Use a separate server as described in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#test-against-a-live-opencode).
- Restart the OpenCode service to load code or configuration changes only with the user's approval.
- Ask before secrets, dependency or environment changes, or destructive Git commands; proceed only after explicit approval.

## Issue reports

- When opening an issue through the CLI or API, follow [.github/ISSUE_TEMPLATE/bug.yml](.github/ISSUE_TEMPLATE/bug.yml): state the problem, reproduction, and expected behavior, and leave implementation details for the closing commit.

## Commit format

- Write every commit subject as `<type>(scope): <short-description>`.
- End every commit message you write with an `Assisted-by` trailer: `Assisted-by: <model name or slug> (<harness or client name>)`.

