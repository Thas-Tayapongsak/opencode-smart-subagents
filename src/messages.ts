import {
  CHILD_TASK_MARKER,
  PARENT_CONVERSATION_END,
  PARENT_CONVERSATION_START,
} from "./prompt.ts";

/** The stored-message fields the plugin reads from `session.context`. */
export type ContextMessage =
  | { type: "user"; text: string }
  | {
      type: "assistant";
      time: { completed?: number };
      content: ReadonlyArray<{ type: string; text?: string }>;
      error?: unknown;
    }
  | { type: string };

export const MAX_FORK_TURNS = 10;

export function parseForkTurns(value: unknown): number {
  if (value === undefined) return 0;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_FORK_TURNS
  ) {
    throw new Error(
      `fork_turns must be an integer from 0 to ${MAX_FORK_TURNS}.`,
    );
  }
  return value;
}

const isUser = (
  message: ContextMessage,
): message is Extract<ContextMessage, { type: "user" }> =>
  message.type === "user" &&
  typeof (message as { text?: unknown }).text === "string";

const isAssistant = (
  message: ContextMessage,
): message is Extract<
  ContextMessage,
  { type: "assistant"; content: unknown }
> =>
  message.type === "assistant" &&
  Array.isArray((message as { content?: unknown }).content);

/** The text parts of an assistant message, joined; reasoning and tool calls are left out. */
export function assistantText(message: ContextMessage): string {
  if (!isAssistant(message)) return "";
  return message.content
    .filter(
      (part) =>
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.length > 0,
    )
    .map((part) => part.text)
    .join("\n\n");
}

/** The newest completed assistant message with text, which is a child's report. */
export function latestReport(
  messages: readonly ContextMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!isAssistant(message) || message.time.completed === undefined) continue;
    const text = assistantText(message);
    if (text) return text;
  }
  return undefined;
}

/** The error on the newest assistant message, when the last run failed. */
export function latestError(
  messages: readonly ContextMessage[],
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!isAssistant(message)) continue;
    const error = message.error as
      { message?: unknown; data?: { message?: unknown } } | undefined;
    if (!error) return undefined;
    const text = error.message ?? error.data?.message;
    return typeof text === "string" && text ? text : JSON.stringify(error);
  }
  return undefined;
}

type TranscriptLine = { role: "user" | "assistant"; text: string };

const renderLine = (line: TranscriptLine) =>
  `<${line.role}>\n${line.text}\n</${line.role}>`;

export interface ForkTranscript {
  text: string;
  messages: number;
  characters: number;
}

/**
 * A transcript of user messages and completed assistant text for a new child. Tool calls, tool results, reasoning,
 * and the parent's unfinished turn are left out, so the child inherits the conversation text without an unfinished
 * protocol exchange.
 */
export function forkTranscript(
  messages: readonly ContextMessage[],
  turns: number,
): ForkTranscript | undefined {
  if (turns === 0) return undefined;
  const lines: TranscriptLine[] = [];
  let pending = false;
  for (const message of messages) {
    if (isUser(message)) {
      if (message.text.trim()) {
        lines.push({ role: "user", text: message.text.trim() });
        pending = true;
      }
    } else if (isAssistant(message) && message.time.completed !== undefined) {
      pending = false;
      const text = assistantText(message).trim();
      if (text) lines.push({ role: "assistant", text });
    }
  }
  // A trailing user message is the pending request, so keep it without consuming the turn budget.
  let seen = 0;
  let start = pending ? lines.length - 1 : lines.length;
  for (
    let index = pending ? lines.length - 2 : lines.length - 1;
    index >= 0;
    index--
  ) {
    if (lines[index]!.role !== "user") continue;
    start = index;
    if (++seen >= turns) break;
  }
  const kept = lines.slice(start);
  if (kept.length === 0) return undefined;
  const text = kept.map(renderLine).join("\n");
  return { text, messages: kept.length, characters: text.length };
}

/** The first prompt of a new child: the spawn notice, any copied conversation, then the task. */
export function buildChildPrompt(input: {
  prefix: string;
  task: string;
  transcript?: string;
}) {
  if (!input.transcript) return `${input.prefix}\n${input.task}`;
  return `${input.prefix}\n\n${PARENT_CONVERSATION_START}\n${input.transcript}\n${PARENT_CONVERSATION_END}\n\n${CHILD_TASK_MARKER}\n${input.task}`;
}
