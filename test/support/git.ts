import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { encoding: "utf8" },
  ).trim();
}

export function scratchRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smart-subagents-test-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "core.eol", "lf");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  /** A detached worktree, the way OpenCode's git strategy creates one. */
  const addWorktree = (name: string) => {
    const directory = path.join(root, name);
    git(repo, "worktree", "add", "-q", "--detach", directory, "HEAD");
    return directory;
  };
  return {
    root,
    repo: fs.realpathSync(repo),
    addWorktree,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export const forwardSlashes = (value: string) =>
  value.split(path.sep).join("/");

export const readText = (file: string) =>
  fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

export const editPermissionFailures = [
  {
    mode: "denied",
    error: Object.assign(new Error("edit permission denied"), {
      type: "permission_denied",
    }),
  },
  {
    mode: "rejected",
    error: Object.assign(new Error("edit permission rejected"), {
      type: "permission_rejected",
    }),
  },
] as const;

export async function rejectsExactly(
  promise: Promise<unknown>,
  expected: Error,
  message: string,
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(error, expected, message);
    return true;
  });
}
