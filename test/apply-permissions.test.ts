import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { describeWorktree } from "../src/worktree.ts";
import {
  fakeContext,
  resetState,
  settleWork,
  setupPlugin,
  toolContext,
  usePluginTestHooks,
} from "./support/fake-context.ts";
import {
  editPermissionFailures,
  forwardSlashes,
  git,
  readText,
  rejectsExactly,
  scratchRepo,
} from "./support/git.ts";

usePluginTestHooks();

test("worktree creation requires edit permission on the source checkout", async (t) => {
  const spawners = [
    {
      name: "subagent",
      spawn: (
        tool: (name: string) => any,
        context: ReturnType<typeof toolContext>,
      ) =>
        tool("subagent").execute(
          {
            agent: "general",
            description: "isolated",
            prompt: "Work.",
            isolation: "worktree",
          },
          context,
        ),
    },
    {
      name: "subagent_batch",
      spawn: (
        tool: (name: string) => any,
        context: ReturnType<typeof toolContext>,
      ) =>
        tool("subagent_batch").execute(
          {
            tasks: [
              {
                agent: "general",
                description: "first",
                prompt: "Work.",
                isolation: "worktree",
              },
              {
                agent: "general",
                description: "second",
                prompt: "Work.",
                isolation: "worktree",
              },
            ],
          },
          context,
        ),
    },
  ];

  for (const failure of editPermissionFailures) {
    for (const { name, spawn } of spawners) {
      resetState();
      const scratch = scratchRepo();
      try {
        const fake = fakeContext();
        fake.addSession({ id: "ses_parent", location: scratch.repo });
        fake.setPermission((request) => {
          if (request.action === "edit") throw failure.error;
        });
        const { tool } = await setupPlugin(t, fake);
        await rejectsExactly(
          spawn(tool, toolContext("ses_parent")),
          failure.error,
          `${name} ${failure.mode}`,
        );

        assert.equal(
          fake.worktreeCreates.length,
          0,
          `${name} ${failure.mode}: no worktree is created`,
        );
        assert.equal(
          fake.sessions.size,
          1,
          `${name} ${failure.mode}: no child session is created`,
        );
        assert.equal(
          fake.prompts.length,
          0,
          `${name} ${failure.mode}: no child is prompted`,
        );
        const edits = fake.permissionAssertions.filter(
          (request) => request.action === "edit",
        );
        assert.equal(
          edits.length,
          1,
          `${name} ${failure.mode}: edit permission is requested once`,
        );
        const edit = edits[0];
        assert.deepEqual(
          edit.resources,
          ["."],
          `${name} ${failure.mode}: edit resource is the repository root`,
        );
        assert.deepEqual(
          edit.save,
          ["*"],
          `${name} ${failure.mode}: edit permission can be saved`,
        );
        assert.equal(edit.sessionID, "ses_parent");
        assert.equal(edit.agent, "build");
        assert.deepEqual(edit.source, {
          type: "tool",
          messageID: "msg_1",
          id: "call_1",
        });
      } finally {
        scratch.cleanup();
      }
    }
  }
});

test("mutating apply actions require edit permission on the source checkout", async (t) => {
  for (const failure of editPermissionFailures) {
    for (const action of ["patch", "cherry-pick", "merge"] as const) {
      resetState();
      const scratch = scratchRepo();
      try {
        const fake = fakeContext();
        fake.addSession({ id: "ses_parent", location: scratch.repo });
        const worktreePath = scratch.addWorktree(`wt-${action}`);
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
        fs.mkdirSync(path.join(worktreePath, "src"));
        fs.writeFileSync(
          path.join(worktreePath, "src", "secret.txt"),
          "secret\n",
        );
        fs.writeFileSync(path.join(worktreePath, "gone.txt"), "temporary\n");
        git(worktreePath, "add", "gone.txt");
        git(worktreePath, "commit", "-qm", "add gone");
        git(worktreePath, "rm", "-q", "gone.txt");
        git(worktreePath, "commit", "-qm", "remove gone");
        const head = git(scratch.repo, "rev-parse", "HEAD");
        fake.permissionAssertions.length = 0;
        fake.setPermission((request) => {
          if (request.action === "edit") throw failure.error;
        });
        await rejectsExactly(
          tool("subagent_apply").execute(
            { sessionID: "ses_child1", action },
            toolContext("ses_parent"),
          ),
          failure.error,
          `${action} ${failure.mode}`,
        );

        assert.equal(
          readText(path.join(scratch.repo, "a.txt")),
          "one\n",
          `${action} ${failure.mode}: source checkout content is unchanged`,
        );
        assert.equal(
          git(scratch.repo, "status", "--porcelain"),
          "",
          `${action} ${failure.mode}: source checkout has no changes`,
        );
        assert.equal(
          git(scratch.repo, "rev-parse", "HEAD"),
          head,
          `${action} ${failure.mode}: source checkout HEAD is unchanged`,
        );
        const edits = fake.permissionAssertions.filter(
          (request) => request.action === "edit",
        );
        assert.equal(
          edits.length,
          1,
          `${action} ${failure.mode}: edit permission is requested once`,
        );
        const edit = edits[0];
        const expected =
          action === "patch"
            ? ["a.txt", "src/secret.txt"]
            : ["a.txt", "gone.txt", "src/secret.txt"];
        assert.deepEqual(
          edit.resources,
          expected,
          `${action} ${failure.mode}: edit resources are the changed files`,
        );
        assert.deepEqual(
          edit.save,
          ["*"],
          `${action} ${failure.mode}: edit permission can be saved`,
        );
      } finally {
        scratch.cleanup();
      }
    }
  }
});

test("apply requests edit permission for renamed and non-ASCII protected paths", async (t) => {
  resetState();
  const scratch = scratchRepo();
  try {
    fs.mkdirSync(path.join(scratch.repo, "protected"));
    fs.writeFileSync(
      path.join(scratch.repo, "protected", "secret.txt"),
      "secret\n",
    );
    git(scratch.repo, "add", "-A");
    git(scratch.repo, "commit", "-qm", "add protected");
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktreePath = scratch.addWorktree("wt-protected");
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
    git(worktreePath, "mv", "protected/secret.txt", "public.txt");
    git(worktreePath, "commit", "-qm", "rename secret");
    fs.mkdirSync(path.join(worktreePath, "protected"), { recursive: true });
    fs.writeFileSync(
      path.join(worktreePath, "protected", "café.txt"),
      "cafe\n",
    );
    const error = Object.assign(new Error("edit permission denied"), {
      type: "permission_denied",
    });
    fake.permissionAssertions.length = 0;
    fake.setPermission((request) => {
      if (
        request.action === "edit" &&
        request.resources?.includes("protected/secret.txt")
      )
        throw error;
    });
    await rejectsExactly(
      tool("subagent_apply").execute(
        { sessionID: "ses_child1", action: "patch" },
        toolContext("ses_parent"),
      ),
      error,
      "patch rejects when a rename source path is protected",
    );
    const edits = fake.permissionAssertions.filter(
      (request) => request.action === "edit",
    );
    assert.equal(edits.length, 1);
    const expected = [
      "protected/secret.txt",
      "public.txt",
      "protected/café.txt",
    ]
      .map(forwardSlashes)
      .sort();
    assert.deepEqual([...edits[0].resources].sort(), expected);
    assert.equal(
      fs.existsSync(path.join(scratch.repo, "protected", "secret.txt")),
      true,
      "source keeps the rename source",
    );
    assert.equal(
      fs.existsSync(path.join(scratch.repo, "public.txt")),
      false,
      "source does not gain the rename destination",
    );
  } finally {
    scratch.cleanup();
  }
});

test("discard keeps the worktree and branch when edit permission fails", async (t) => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktreePath = scratch.addWorktree("wt-discard");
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
    const worktree = await describeWorktree(
      scratch.repo,
      worktreePath,
      "project",
    );
    const error = Object.assign(new Error("discard denied"), {
      type: "permission_denied",
    });
    fake.permissionAssertions.length = 0;
    fake.setPermission((request) => {
      if (request.action === "edit") throw error;
    });
    await rejectsExactly(
      tool("subagent_apply").execute(
        { sessionID: "ses_child1", action: "discard" },
        toolContext("ses_parent"),
      ),
      error,
      "discard propagates the edit permission error",
    );
    const edits = fake.permissionAssertions.filter(
      (request) => request.action === "edit",
    );
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0].resources, [
      forwardSlashes(path.resolve(worktree.path)),
    ]);
    assert.deepEqual(edits[0].save, ["*"]);
    assert.equal(
      fs.existsSync(worktree.path),
      true,
      "the worktree directory still exists",
    );
    assert.ok(
      git(scratch.repo, "branch", "--list", worktree.branch).includes(
        worktree.branch,
      ),
      "the worktree branch still exists",
    );
  } finally {
    scratch.cleanup();
  }
});
