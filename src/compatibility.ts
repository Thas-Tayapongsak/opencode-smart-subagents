import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface CompatibilityRegistry {
  verifiedOpenCode: string | null;
  verifiedPluginApi: string;
  peerRange: string;
  verifiedAt: string | null;
}

interface VersionParts {
  major: number;
  minor: number;
  patch: number;
}

const STABLE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function isValidDate(value: string): boolean {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1]!;
  return day <= daysInMonth;
}

/** Returns human-readable registry validation errors; an empty array means the values are valid. */
export function validateRegistry(value: unknown): string[] {
  if (!isRecord(value))
    return ["compatibility.json must contain a JSON object"];
  const errors: string[] = [];
  const isStable = (field: unknown): field is string =>
    typeof field === "string" && parseStableVersion(field) !== undefined;
  if (value.verifiedOpenCode !== null && !isStable(value.verifiedOpenCode)) {
    errors.push(
      'compatibility.json "verifiedOpenCode" must be null or a stable version such as "2.5.1"',
    );
  }
  if (!isStable(value.verifiedPluginApi)) {
    errors.push(
      'compatibility.json "verifiedPluginApi" must be a stable version such as "2.0.29"',
    );
  }
  if (!isStable(value.peerRange)) {
    errors.push(
      'compatibility.json "peerRange" must be a stable version such as "2.0.29"',
    );
  }
  if (
    isStable(value.verifiedPluginApi) &&
    isStable(value.peerRange) &&
    value.peerRange !== value.verifiedPluginApi
  ) {
    errors.push(
      `compatibility.json "peerRange" is "${value.peerRange}" but "verifiedPluginApi" is "${value.verifiedPluginApi}": they must be the same version`,
    );
  }
  if (value.verifiedOpenCode === null) {
    if (value.verifiedAt !== null) {
      errors.push(
        'compatibility.json "verifiedAt" must be null when "verifiedOpenCode" is null',
      );
    }
  } else if (isStable(value.verifiedOpenCode)) {
    if (value.verifiedOpenCode !== value.verifiedPluginApi) {
      errors.push(
        `compatibility.json "verifiedOpenCode" is "${value.verifiedOpenCode}" but "verifiedPluginApi" is "${String(value.verifiedPluginApi)}": they must be the same version because OpenCode and @opencode/plugin share release version numbers`,
      );
    }
    if (
      typeof value.verifiedAt !== "string" ||
      !isValidDate(value.verifiedAt)
    ) {
      errors.push(
        'compatibility.json "verifiedAt" must be a valid YYYY-MM-DD date when "verifiedOpenCode" is set',
      );
    }
  }
  return errors;
}

/** Parses a bare stable version such as "2.5.1"; rejects prefixes, suffixes, and pre-releases. */
export function parseStableVersion(version: string): VersionParts | undefined {
  if (!STABLE_VERSION.test(version)) return undefined;
  const [major, minor, patch] = version.split(".").map(Number);
  return { major: major!, minor: minor!, patch: patch! };
}

/**
 * True when the running OpenCode version is unverified: no verified version is recorded, the running version is
 * missing or not a standalone stable semver version such as "2.5.1" (for example "local" or "unknown"), or its
 * major/minor differs from the verified one.
 */
export function needsVerification(
  running: string | null | undefined,
  verified: string | null,
): boolean {
  const verifiedParts = verified ? parseStableVersion(verified) : undefined;
  if (!verifiedParts) return true;
  const runningParts = running ? parseStableVersion(running) : undefined;
  if (!runningParts) return true;
  return (
    runningParts.major !== verifiedParts.major ||
    runningParts.minor !== verifiedParts.minor
  );
}

/** Returns the startup warning for an unverified runtime, or undefined when major and minor match. */
export function openCodeCompatibilityWarning(
  running: string | null | undefined,
  verified: string | null,
): string | undefined {
  if (!needsVerification(running, verified)) return undefined;
  if (!verified) {
    return `OpenCode ${running ?? "unknown"} is not verified: compatibility.json records no verified OpenCode runtime version.`;
  }
  if (!running || !parseStableVersion(running)) {
    return `OpenCode runtime version "${running ?? "unknown"}" is not verified against compatibility.json (verified OpenCode runtime: ${verified}).`;
  }
  return `OpenCode ${running} is not verified: compatibility.json verifies OpenCode ${verified}. A different major or minor version needs verification.`;
}

/** Parses and validates a compatibility registry value, throwing with all validation errors when invalid. */
export function parseCompatibilityRegistry(
  value: unknown,
): CompatibilityRegistry {
  const errors = validateRegistry(value);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return value as CompatibilityRegistry;
}

/** Reads and validates the repository's compatibility registry at runtime. */
export function readCompatibilityRegistry(
  file = fileURLToPath(new URL("../compatibility.json", import.meta.url)),
): CompatibilityRegistry {
  return parseCompatibilityRegistry(JSON.parse(readFileSync(file, "utf8")));
}
