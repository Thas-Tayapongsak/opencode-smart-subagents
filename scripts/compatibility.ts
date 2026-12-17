import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  needsVerification,
  parseStableVersion,
  validateRegistry,
  type CompatibilityRegistry,
} from "../src/compatibility.ts";

export { validateRegistry };

export const COMPATIBILITY_START = "<!-- compatibility:start -->";
export const COMPATIBILITY_END = "<!-- compatibility:end -->";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const REGISTRY_PATH = path.join(ROOT, "compatibility.json");
const PACKAGE_PATH = path.join(ROOT, "package.json");
const README_PATH = path.join(ROOT, "README.md");

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

type Newline = "\n" | "\r\n";

const newlineOf = (markdown: string): Newline =>
  markdown.includes("\r\n") ? "\r\n" : "\n";

/** Renders the generated README status block, including its exact markers. */
export function renderCompatibilityBlock(
  registry: Pick<
    CompatibilityRegistry,
    "verifiedOpenCode" | "verifiedPluginApi"
  >,
  newline: Newline = "\n",
): string {
  const status = registry.verifiedOpenCode
    ? `OpenCode ${registry.verifiedOpenCode} is verified with \`@opencode/plugin\` ${registry.verifiedPluginApi}. Other major and minor OpenCode releases are unverified.`
    : `No OpenCode runtime version is verified yet. \`@opencode/plugin\` ${registry.verifiedPluginApi} is verified. All OpenCode releases are unverified.`;
  return [
    COMPATIBILITY_START,
    `${status} See [Compatibility](#compatibility).`,
    COMPATIBILITY_END,
  ].join(newline);
}

/** Finds the unique compatibility block in markdown, throwing a clear error when markers are missing or repeated. */
export function locateCompatibilityBlock(markdown: string): {
  start: number;
  end: number;
} {
  const count = (marker: string) => markdown.split(marker).length - 1;
  const starts = count(COMPATIBILITY_START);
  const ends = count(COMPATIBILITY_END);
  if (starts !== 1)
    throw new Error(
      `README must contain ${COMPATIBILITY_START} exactly once (found ${starts})`,
    );
  if (ends !== 1)
    throw new Error(
      `README must contain ${COMPATIBILITY_END} exactly once (found ${ends})`,
    );
  const start = markdown.indexOf(COMPATIBILITY_START);
  const end = markdown.indexOf(COMPATIBILITY_END);
  if (end < start)
    throw new Error(
      `README has ${COMPATIBILITY_END} before ${COMPATIBILITY_START}`,
    );
  return { start, end: end + COMPATIBILITY_END.length };
}

/** Replaces the README compatibility block with one rendered from `registry`, preserving the README newline style. */
export function replaceCompatibilityBlock(
  markdown: string,
  registry: Pick<
    CompatibilityRegistry,
    "verifiedOpenCode" | "verifiedPluginApi"
  >,
): string {
  const { start, end } = locateCompatibilityBlock(markdown);
  return `${markdown.slice(0, start)}${renderCompatibilityBlock(registry, newlineOf(markdown))}${markdown.slice(end)}`;
}

interface RepositoryFiles {
  registry: unknown;
  packageJson: unknown;
  readme: string;
}

function packageDependency(
  packageJson: unknown,
  section: "peerDependencies" | "devDependencies",
): string | undefined {
  if (!isRecord(packageJson)) return undefined;
  const dependencies = packageJson[section];
  if (!isRecord(dependencies)) return undefined;
  const value = dependencies["@opencode/plugin"];
  return typeof value === "string" ? value : undefined;
}

/** Validates registry values, package dependencies, and the generated README block. */
export function checkRepositoryFiles(files: RepositoryFiles): string[] {
  const failures: string[] = [];
  const registryErrors = validateRegistry(files.registry);
  failures.push(...registryErrors);
  const registry =
    registryErrors.length === 0
      ? (files.registry as CompatibilityRegistry)
      : undefined;

  if (registry) {
    const peer = packageDependency(files.packageJson, "peerDependencies");
    if (peer === undefined) {
      failures.push(
        'package.json peerDependencies["@opencode/plugin"] is missing',
      );
    } else if (peer !== registry.peerRange) {
      failures.push(
        `package.json peerDependencies["@opencode/plugin"] is "${peer}" but compatibility.json peerRange is "${registry.peerRange}"`,
      );
    }

    const dev = packageDependency(files.packageJson, "devDependencies");
    if (dev === undefined) {
      failures.push(
        'package.json devDependencies["@opencode/plugin"] is missing',
      );
    } else if (dev !== registry.verifiedPluginApi) {
      failures.push(
        `package.json devDependencies["@opencode/plugin"] is "${dev}" but compatibility.json verifiedPluginApi is "${registry.verifiedPluginApi}"`,
      );
    }
  }

  let block: { start: number; end: number } | undefined;
  try {
    block = locateCompatibilityBlock(files.readme);
  } catch (error) {
    failures.push(message(error));
  }
  if (block && registry) {
    const actual = files.readme.slice(block.start, block.end);
    const expected = renderCompatibilityBlock(
      registry,
      newlineOf(files.readme),
    );
    if (actual !== expected) {
      failures.push(
        'README.md compatibility block does not match compatibility.json; run "node scripts/compatibility.ts render"',
      );
    }
  }
  return failures;
}

interface DriftReport {
  verifiedOpenCode: string | null;
  latestOpenCode: string;
  verifiedPlugin: string;
  latestPlugin: string;
  needsVerification: boolean;
}

function requireLatestVersion(
  version: string,
  product: "OpenCode" | "@opencode/plugin",
) {
  const parts = parseStableVersion(version);
  if (parts === undefined) {
    throw new Error(
      `Invalid latest ${product} version "${version}": expected a bare stable version such as 2.5.1`,
    );
  }
  return parts;
}

/** Compares supplied latest stable OpenCode and @opencode/plugin versions with the verified versions by major and minor only. */
export function evaluateDrift(
  latestOpenCode: string,
  latestPlugin: string,
  verifiedOpenCode: string | null,
  verifiedPlugin: string,
): DriftReport {
  const openCodeParts = requireLatestVersion(latestOpenCode, "OpenCode");
  const pluginParts = requireLatestVersion(latestPlugin, "@opencode/plugin");
  if (
    openCodeParts.major !== pluginParts.major ||
    openCodeParts.minor !== pluginParts.minor
  ) {
    throw new Error(
      `Latest OpenCode version "${latestOpenCode}" and latest @opencode/plugin version "${latestPlugin}" must share major and minor: the @opencode/plugin version must match the latest OpenCode release`,
    );
  }
  return {
    verifiedOpenCode,
    latestOpenCode,
    verifiedPlugin,
    latestPlugin,
    needsVerification:
      needsVerification(latestOpenCode, verifiedOpenCode) ||
      needsVerification(latestPlugin, verifiedPlugin),
  };
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${path.basename(file)}: ${message(error)}`);
  }
}

function loadRegistry(): CompatibilityRegistry {
  const raw = readJson(REGISTRY_PATH);
  const errors = validateRegistry(raw);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return raw as CompatibilityRegistry;
}

function runRender(): number {
  const registry = loadRegistry();
  const readme = readFileSync(README_PATH, "utf8");
  const updated = replaceCompatibilityBlock(readme, registry);
  if (updated !== readme) writeFileSync(README_PATH, updated);
  console.log(
    updated === readme
      ? "README compatibility block is up to date."
      : "Updated README compatibility block.",
  );
  return 0;
}

function runCheck(): number {
  const failures: string[] = [];
  const read = <T>(
    file: string,
    parse: (text: string) => T,
    label: string,
  ): T | undefined => {
    try {
      return parse(readFileSync(file, "utf8"));
    } catch (error) {
      failures.push(`cannot read ${label}: ${message(error)}`);
      return undefined;
    }
  };
  const registry = read(REGISTRY_PATH, JSON.parse, "compatibility.json");
  const packageJson = read(PACKAGE_PATH, JSON.parse, "package.json");
  const readme = read(README_PATH, (text) => text, "README.md");
  if (
    failures.length === 0 &&
    registry !== undefined &&
    packageJson !== undefined &&
    readme !== undefined
  ) {
    failures.push(...checkRepositoryFiles({ registry, packageJson, readme }));
  }
  if (failures.length > 0) {
    for (const failure of failures)
      console.error(`compatibility check failed: ${failure}`);
    return 1;
  }
  console.log("Compatibility check passed.");
  return 0;
}

function runDrift(latestOpenCode: string, latestPlugin: string): number {
  try {
    const registry = loadRegistry();
    const report = evaluateDrift(
      latestOpenCode,
      latestPlugin,
      registry.verifiedOpenCode,
      registry.verifiedPluginApi,
    );
    console.log(
      `Verified OpenCode runtime: ${report.verifiedOpenCode ?? "none"}`,
    );
    console.log(`Latest stable OpenCode: ${report.latestOpenCode}`);
    console.log(`Verified @opencode/plugin: ${report.verifiedPlugin}`);
    console.log(`Latest stable @opencode/plugin: ${report.latestPlugin}`);
    console.log(
      report.needsVerification
        ? "Compatibility verification is needed."
        : "No compatibility verification is needed.",
    );
    return report.needsVerification ? 1 : 0;
  } catch (error) {
    console.error(message(error));
    return 2;
  }
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  try {
    if (command === "render") {
      if (args.length > 0) {
        console.error("usage: node scripts/compatibility.ts render");
        return 2;
      }
      return runRender();
    }
    if (command === "check") {
      if (args.length > 0) {
        console.error("usage: node scripts/compatibility.ts check");
        return 2;
      }
      return runCheck();
    }
    if (command === "drift") {
      if (args.length !== 2) {
        console.error(
          "usage: node scripts/compatibility.ts drift <latest-opencode> <latest-plugin>",
        );
        return 2;
      }
      return runDrift(args[0]!, args[1]!);
    }
    console.error(
      "usage: node scripts/compatibility.ts <render|check|drift <latest-opencode> <latest-plugin>>",
    );
    return 2;
  } catch (error) {
    console.error(message(error));
    return 1;
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main(process.argv.slice(2));
}
