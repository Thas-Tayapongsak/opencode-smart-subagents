import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkRepositoryFiles,
  COMPATIBILITY_END,
  COMPATIBILITY_START,
  evaluateDrift,
  renderCompatibilityBlock,
  replaceCompatibilityBlock,
} from "../scripts/compatibility.ts";
import {
  needsVerification,
  openCodeCompatibilityWarning,
  parseStableVersion,
  readCompatibilityRegistry,
  validateRegistry,
} from "../src/compatibility.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const readJson = (name: string): any =>
  JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));

function writeCliFixture(options: {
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

function runCli(fixture: string, args: string[], cwd = fixture) {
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

test("evaluateDrift compares both products by major and minor and rejects skewed or invalid latest versions", () => {
  const cases = [
    {
      name: "matching versions",
      latestOpenCode: "2.5.1",
      latestPlugin: "2.5.1",
      verifiedOpenCode: "2.5.1",
      verifiedPlugin: "2.5.1",
      expected: false,
    },
    {
      name: "patch-only changes",
      latestOpenCode: "2.5.9",
      latestPlugin: "2.5.8",
      verifiedOpenCode: "2.5.1",
      verifiedPlugin: "2.5.1",
      expected: false,
    },
    {
      name: "plugin minor drift",
      latestOpenCode: "2.5.1",
      latestPlugin: "2.5.1",
      verifiedOpenCode: "2.5.1",
      verifiedPlugin: "2.4.1",
      expected: true,
    },
    {
      name: "OpenCode minor drift",
      latestOpenCode: "2.5.1",
      latestPlugin: "2.5.1",
      verifiedOpenCode: "2.4.1",
      verifiedPlugin: "2.5.1",
      expected: true,
    },
    {
      name: "paired latest major drift",
      latestOpenCode: "3.0.0",
      latestPlugin: "3.0.0",
      verifiedOpenCode: "2.5.1",
      verifiedPlugin: "2.5.1",
      expected: true,
    },
    {
      name: "paired latest minor drift",
      latestOpenCode: "2.6.0",
      latestPlugin: "2.6.0",
      verifiedOpenCode: "2.5.1",
      verifiedPlugin: "2.5.1",
      expected: true,
    },
    {
      name: "unverified OpenCode runtime",
      latestOpenCode: "2.5.1",
      latestPlugin: "2.5.1",
      verifiedOpenCode: null,
      verifiedPlugin: "2.5.1",
      expected: true,
    },
  ];
  for (const row of cases) {
    assert.equal(
      evaluateDrift(
        row.latestOpenCode,
        row.latestPlugin,
        row.verifiedOpenCode,
        row.verifiedPlugin,
      ).needsVerification,
      row.expected,
      row.name,
    );
  }

  for (const row of [
    {
      name: "latest minor mismatch",
      latestOpenCode: "2.6.0",
      latestPlugin: "2.5.1",
    },
    {
      name: "latest major mismatch",
      latestOpenCode: "2.6.0",
      latestPlugin: "3.0.0",
    },
    {
      name: "reversed latest minor mismatch",
      latestOpenCode: "2.5.1",
      latestPlugin: "2.6.0",
    },
  ]) {
    assert.throws(
      () =>
        evaluateDrift(row.latestOpenCode, row.latestPlugin, "2.5.1", "2.5.1"),
      /must share major and minor/,
      row.name,
    );
  }

  for (const bad of [
    "",
    "v2.5.1",
    "2.5",
    "2.5.1-beta.1",
    "2.5.1 ",
    "latest",
    "2.5.1.0",
  ]) {
    assert.equal(parseStableVersion(bad), undefined, bad);
    assert.throws(
      () => evaluateDrift(bad, "2.5.1", "2.5.1", "2.5.1"),
      /Invalid latest OpenCode version/,
      bad,
    );
    assert.throws(
      () => evaluateDrift("2.5.1", bad, "2.5.1", "2.5.1"),
      /Invalid latest @opencode\/plugin version/,
      bad,
    );
  }
});

test("renderCompatibilityBlock reports unverified and verified states", () => {
  const registry = { verifiedPluginApi: "2.0.29" };
  const unverified = renderCompatibilityBlock({
    ...registry,
    verifiedOpenCode: null,
  });
  assert.ok(unverified.startsWith(COMPATIBILITY_START));
  assert.ok(unverified.endsWith(COMPATIBILITY_END));
  assert.match(unverified, /No OpenCode runtime version is verified yet/);
  assert.match(unverified, /`@opencode\/plugin` 2\.0\.29 is verified/);
  assert.match(unverified, /All OpenCode releases are unverified/);
  assert.doesNotMatch(unverified, /Other major and minor OpenCode releases/);
  assert.match(unverified, /\[Compatibility\]\(#compatibility\)/);

  const verified = renderCompatibilityBlock({
    verifiedOpenCode: "2.5.1",
    verifiedPluginApi: "2.5.1",
  });
  assert.match(verified, /OpenCode 2\.5\.1 is verified/);
  assert.match(verified, /`@opencode\/plugin` 2\.5\.1/);
  assert.match(
    verified,
    /Other major and minor OpenCode releases are unverified/,
  );
  assert.doesNotMatch(verified, /All OpenCode releases are unverified/);
  assert.match(verified, /\[Compatibility\]\(#compatibility\)/);
  assert.doesNotMatch(verified, /No OpenCode runtime version is verified yet/);
});

test("replaceCompatibilityBlock updates the block and rejects missing or repeated markers", () => {
  const registry = { verifiedOpenCode: null, verifiedPluginApi: "2.0.29" };
  const stale = `# Title\n\n${COMPATIBILITY_START}\nold\n${COMPATIBILITY_END}\n`;
  assert.equal(
    replaceCompatibilityBlock(stale, registry),
    `# Title\n\n${renderCompatibilityBlock(registry)}\n`,
  );
  const crlf = stale.replace(/\n/g, "\r\n");
  assert.equal(
    replaceCompatibilityBlock(crlf, registry),
    `# Title\r\n\r\n${renderCompatibilityBlock(registry, "\r\n")}\r\n`,
  );
  assert.throws(
    () => replaceCompatibilityBlock("# Title\n", registry),
    /exactly once/,
  );
  assert.throws(
    () => replaceCompatibilityBlock(`${stale}${stale}`, registry),
    /exactly once/,
  );
});

test("CLI check and render handle CRLF README files and render preserves line endings", () => {
  const registry = readJson("compatibility.json");
  const stale = `# Title\r\n\r\n${COMPATIBILITY_START}\r\nold\r\n${COMPATIBILITY_END}\r\n\r\nFooter\r\n`;
  const fixture = writeCliFixture({ registry, readme: stale });
  try {
    const mismatch = runCli(fixture, ["check"]);
    assert.notEqual(mismatch.status, 0, "a stale CRLF block fails check");

    const first = runCli(fixture, ["render"]);
    assert.equal(first.status, 0, first.stderr);
    const rendered = fs.readFileSync(path.join(fixture, "README.md"), "utf8");
    assert.equal(
      rendered,
      `# Title\r\n\r\n${renderCompatibilityBlock(registry, "\r\n")}\r\n\r\nFooter\r\n`,
    );
    assert.equal(
      rendered.replace(/\r\n/g, "").includes("\n"),
      false,
      "render keeps CRLF line endings",
    );

    const second = runCli(fixture, ["render"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(
      fs.readFileSync(path.join(fixture, "README.md"), "utf8"),
      rendered,
      "render is idempotent",
    );

    const checked = runCli(fixture, ["check"]);
    assert.equal(checked.status, 0, checked.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("CLI drift reports matching and drifting latest versions and rejects invalid invocations", () => {
  const registry = {
    verifiedOpenCode: "2.5.1",
    verifiedPluginApi: "2.5.1",
    peerRange: "2.5.1",
    verifiedAt: "2026-12-17",
  };
  const fixture = writeCliFixture({
    registry,
    readme: renderCompatibilityBlock(registry),
  });
  const cwd = path.join(fixture, "elsewhere");
  fs.mkdirSync(cwd);
  try {
    const matching = runCli(fixture, ["drift", "2.5.9", "2.5.9"], cwd);
    assert.equal(matching.status, 0, matching.stderr);
    assert.match(matching.stdout, /Verified OpenCode runtime: 2\.5\.1/);
    assert.match(matching.stdout, /Latest stable OpenCode: 2\.5\.9/);
    assert.match(matching.stdout, /Verified @opencode\/plugin: 2\.5\.1/);
    assert.match(matching.stdout, /Latest stable @opencode\/plugin: 2\.5\.9/);
    assert.match(matching.stdout, /No compatibility verification is needed/);

    const drift = runCli(fixture, ["drift", "2.6.0", "2.6.0"], cwd);
    assert.equal(drift.status, 1, drift.stderr);
    assert.match(drift.stdout, /Latest stable OpenCode: 2\.6\.0/);
    assert.match(drift.stdout, /Latest stable @opencode\/plugin: 2\.6\.0/);
    assert.match(drift.stdout, /Compatibility verification is needed/);

    const wrongArgs = runCli(fixture, ["drift", "2.5.1"], cwd);
    assert.equal(wrongArgs.status, 2);
    assert.match(
      wrongArgs.stderr,
      /usage: node scripts\/compatibility\.ts drift <latest-opencode> <latest-plugin>/,
    );

    const invalid = runCli(fixture, ["drift", "v2.5.1", "2.5.1"], cwd);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /Invalid latest OpenCode version/);

    fs.writeFileSync(
      path.join(fixture, "compatibility.json"),
      `${JSON.stringify({ ...registry, verifiedOpenCode: null, verifiedAt: null })}\n`,
    );
    const unverified = runCli(fixture, ["drift", "2.5.1", "2.5.1"], cwd);
    assert.equal(unverified.status, 1, unverified.stderr);
    assert.match(unverified.stdout, /Verified OpenCode runtime: none/);

    fs.writeFileSync(
      path.join(fixture, "compatibility.json"),
      `${JSON.stringify({ ...registry, verifiedOpenCode: "local", verifiedAt: null })}\n`,
    );
    const badRegistry = runCli(fixture, ["drift", "2.5.1", "2.5.1"], cwd);
    assert.equal(badRegistry.status, 2);
    assert.match(badRegistry.stderr, /verifiedOpenCode/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("repository compatibility files are consistent and mismatches are reported", () => {
  const registry = readJson("compatibility.json");
  const packageJson = readJson("package.json");
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  assert.deepEqual(checkRepositoryFiles({ registry, packageJson, readme }), []);

  const peerMismatch = checkRepositoryFiles({
    registry,
    packageJson: {
      ...packageJson,
      peerDependencies: {
        ...packageJson.peerDependencies,
        "@opencode/plugin": ">=2.0.29",
      },
    },
    readme,
  });
  assert.ok(peerMismatch.some((failure) => /peerDependencies/.test(failure)));

  const devMismatch = checkRepositoryFiles({
    registry,
    packageJson: {
      ...packageJson,
      devDependencies: {
        ...packageJson.devDependencies,
        "@opencode/plugin": "2.0.28",
      },
    },
    readme,
  });
  assert.ok(devMismatch.some((failure) => /devDependencies/.test(failure)));

  const readmeMismatch = checkRepositoryFiles({
    registry,
    packageJson,
    readme: replaceCompatibilityBlock(readme, {
      ...registry,
      verifiedOpenCode: "9.9.9",
    }),
  });
  assert.ok(readmeMismatch.some((failure) => /does not match/.test(failure)));

  const missingMarkers = checkRepositoryFiles({
    registry,
    packageJson,
    readme: "# Title\n",
  });
  assert.ok(missingMarkers.some((failure) => /exactly once/.test(failure)));
});

test("validateRegistry requires matching verifiedOpenCode, verifiedPluginApi, and peerRange versions", () => {
  const verified = {
    verifiedOpenCode: "2.5.1",
    verifiedPluginApi: "2.5.1",
    peerRange: "2.5.1",
    verifiedAt: "2026-12-17",
  };
  assert.deepEqual(validateRegistry(verified), []);
  assert.deepEqual(
    validateRegistry({
      verifiedOpenCode: null,
      verifiedPluginApi: "2.0.29",
      peerRange: "2.0.29",
      verifiedAt: null,
    }),
    [],
  );
  assert.ok(
    validateRegistry({
      ...verified,
      verifiedPluginApi: "2.0.29",
      peerRange: "2.0.29",
    }).some((error) => /verifiedOpenCode.*verifiedPluginApi/.test(error)),
    "verifiedOpenCode must equal verifiedPluginApi when major and minor differ",
  );
  assert.ok(
    validateRegistry({
      ...verified,
      verifiedPluginApi: "2.5.2",
      peerRange: "2.5.2",
    }).some((error) => /verifiedOpenCode.*verifiedPluginApi/.test(error)),
    "verifiedOpenCode must equal verifiedPluginApi when the patch differs",
  );
  assert.ok(
    validateRegistry({ ...verified, peerRange: "2.0.29" }).some((error) =>
      /peerRange.*verifiedPluginApi/.test(error),
    ),
    "peerRange must equal verifiedPluginApi",
  );
  assert.ok(
    validateRegistry({
      verifiedOpenCode: null,
      verifiedPluginApi: "2.0.29",
      peerRange: "2.0.30",
      verifiedAt: null,
    }).some((error) => /peerRange.*verifiedPluginApi/.test(error)),
    "peerRange must equal verifiedPluginApi without a verified runtime",
  );
});

test("validateRegistry requires a valid date once a runtime is verified", () => {
  const registry = readJson("compatibility.json");
  const verified = {
    verifiedOpenCode: "2.5.1",
    verifiedPluginApi: "2.5.1",
    peerRange: "2.5.1",
    verifiedAt: "2026-12-17",
  };
  assert.deepEqual(validateRegistry(registry), []);
  assert.deepEqual(validateRegistry(verified), []);
  assert.deepEqual(
    validateRegistry({ ...verified, verifiedAt: "2000-02-29" }),
    [],
    "400-year leap day",
  );
  assert.deepEqual(
    validateRegistry({ ...verified, verifiedAt: "2024-02-29" }),
    [],
    "leap day",
  );
  assert.ok(
    validateRegistry({ ...registry, verifiedOpenCode: "v2.5.1" }).length > 0,
  );
  assert.ok(validateRegistry({ ...registry, peerRange: "" }).length > 0);
  assert.ok(validateRegistry({ ...registry, verifiedAt: "" }).length > 0);
  assert.ok(
    validateRegistry({ ...registry, verifiedAt: "2026-12-17" }).some((error) =>
      /verifiedAt.*null.*verifiedOpenCode/.test(error),
    ),
  );
  assert.ok(
    validateRegistry({ ...verified, verifiedAt: null }).some((error) =>
      /verifiedAt.*YYYY-MM-DD/.test(error),
    ),
  );
  assert.ok(validateRegistry(null).length > 0);
  for (const bad of [
    "1900-02-29",
    "0000-01-01",
    "2026-00-10",
    "2026-01-00",
    "2026-02-29",
    "2026-02-30",
    "2026-04-31",
    "2026-13-01",
    "2026-12-1",
    "2026-12-17T00:00:00Z",
    "",
    "not-a-date",
  ]) {
    const errors = validateRegistry({ ...verified, verifiedAt: bad });
    assert.ok(
      errors.some((error) => /verifiedAt.*YYYY-MM-DD/.test(error)),
      bad,
    );
  }
});

test("readCompatibilityRegistry rejects semantically malformed registries", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "smart-subagents-registry-"),
  );
  const file = path.join(dir, "compatibility.json");
  const valid = {
    verifiedOpenCode: "2.5.1",
    verifiedPluginApi: "2.5.1",
    peerRange: "2.5.1",
    verifiedAt: "2026-12-17",
  };
  try {
    fs.writeFileSync(file, JSON.stringify(valid));
    assert.deepEqual(readCompatibilityRegistry(file), valid);
    for (const registry of [
      { ...valid, verifiedOpenCode: "local", verifiedAt: null },
      { ...valid, verifiedOpenCode: "2.5", verifiedAt: null },
      { ...valid, verifiedOpenCode: null, verifiedAt: "2026-12-17" },
      { ...valid, verifiedAt: "2026-02-30" },
      { ...valid, verifiedPluginApi: "latest" },
      { ...valid, verifiedPluginApi: "2.0.29", peerRange: "2.0.29" },
      { ...valid, peerRange: "2.0.29" },
      {
        ...valid,
        verifiedOpenCode: null,
        verifiedAt: null,
        peerRange: "2.0.30",
      },
    ]) {
      fs.writeFileSync(file, JSON.stringify(registry));
      assert.throws(
        () => readCompatibilityRegistry(file),
        /compatibility\.json/,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime warning stays silent for matching major/minor and warns for unverified runtimes", () => {
  assert.equal(needsVerification("2.5.9", "2.5.1"), false);
  assert.equal(needsVerification("2.6.0", "2.5.1"), true);
  assert.equal(needsVerification("2.5.1", null), true);
  for (const bad of ["local", "unknown", "v2.5.1", "2.5", ""]) {
    assert.equal(needsVerification(bad, "2.5.1"), true, bad);
    assert.ok(openCodeCompatibilityWarning(bad, "2.5.1"), bad);
  }
  assert.equal(needsVerification(undefined, "2.5.1"), true);

  assert.equal(openCodeCompatibilityWarning("2.5.1", "2.5.1"), undefined);
  assert.equal(
    openCodeCompatibilityWarning("2.5.9", "2.5.1"),
    undefined,
    "patch difference",
  );
  assert.match(
    openCodeCompatibilityWarning("2.6.0", "2.5.1") ?? "",
    /OpenCode 2\.6\.0 is not verified/,
  );
  assert.match(
    openCodeCompatibilityWarning("2.6.0", "2.5.1") ?? "",
    /A different major or minor version needs verification/,
  );
  assert.doesNotMatch(
    openCodeCompatibilityWarning("2.6.0", "2.5.1") ?? "",
    /Newer/,
  );
  assert.match(
    openCodeCompatibilityWarning("3.0.0", "2.5.1") ?? "",
    /OpenCode 3\.0\.0 is not verified/,
  );
  assert.match(
    openCodeCompatibilityWarning("2.5.1", null) ?? "",
    /no verified OpenCode runtime version/,
  );
  assert.match(openCodeCompatibilityWarning("local", "2.5.1") ?? "", /"local"/);
  assert.match(
    openCodeCompatibilityWarning("unknown", "2.5.1") ?? "",
    /"unknown"/,
  );
  assert.match(openCodeCompatibilityWarning("unknown", null) ?? "", /unknown/);
});
