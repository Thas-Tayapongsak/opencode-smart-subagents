import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import {
  cleanRepoRoot,
  deleteWorktreeBranch,
  describeWorktree,
  inspectWorktree,
  integrateWorktree,
  patchWorktree,
  worktreeChangedFiles,
} from "../src/worktree.ts";
import { forwardSlashes, git, readText, scratchRepo } from "./support/git.ts";

test("worktree isolation needs a clean checkout", async () => {
  const scratch = scratchRepo();
  try {
    assert.equal(
      forwardSlashes(await cleanRepoRoot(scratch.repo)),
      forwardSlashes(scratch.repo),
    );
    fs.writeFileSync(path.join(scratch.repo, "new.txt"), "x");
    await assert.rejects(cleanRepoRoot(scratch.repo), /clean checkout/);
  } finally {
    scratch.cleanup();
  }
});

test("a detached worktree gets its own branch, and patch applies uncommitted changes", async () => {
  const scratch = scratchRepo();
  try {
    const info = await describeWorktree(
      scratch.repo,
      scratch.addWorktree("wt-patch"),
      "project",
    );
    assert.equal(info.branch, "opencode-subagent/wt-patch");
    fs.appendFileSync(path.join(info.path, "a.txt"), "two\n");
    fs.writeFileSync(path.join(info.path, "b.txt"), "new\n");
    const inspected = await inspectWorktree(info);
    assert.deepEqual([...inspected.files].sort(), ["a.txt", "b.txt"]);
    assert.equal(inspected.dirty, true);
    const patched = await patchWorktree(info);
    assert.deepEqual([...patched.files].sort(), ["a.txt", "b.txt"]);
    assert.equal(readText(path.join(scratch.repo, "a.txt")), "one\ntwo\n");
    assert.equal(readText(path.join(scratch.repo, "b.txt")), "new\n");
  } finally {
    scratch.cleanup();
  }
});

test("worktree inspection reports both sides of renames and raw non-ASCII paths", async () => {
  const scratch = scratchRepo();
  try {
    fs.mkdirSync(path.join(scratch.repo, "protected"));
    fs.writeFileSync(
      path.join(scratch.repo, "protected", "secret.txt"),
      "secret\n",
    );
    git(scratch.repo, "add", "-A");
    git(scratch.repo, "commit", "-qm", "add protected");
    const info = await describeWorktree(
      scratch.repo,
      scratch.addWorktree("wt-rename"),
      "project",
    );
    git(info.path, "mv", "protected/secret.txt", "public.txt");
    git(info.path, "commit", "-qm", "rename secret");
    fs.mkdirSync(path.join(info.path, "protected"), { recursive: true });
    fs.writeFileSync(path.join(info.path, "protected", "café.txt"), "cafe\n");
    const expected = [
      "protected/secret.txt",
      "public.txt",
      "protected/café.txt",
    ];
    const reports = [
      (await inspectWorktree(info)).files,
      await worktreeChangedFiles(info, "patch"),
      await worktreeChangedFiles(info, "cherry-pick"),
    ];
    for (const files of reports) {
      for (const file of expected)
        assert.ok(
          files.includes(file),
          `expected ${file} in ${files.join(", ")}`,
        );
    }
  } finally {
    scratch.cleanup();
  }
});

test("merge and cherry-pick commit the worktree's changes and integrate them", async () => {
  const scratch = scratchRepo();
  try {
    const merged = await describeWorktree(
      scratch.repo,
      scratch.addWorktree("wt-merge"),
      "project",
    );
    fs.appendFileSync(path.join(merged.path, "a.txt"), "merged\n");
    const mergeResult = await integrateWorktree(merged, "merge", "merge test");
    assert.equal(mergeResult.changed, true);
    assert.match(
      git(scratch.repo, "log", "--oneline", "-1"),
      /Merge branch 'opencode-subagent\/wt-merge'/,
    );

    const picked = await describeWorktree(
      scratch.repo,
      scratch.addWorktree("wt-pick"),
      "project",
    );
    fs.writeFileSync(path.join(picked.path, "c.txt"), "picked\n");
    const pickResult = await integrateWorktree(
      picked,
      "cherry-pick",
      "pick test",
    );
    assert.equal(pickResult.commits.length, 1);
    assert.equal(readText(path.join(scratch.repo, "c.txt")), "picked\n");
    assert.match(
      git(scratch.repo, "log", "--format=%s", "-1"),
      /^Apply subagent changes: pick test$/,
    );

    git(scratch.repo, "worktree", "remove", "--force", picked.path);
    await deleteWorktreeBranch(picked);
    assert.equal(git(scratch.repo, "branch", "--list", picked.branch), "");
    await deleteWorktreeBranch(picked);
  } finally {
    scratch.cleanup();
  }
});

test("a conflicting merge is caught in preflight and leaves the checkout unchanged", async () => {
  const scratch = scratchRepo();
  try {
    const info = await describeWorktree(
      scratch.repo,
      scratch.addWorktree("wt-conflict"),
      "project",
    );
    fs.writeFileSync(path.join(info.path, "a.txt"), "theirs\n");
    fs.writeFileSync(path.join(scratch.repo, "a.txt"), "ours\n");
    git(scratch.repo, "commit", "-qam", "ours");
    const head = git(scratch.repo, "rev-parse", "HEAD");
    await assert.rejects(
      integrateWorktree(info, "merge", "conflict"),
      /Preflight found merge conflicts/,
    );
    assert.equal(git(scratch.repo, "rev-parse", "HEAD"), head);
    assert.equal(git(scratch.repo, "status", "--porcelain"), "");
    fs.writeFileSync(path.join(scratch.repo, "dirty.txt"), "x");
    await assert.rejects(
      integrateWorktree(info, "cherry-pick", "dirty"),
      /must be clean/,
    );
  } finally {
    scratch.cleanup();
  }
});
