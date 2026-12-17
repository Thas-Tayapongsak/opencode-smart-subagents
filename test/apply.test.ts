import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import {
  deferred,
  fakeContext,
  resetState,
  settleWork,
  setupPlugin,
  toolContext,
  usePluginTestHooks,
} from "./support/fake-context.ts";
import { git, readText, scratchRepo } from "./support/git.ts";

usePluginTestHooks();

test("apply waits for a pending edit approval and then patches the source checkout", async (t) => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktreePath = scratch.addWorktree("wt-approval");
    fake.setWorktreeCreate(async () => ({ directory: worktreePath }));
    const { tool } = await setupPlugin(t, fake);
    await tool("subagent").execute(
      {
        agent: "general",
        description: "isolated",
        prompt: "Work.",
        isolation: "worktree",
      },
      toolContext("ses_parent"),
    );
    await settleWork(fake);
    fs.appendFileSync(path.join(worktreePath, "a.txt"), "approved\n");
    fs.mkdirSync(path.join(worktreePath, "src"));
    fs.writeFileSync(path.join(worktreePath, "src", "secret.txt"), "secret\n");
    fake.permissionAssertions.length = 0;
    const approval = deferred();
    const approvalRequested = deferred();
    fake.setPermission(async (request) => {
      if (request.action === "edit") {
        approvalRequested.resolve();
        await approval.promise;
      }
    });
    let pending: Promise<any> | undefined;
    try {
      pending = tool("subagent_apply").execute(
        { sessionID: "ses_child1", action: "patch" },
        toolContext("ses_parent"),
      );
      await approvalRequested.promise;
      assert.equal(
        readText(path.join(scratch.repo, "a.txt")),
        "one\n",
        "source checkout is unchanged while approval is pending",
      );
      assert.equal(
        git(scratch.repo, "status", "--porcelain"),
        "",
        "source checkout stays clean while approval is pending",
      );

      const edits = fake.permissionAssertions.filter(
        (request) => request.action === "edit",
      );
      assert.equal(edits.length, 1);
      assert.deepEqual(edits[0].save, ["*"]);
      assert.deepEqual(edits[0].resources, ["a.txt", "src/secret.txt"]);

      approval.resolve();
      const result = await pending;
      assert.equal(result.metadata.changed, true);
      assert.equal(
        readText(path.join(scratch.repo, "a.txt")),
        "one\napproved\n",
      );
      assert.equal(
        readText(path.join(scratch.repo, "src", "secret.txt")),
        "secret\n",
      );
    } finally {
      approval.resolve();
      if (pending) await pending.catch(() => undefined);
    }
  } finally {
    scratch.cleanup();
  }
});

test("subagent_apply blocks mutating actions while the child is waiting for an answer", async (t) => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktreePath = scratch.addWorktree("wt-waiting");
    fake.setWorktreeCreate(async () => ({ directory: worktreePath }));
    const { tool } = await setupPlugin(t, fake);
    fake.setOnPrompt(async (session) => {
      await tool("ask_parent").execute(
        { question: "Which?" },
        toolContext(session.id),
      );
      session.outcome = "succeeded";
    });
    await tool("subagent").execute(
      {
        agent: "general",
        description: "isolated",
        prompt: "Work.",
        isolation: "worktree",
      },
      toolContext("ses_parent"),
    );
    await settleWork(fake);
    const beforeApply = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      beforeApply.content,
      /ses_child1 \(general\) waiting/,
      "the child is waiting before apply",
    );
    fs.appendFileSync(path.join(worktreePath, "a.txt"), "changed\n");
    fake.permissionAssertions.length = 0;
    await assert.rejects(
      tool("subagent_apply").execute(
        { sessionID: "ses_child1", action: "patch" },
        toolContext("ses_parent"),
      ),
      /still active/,
    );
    assert.equal(
      readText(path.join(scratch.repo, "a.txt")),
      "one\n",
      "source checkout is unchanged",
    );
    assert.equal(
      fake.permissionAssertions.some((request) => request.action === "edit"),
      false,
      "no edit permission is requested",
    );
  } finally {
    scratch.cleanup();
  }
});

test("inspect reports worktree changes without requesting edit permission", async (t) => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktreePath = scratch.addWorktree("wt-inspect");
    fake.setWorktreeCreate(async () => ({ directory: worktreePath }));
    const { tool } = await setupPlugin(t, fake);
    await tool("subagent").execute(
      {
        agent: "general",
        description: "isolated",
        prompt: "Work.",
        isolation: "worktree",
      },
      toolContext("ses_parent"),
    );
    await settleWork(fake);
    fs.appendFileSync(path.join(worktreePath, "a.txt"), "changed\n");
    const content = readText(path.join(worktreePath, "a.txt"));
    const status = git(worktreePath, "status", "--porcelain");
    fake.permissionAssertions.length = 0;
    const result = await tool("subagent_apply").execute(
      { sessionID: "ses_child1", action: "inspect" },
      toolContext("ses_parent"),
    );
    assert.match(result.content, /1 changed file\(s\)/);
    assert.match(result.content, /a\.txt/);
    assert.deepEqual(result.metadata.files, ["a.txt"]);
    assert.equal(
      fake.permissionAssertions.some((request) => request.action === "edit"),
      false,
      "inspect does not request edit permission",
    );
    assert.equal(
      readText(path.join(worktreePath, "a.txt")),
      content,
      "inspect leaves the worktree unchanged",
    );
    assert.equal(
      git(worktreePath, "status", "--porcelain"),
      status,
      "inspect leaves the worktree status unchanged",
    );
  } finally {
    scratch.cleanup();
  }
});
