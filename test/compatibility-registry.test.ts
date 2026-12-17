import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  needsVerification,
  openCodeCompatibilityWarning,
  parseCompatibilityRegistry,
  readCompatibilityRegistry,
  validateRegistry,
} from "../src/compatibility.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const readJson = (name: string): any =>
  JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));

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
  for (const row of [
    {
      name: "prefixed verifiedOpenCode",
      value: { ...registry, verifiedOpenCode: "v2.5.1" },
      expected: /"verifiedOpenCode" must be null or a stable version/,
    },
    {
      name: "empty peerRange",
      value: { ...registry, peerRange: "" },
      expected: /"peerRange" must be a stable version/,
    },
    {
      name: "verifiedAt without verifiedOpenCode",
      value: { ...registry, verifiedAt: "" },
      expected: /"verifiedAt" must be null when "verifiedOpenCode" is null/,
    },
  ]) {
    assert.ok(
      validateRegistry(row.value).some((error) => row.expected.test(error)),
      row.name,
    );
  }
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
  assert.deepEqual(validateRegistry(null), [
    "compatibility.json must contain a JSON object",
  ]);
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
    for (const row of [
      {
        name: "non-version verifiedOpenCode",
        registry: { ...valid, verifiedOpenCode: "local", verifiedAt: null },
        expected:
          /compatibility\.json "verifiedOpenCode" must be null or a stable version/,
      },
      {
        name: "partial verifiedOpenCode version",
        registry: { ...valid, verifiedOpenCode: "2.5", verifiedAt: null },
        expected:
          /compatibility\.json "verifiedOpenCode" must be null or a stable version/,
      },
      {
        name: "verifiedAt without verifiedOpenCode",
        registry: {
          ...valid,
          verifiedOpenCode: null,
          verifiedAt: "2026-12-17",
        },
        expected:
          /compatibility\.json "verifiedAt" must be null when "verifiedOpenCode" is null/,
      },
      {
        name: "impossible verifiedAt date",
        registry: { ...valid, verifiedAt: "2026-02-30" },
        expected:
          /compatibility\.json "verifiedAt" must be a valid YYYY-MM-DD date when "verifiedOpenCode" is set/,
      },
      {
        name: "non-version verifiedPluginApi",
        registry: { ...valid, verifiedPluginApi: "latest" },
        expected:
          /compatibility\.json "verifiedPluginApi" must be a stable version/,
      },
      {
        name: "verifiedOpenCode differs from verifiedPluginApi",
        registry: {
          ...valid,
          verifiedPluginApi: "2.0.29",
          peerRange: "2.0.29",
        },
        expected:
          /compatibility\.json "verifiedOpenCode" is "2\.5\.1" but "verifiedPluginApi" is "2\.0\.29"/,
      },
      {
        name: "peerRange differs from verifiedPluginApi",
        registry: { ...valid, peerRange: "2.0.29" },
        expected:
          /compatibility\.json "peerRange" is "2\.0\.29" but "verifiedPluginApi" is "2\.5\.1"/,
      },
      {
        name: "unverified runtime with mismatched peerRange",
        registry: {
          ...valid,
          verifiedOpenCode: null,
          verifiedAt: null,
          peerRange: "2.0.30",
        },
        expected:
          /compatibility\.json "peerRange" is "2\.0\.30" but "verifiedPluginApi" is "2\.5\.1"/,
      },
    ]) {
      fs.writeFileSync(file, JSON.stringify(row.registry));
      assert.throws(
        () => readCompatibilityRegistry(file),
        row.expected,
        row.name,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCompatibilityRegistry returns valid registries and joins every validation error", () => {
  const valid = {
    verifiedOpenCode: "2.5.1",
    verifiedPluginApi: "2.5.1",
    peerRange: "2.5.1",
    verifiedAt: "2026-12-17",
  };
  assert.deepEqual(parseCompatibilityRegistry(valid), valid);
  assert.throws(
    () =>
      parseCompatibilityRegistry({
        ...valid,
        verifiedPluginApi: "latest",
        peerRange: "",
      }),
    /"verifiedPluginApi" must be a stable version[\s\S]*"peerRange" must be a stable version/,
  );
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
