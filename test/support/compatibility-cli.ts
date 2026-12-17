import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

export function writeCliFixture(options: {
  registry: unknown;
  readme: string;
}): string {
  const fixture = fs.mkdtempSync(
    path.join(os.tmpdir(), "smart-subagents-compatibility-"),
  );
  fs.mkdirSync(path.join(fixture, "scripts"));
  fs.mkdirSync(path.join(fixture, "src"));
  fs.copyFileSync(
    path.join(root, "scripts", "compatibility.ts"),
    path.join(fixture, "scripts", "compatibility.ts"),
  );
  fs.copyFileSync(
    path.join(root, "src", "compatibility.ts"),
    path.join(fixture, "src", "compatibility.ts"),
  );
  fs.writeFileSync(
    path.join(fixture, "compatibility.json"),
    `${JSON.stringify(options.registry, null, 2)}\n`,
  );
  fs.copyFileSync(
    path.join(root, "package.json"),
    path.join(fixture, "package.json"),
  );
  fs.writeFileSync(path.join(fixture, "README.md"), options.readme);
  return fixture;
}

export function runCli(fixture: string, args: string[], cwd = fixture) {
  const result = spawnSync(
    process.execPath,
    [path.join(fixture, "scripts", "compatibility.ts"), ...args],
    { cwd, encoding: "utf8" },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
