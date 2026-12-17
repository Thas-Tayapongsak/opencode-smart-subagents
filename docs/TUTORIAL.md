# Contributor tutorial

This tutorial walks through one small first change. The [documentation ownership table](DEVELOPMENT.md#documentation-ownership) lists the scope of every document and when to update it.

## Prerequisites

- A clone of this repository.
- Git and access to the project repository, `origin`.
- The pinned toolchain and locked dependencies. Install them with the commands in [Commands](REFERENCE.md#commands). OpenCode loads the TypeScript sources directly; there is no build step.

## Steps

### 1. Install the toolchain

Run the toolchain and dependency install commands from [Commands](REFERENCE.md#commands) in the repository root.

### 2. Start a branch

Create a change branch from `main` as described in [Branch and pull request workflow](DEVELOPMENT.md#branch-and-pull-request-workflow). Work in `origin`; do not open issues or pull requests upstream.

### 3. Make one small change

Pick one small, low-risk change you can verify. For example, clarify one sentence in the `subagent` tool description in [src/prompt.ts](../src/prompt.ts), or add one small assertion to an existing test in [test/subagent.test.ts](../test/subagent.test.ts).

Keep the change focused. Prompt text belongs in [src/prompt.ts](../src/prompt.ts). Tests run under Node's built-in test runner against an in-memory fake of the plugin context; [Validation and tests](REFERENCE.md#validation-and-tests) describes the test layout.

### 4. Run typechecking and tests

Run typechecking and tests with the commands in [Commands](REFERENCE.md#commands). The combined validation command runs typechecking first, then the test suite, and stops if typechecking fails. [AGENTS.md](../AGENTS.md#validation-gate) requires validation before every commit.

The Windows test suite has three known worktree test failures caused by path separator and CRLF differences. Read the failure output and check whether each failure is one of those known failures. Explain any failure you see and follow the validation guidance in [Validation and tests](REFERENCE.md#validation-and-tests) and [Run validation and tests](DEVELOPMENT.md#run-validation-and-tests). Do not report that all tests pass while those failures remain.

### 5. Commit the change

Write the commit subject as `<type>(scope): <short-description>`, as required by [commit format](../AGENTS.md#commit-format). For example:

```text
fix(prompt): clarify subagent report instruction
```

Then commit and open a pull request from your branch into `main` as described in [Branch and pull request workflow](DEVELOPMENT.md#branch-and-pull-request-workflow).

For an optional live check on a separate server, see [Test against a live OpenCode](DEVELOPMENT.md#test-against-a-live-opencode).

## Next steps

- [REFERENCE.md](REFERENCE.md): developer reference for commands, CI, validation and tests, module responsibilities, runtime invariants, compatibility contract, and the OpenCode upgrade checklist.
- [DEVELOPMENT.md](DEVELOPMENT.md): contributor entry point for workflow, live OpenCode testing, the OpenCode upgrade procedure, and documentation ownership.
- [AGENTS.md](../AGENTS.md): agent-facing operating rules and guardrails, including the validation gate, approval constraints, and commit format.
