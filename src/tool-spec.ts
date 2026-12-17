import { CAPABILITIES, isCapability, type Capability } from "./capability.ts";
import { isRecord } from "./compatibility.ts";
import { MAX_FORK_TURNS, parseForkTurns } from "./messages.ts";
import * as text from "./prompt.ts";

export const stringField = (description: string) =>
  ({ type: "string", description }) as const;
const ISOLATIONS = ["none", "worktree"] as const;

export const spawnFields = {
  agent: stringField(text.PARAM.agent),
  description: stringField(text.PARAM.description),
  prompt: stringField(text.PARAM.prompt),
  model: stringField(text.PARAM.model),
  fork_turns: {
    type: "integer",
    minimum: 0,
    maximum: MAX_FORK_TURNS,
    description: text.PARAM.forkTurns,
  },
  isolation: {
    type: "string",
    enum: ISOLATIONS,
    description: text.PARAM.isolation,
  },
  capability: {
    type: "string",
    enum: CAPABILITIES,
    description: text.PARAM.capability,
  },
} as const;

export interface SpawnSpec {
  agent: string;
  description: string;
  prompt: string;
  model?: string;
  fork_turns: number;
  isolation?: (typeof ISOLATIONS)[number];
  capability?: Capability;
}

export const optionalString = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export function readSpec(value: unknown): SpawnSpec {
  if (!isRecord(value))
    throw new Error("Each subagent needs agent, description, and prompt.");
  const agent = optionalString(value.agent);
  const description = optionalString(value.description);
  const prompt = typeof value.prompt === "string" ? value.prompt : undefined;
  if (!agent || !description || !prompt?.trim())
    throw new Error("Each subagent needs agent, description, and prompt.");
  const rawIsolation = optionalString(value.isolation);
  if (rawIsolation && rawIsolation !== "none" && rawIsolation !== "worktree")
    throw new Error('isolation must be "none" or "worktree".');
  const isolation =
    rawIsolation === "none" || rawIsolation === "worktree"
      ? rawIsolation
      : undefined;
  const rawCapability = optionalString(value.capability);
  if (rawCapability && !isCapability(rawCapability))
    throw new Error(`capability must be one of ${CAPABILITIES.join(", ")}.`);
  const capability = isCapability(rawCapability) ? rawCapability : undefined;
  return {
    agent,
    description,
    prompt,
    model: optionalString(value.model),
    fork_turns: parseForkTurns(value.fork_turns),
    isolation,
    capability,
  };
}
