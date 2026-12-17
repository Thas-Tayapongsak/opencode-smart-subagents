import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import {
  capabilityRules,
  CHILD_DENIED_TOOLS,
  childRules,
  isCapability,
} from "../src/capability.ts";
import { readSkill } from "../src/index.ts";
import {
  buildChildPrompt,
  forkTranscript,
  latestError,
  latestReport,
  parseForkTurns,
  type ContextMessage,
} from "../src/messages.ts";
import { parseModelRef } from "../src/options.ts";
import { assistant, user } from "./support/fake-context.ts";

// ---------- model ref ----------

test("parseModelRef keeps slashes in the model ID and reads the variant", () => {
  assert.deepEqual(parseModelRef("cliproxy/antigravity/gemini-3.8-flash#low"), {
    providerID: "cliproxy",
    id: "antigravity/gemini-3.8-flash",
    variant: "low",
  });
  assert.deepEqual(parseModelRef("openai/gpt"), {
    providerID: "openai",
    id: "gpt",
  });
  for (const bad of ["", "noslash", "/model", "provider/", "a/b#c#d"])
    assert.equal(parseModelRef(bad), undefined, bad);
});

// ---------- capability ----------

test("capability modes deny only what they remove", () => {
  const actions = (mode: Parameters<typeof capabilityRules>[0]) =>
    capabilityRules(mode).map((rule) => `${rule.action}:${rule.effect}`);
  assert.deepEqual(actions("read-only"), ["edit:deny", "shell:deny"]);
  assert.deepEqual(actions("execute"), ["edit:deny"]);
  assert.deepEqual(actions("read-write"), ["shell:deny"]);
  assert.deepEqual(actions("all"), []);
  assert.deepEqual(actions(undefined), []);
  const childActions = childRules("read-only").map(
    (rule) => `${rule.action}:${rule.effect}`,
  );
  assert.deepEqual(childActions, [
    ...CHILD_DENIED_TOOLS.map((tool) => `${tool}:deny`),
    "edit:deny",
    "shell:deny",
  ]);
  assert.equal(childRules(undefined).length, CHILD_DENIED_TOOLS.length);
  assert.equal(isCapability("execute"), true);
  assert.equal(isCapability("everything"), false);
});

// ---------- messages ----------

test("parseForkTurns accepts only integers from 0 to 10", () => {
  assert.equal(parseForkTurns(undefined), 0);
  assert.equal(parseForkTurns(0), 0);
  assert.equal(parseForkTurns(10), 10);
  for (const bad of [11, -1, 1.5, Number.NaN, "1", "all", "none", null]) {
    assert.throws(
      () => parseForkTurns(bad),
      /fork_turns must be an integer from 0 to 10\./,
    );
  }
});

test("forkTranscript copies user and finished assistant text for the requested turns", () => {
  const messages = [
    user("first"),
    assistant("one"),
    { type: "synthetic" } as ContextMessage,
    user("second"),
    assistant("two"),
    user("third"),
    assistant("unfinished", false),
  ];
  assert.equal(forkTranscript(messages, 0), undefined);
  const all = forkTranscript(messages, 10)!;
  assert.match(all.text, /<user>\nfirst\n<\/user>/);
  assert.doesNotMatch(all.text, /unfinished|private/);
  assert.equal(all.messages, 5);
  assert.equal(all.characters, all.text.length);
  const recent = forkTranscript(messages, 1)!;
  assert.doesNotMatch(recent.text, /first/);
  assert.match(recent.text, /second[\s\S]*two[\s\S]*third/);
  assert.equal(recent.messages, 3);
  assert.match(
    forkTranscript(messages, 2)!.text,
    /first[\s\S]*second[\s\S]*two[\s\S]*third/,
  );
});

test("forkTranscript keeps a trailing user message outside the turn count and handles edge cases", () => {
  const cases = [
    {
      name: "confirmation keeps the preceding exchange for one turn",
      messages: [user("plan this"), assistant("the plan"), user("yes")],
      turns: 1,
      expected:
        /^<user>\nplan this\n<\/user>\n<assistant>\nthe plan\n<\/assistant>\n<user>\nyes\n<\/user>$/,
      count: 3,
    },
    {
      name: "only one user message",
      messages: [user("only")],
      turns: 1,
      expected: /^<user>\nonly\n<\/user>$/,
      count: 1,
    },
    {
      name: "trailing assistant message still counts its user turn",
      messages: [
        user("first"),
        assistant("one"),
        user("second"),
        assistant("two"),
      ],
      turns: 1,
      expected: /^<user>\nsecond\n<\/user>\n<assistant>\ntwo\n<\/assistant>$/,
      count: 2,
    },
    {
      name: "turns larger than history keep everything",
      messages: [user("first"), assistant("one"), user("second")],
      turns: 10,
      expected:
        /^<user>\nfirst\n<\/user>\n<assistant>\none\n<\/assistant>\n<user>\nsecond\n<\/user>$/,
      count: 3,
    },
  ];
  for (const item of cases) {
    const transcript = forkTranscript(item.messages, item.turns)!;
    assert.match(transcript.text, item.expected, item.name);
    assert.equal(transcript.messages, item.count, item.name);
    assert.equal(transcript.characters, transcript.text.length, item.name);
  }
});

test("forkTranscript treats a trailing user message as complete after a completed assistant message with no text", () => {
  const messages: ContextMessage[] = [
    user("first"),
    assistant("first answer"),
    user("second"),
    {
      type: "assistant",
      time: { completed: 1 },
      content: [{ type: "reasoning", text: "private" }, { type: "tool" }],
    },
  ];
  const transcript = forkTranscript(messages, 1)!;
  assert.equal(transcript.text, "<user>\nsecond\n</user>");
  assert.equal(transcript.messages, 1);
  assert.equal(transcript.characters, transcript.text.length);
});

test("forkTranscript copies a large entry in full without truncation", () => {
  const huge = "start-" + "x".repeat(25_000) + "-tail-marker";
  const transcript = forkTranscript([user("earlier"), assistant(huge)], 1)!;
  assert.ok(transcript.text.includes(huge));
  assert.doesNotMatch(transcript.text, /truncated/);
  assert.equal(transcript.messages, 2);
  assert.equal(transcript.characters, transcript.text.length);
  assert.ok(transcript.characters > 20_000);
});

test("latestReport and latestError read the newest assistant message", () => {
  assert.equal(
    latestReport([
      assistant("old"),
      user("again"),
      assistant("new"),
      assistant("streaming", false),
    ]),
    "new",
  );
  assert.equal(latestReport([user("only")]), undefined);
  assert.equal(
    latestError([
      assistant("partial", true, {
        message: "Step interrupted",
        type: "aborted",
      }),
    ]),
    "Step interrupted",
  );
  assert.equal(
    latestError([assistant("failed", true, { type: "x" }), assistant("ok")]),
    undefined,
  );
});

test("buildChildPrompt adds the copied conversation only when there is one", () => {
  assert.equal(buildChildPrompt({ prefix: "P", task: "T" }), "P\nT");
  assert.equal(
    buildChildPrompt({
      prefix: "P",
      task: "T",
      transcript: "<user>\nhi\n</user>",
    }),
    "P\n\n<parent_conversation>\n<user>\nhi\n</user>\n</parent_conversation>\n\nTask:\nT",
  );
});

// ---------- skill ----------

test("readSkill loads the bundled skill without its frontmatter", () => {
  const skill = readSkill("../skills/smart-subagents/SKILL.md");
  assert.equal(skill.id, "smart-subagents");
  assert.match(skill.description ?? "", /^Use only when/);
  assert.match(skill.content, /^# Smart subagents/);
  assert.ok(path.isAbsolute(skill.path));
});
