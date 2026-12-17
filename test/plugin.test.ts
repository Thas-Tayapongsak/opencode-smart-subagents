import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { capabilityRules, CHILD_DENIED_TOOLS, childRules, isCapability } from "../src/capability.ts";
import { load, outcome, recordStatusCheck, state, watch, type ChildRecord, type Ctx } from "../src/coordinator.ts";
import plugin, { readSkill } from "../src/index.ts";
import { buildChildPrompt, forkTranscript, latestError, latestReport, parseForkTurns, type ContextMessage } from "../src/messages.ts";
import { parseModelRef, readSettings } from "../src/options.ts";
import {
  ACTIVE_CHILDREN_REMINDER,
  backgroundStarted,
  BATCH_DESCRIPTION,
  CHILD_SYSTEM_NOTE,
  CHILD_TOOLS,
  PARENT_SYSTEM_NOTE,
  PARENT_TOOLS,
  reportMessage,
  SPAWN_CORE,
  STATUS_UNCHANGED_NOTE,
  SUBAGENT_DELTA,
  SUBAGENT_FALLBACK_DESCRIPTION,
  WAIT_FOR_REPORT,
  WAIT_FOR_REPORTS,
  WAITING_CHILDREN_REMINDER,
  withSubagentDelta,
} from "../src/prompt.ts";
import { cleanRepoRoot, deleteWorktreeBranch, describeWorktree, inspectWorktree, integrateWorktree, patchWorktree, worktreeChangedFiles } from "../src/worktree.ts";

// ---------- helpers ----------

const user = (text: string): ContextMessage => ({ type: "user", text });
const assistant = (text: string, completed = true, error?: unknown): ContextMessage =>
  ({ type: "assistant", time: completed ? { completed: 1 } : {}, content: [{ type: "reasoning", text: "private" }, { type: "text", text }], ...(error ? { error } : {}) }) as ContextMessage;

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
async function until(check: () => boolean, label: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${label}`);
}

function resetState() {
  const shared = state();
  shared.records.clear();
  shared.watching.clear();
  shared.delivering.clear();
  shared.statusSnapshots.clear();
  shared.contexts.clear();
  shared.seenEvents.clear();
  shared.loading = undefined;
  shared.delivery = "steer";
}

interface FakeSession {
  id: string;
  parentID?: string;
  agent?: string;
  title?: string;
  outcome?: "succeeded" | "failed" | "interrupted";
  messages: ContextMessage[];
  location: string;
}

/** An in-memory stand-in for the parts of the plugin context the plugin uses. */
function fakeContext() {
  const sessions = new Map<string, FakeSession>();
  const storage = new Map<string, unknown>();
  const synthetic: { sessionID: string; text: string; metadata?: Record<string, unknown>; resume?: boolean }[] = [];
  const prompts: { sessionID: string; text: string; delivery?: string }[] = [];
  const waiters = new Map<string, Array<() => void>>();
  const busy = new Set<string>();
  const tools: any[] = [];
  const hooks: Record<string, (event: any) => unknown> = {};
  const skills: any[] = [];
  const permissionAssertions: any[] = [];
  const worktreeCreates: any[] = [];
  let onPermission: (input: any) => void | Promise<void> = () => undefined;
  let created = 0;
  let failSynthetic = false;
  /** What a child does when prompted; defaults to replying with a report. */
  let onPrompt: (session: FakeSession, text: string) => void | Promise<unknown> = (session) => {
    session.messages.push(assistant(`report from ${session.id}`));
    session.outcome = "succeeded";
  };

  const finish = (id: string) => {
    busy.delete(id);
    for (const resolve of waiters.get(id) ?? []) resolve();
    waiters.delete(id);
  };

  const ctx = {
    app: { name: "opencode", version: "0.0.0", channel: "local" },
    options: {},
    location: { directory: "/repo" },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, value),
      remove: async (key: string) => void storage.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (!session) throw new Error(`no session ${sessionID}`);
        return {
          id: session.id,
          parentID: session.parentID,
          agent: session.agent,
          title: session.title,
          outcome: session.outcome,
          projectID: "project",
          model: { providerID: "p", id: "parent-model" },
          time: { created: 1, updated: 1 },
          location: { directory: session.location },
        };
      },
      context: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID)!.messages,
      create: async (input: { parentID: string; title: string; agent: string }) => {
        const id = `ses_child${++created}`;
        sessions.set(id, { id, parentID: input.parentID, agent: input.agent, title: input.title, messages: [], location: "/repo" });
        return { id };
      },
      prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
        prompts.push(input);
        const session = sessions.get(input.sessionID)!;
        session.messages.push(user(input.text));
        busy.add(session.id);
        // The run ends only after the child's own work, including any tool calls it makes, has finished.
        setTimeout(async () => {
          await onPrompt(session, input.text);
          if (busy.has(session.id)) finish(session.id);
        }, 5);
        return {};
      },
      wait: ({ sessionID }: { sessionID: string }) =>
        new Promise<void>((resolve) => {
          if (!busy.has(sessionID)) return resolve();
          waiters.set(sessionID, [...(waiters.get(sessionID) ?? []), resolve]);
        }),
      synthetic: async (input: { sessionID: string; text: string; metadata?: Record<string, unknown>; resume?: boolean }) => {
        if (failSynthetic) throw new Error("server shutting down");
        synthetic.push(input);
        return {};
      },
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (session) session.outcome = "interrupted";
        finish(sessionID);
        return { interrupted: true };
      },
      switchAgent: async () => undefined,
      switchModel: async () => undefined,
      move: async () => undefined,
      remove: async () => undefined,
      hook: async (name: string, callback: (event: any) => unknown) => {
        hooks[name] = callback;
        return { dispose: async () => undefined };
      },
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) =>
        agentID === "build" ? { data: { id: "build", mode: "primary" } } : agentID === "missing" ? Promise.reject(new Error("missing")) : { data: { id: agentID, mode: "subagent" } },
    },
    model: { list: async () => ({ data: [{ providerID: "p", id: "cheap", variants: [{ id: "low" }] }] }) },
    permission: {
      assert: async (input: any) => {
        permissionAssertions.push(input);
        await onPermission(input);
      },
    },
    tool: {
      transform: async (callback: (editor: any) => void) =>
        callback({
          list: () => tools,
          get: (id: string) => tools.find((tool) => tool.name === id),
          add: (tool: any) => tools.push(tool),
          update: (id: string, update: (tool: any) => void) => {
            const tool = tools.find((candidate) => candidate.name === id);
            if (tool) update(tool);
          },
          remove: (id: string) => {
            const index = tools.findIndex((candidate) => candidate.name === id);
            if (index >= 0) tools.splice(index, 1);
          },
        }),
    },
    skill: { transform: async (callback: (editor: any) => void) => callback({ add: (skill: any) => skills.push(skill) }) },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    worktree: {
      create: async (input: any) => {
        worktreeCreates.push(input);
        return { directory: "/wt" };
      },
      remove: async () => undefined,
    },
  };

  return {
    ctx: ctx as unknown as Ctx,
    sessions,
    storage,
    synthetic,
    prompts,
    tools,
    hooks,
    skills,
    permissionAssertions,
    worktreeCreates,
    busy,
    finish,
    addSession(session: Partial<FakeSession> & { id: string }) {
      sessions.set(session.id, { messages: [], location: "/repo", ...session });
    },
    setOnPrompt(handler: typeof onPrompt) {
      onPrompt = handler;
    },
    setPermission(handler: (input: any) => void | Promise<void>) {
      onPermission = handler;
    },
    setFailSynthetic(value: boolean) {
      failSynthetic = value;
    },
  };
}

const toolContext = (sessionID: string) => ({
  sessionID,
  agent: "build",
  messageID: "msg_1",
  id: "call_1",
  signal: new AbortController().signal,
  progress: async () => undefined,
});

async function setupPlugin(fake: ReturnType<typeof fakeContext>, options: Record<string, unknown> = {}) {
  (fake.ctx as unknown as { options: unknown }).options = options;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    const cleanup = await plugin.setup(fake.ctx);
    const tool = (name: string) => fake.tools.find((candidate) => candidate.name === name)!;
    return { cleanup, tool, warnings };
  } finally {
    console.warn = originalWarn;
  }
}

// ---------- options ----------

test("readSettings uses defaults and reports invalid values", () => {
  const warnings: string[] = [];
  assert.deepEqual(readSettings(undefined, (message) => warnings.push(message)), { resultDelivery: "steer" });
  assert.deepEqual(readSettings({ resultDelivery: "queue" }, (message) => warnings.push(message)), { resultDelivery: "queue" });
  assert.equal(warnings.length, 0);
  const settings = readSettings({ resultDelivery: "later" }, (message) => warnings.push(message));
  assert.deepEqual(settings, { resultDelivery: "steer" });
  assert.equal(warnings.length, 1);
});

test("parseModelRef keeps slashes in the model ID and reads the variant", () => {
  assert.deepEqual(parseModelRef("cliproxy/antigravity/gemini-3.8-flash#low"), { providerID: "cliproxy", id: "antigravity/gemini-3.8-flash", variant: "low" });
  assert.deepEqual(parseModelRef("openai/gpt"), { providerID: "openai", id: "gpt" });
  for (const bad of ["", "noslash", "/model", "provider/", "a/b#c#d"]) assert.equal(parseModelRef(bad), undefined, bad);
});

// ---------- capability ----------

test("capability modes deny only what they remove", () => {
  const actions = (mode: Parameters<typeof capabilityRules>[0]) => capabilityRules(mode).map((rule) => `${rule.action}:${rule.effect}`);
  assert.deepEqual(actions("read-only"), ["edit:deny", "shell:deny"]);
  assert.deepEqual(actions("execute"), ["edit:deny"]);
  assert.deepEqual(actions("read-write"), ["shell:deny"]);
  assert.deepEqual(actions("all"), []);
  assert.deepEqual(actions(undefined), []);
  const childActions = childRules("read-only").map((rule) => `${rule.action}:${rule.effect}`);
  assert.deepEqual(childActions, [...CHILD_DENIED_TOOLS.map((tool) => `${tool}:deny`), "edit:deny", "shell:deny"]);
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
    assert.throws(() => parseForkTurns(bad), /fork_turns must be an integer from 0 to 10\./);
  }
});

test("forkTranscript copies user and finished assistant text for the requested turns", () => {
  const messages = [user("first"), assistant("one"), { type: "synthetic" } as ContextMessage, user("second"), assistant("two"), user("third"), assistant("unfinished", false)];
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
  assert.match(forkTranscript(messages, 2)!.text, /first[\s\S]*second[\s\S]*two[\s\S]*third/);
});

test("forkTranscript keeps a trailing user message outside the turn count and handles edge cases", () => {
  const cases = [
    {
      name: "confirmation keeps the preceding exchange for one turn",
      messages: [user("plan this"), assistant("the plan"), user("yes")],
      turns: 1,
      expected: /^<user>\nplan this\n<\/user>\n<assistant>\nthe plan\n<\/assistant>\n<user>\nyes\n<\/user>$/,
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
      messages: [user("first"), assistant("one"), user("second"), assistant("two")],
      turns: 1,
      expected: /^<user>\nsecond\n<\/user>\n<assistant>\ntwo\n<\/assistant>$/,
      count: 2,
    },
    {
      name: "turns larger than history keep everything",
      messages: [user("first"), assistant("one"), user("second")],
      turns: 10,
      expected: /^<user>\nfirst\n<\/user>\n<assistant>\none\n<\/assistant>\n<user>\nsecond\n<\/user>$/,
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
      content: [
        { type: "reasoning", text: "private" },
        { type: "tool" },
      ],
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
  assert.equal(latestReport([assistant("old"), user("again"), assistant("new"), assistant("streaming", false)]), "new");
  assert.equal(latestReport([user("only")]), undefined);
  assert.equal(latestError([assistant("partial", true, { message: "Step interrupted", type: "aborted" })]), "Step interrupted");
  assert.equal(latestError([assistant("failed", true, { type: "x" }), assistant("ok")]), undefined);
});

test("buildChildPrompt adds the copied conversation only when there is one", () => {
  assert.equal(buildChildPrompt({ prefix: "P", task: "T" }), "P\nT");
  assert.equal(buildChildPrompt({ prefix: "P", task: "T", transcript: "<user>\nhi\n</user>" }), "P\n\n<parent_conversation>\n<user>\nhi\n</user>\n</parent_conversation>\n\nTask:\nT");
});

// ---------- skill ----------

test("readSkill loads the bundled skill without its frontmatter", () => {
  const skill = readSkill("../skills/smart-subagents/SKILL.md");
  assert.equal(skill.id, "smart-subagents");
  assert.match(skill.description ?? "", /^Use only when/);
  assert.match(skill.content, /^# Smart subagents/);
  assert.ok(path.isAbsolute(skill.path));
});

// ---------- coordinator ----------

const record = (id: string, extra: Partial<ChildRecord> = {}): ChildRecord => ({
  id,
  parentID: "ses_parent",
  agent: "general",
  description: "task",
  status: "running",
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

test("outcome treats an aborted newest message as cancelled even when the session outcome is stale", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_a", outcome: "succeeded", messages: [assistant("half", true, { type: "aborted", message: "Step interrupted" })] });
  assert.equal((await outcome(fake.ctx, record("ses_a"))).state, "cancelled");
  fake.addSession({ id: "ses_b", outcome: "failed", messages: [assistant("", true, { message: "rate limited" })] });
  assert.deepEqual(await outcome(fake.ctx, record("ses_b")), { state: "error", text: "rate limited" });
  fake.addSession({ id: "ses_c", outcome: "succeeded", messages: [assistant("all done")] });
  assert.deepEqual(await outcome(fake.ctx, record("ses_c")), { state: "completed", text: "all done" });
});

test("status snapshots are bounded to 1000 parents", () => {
  resetState();
  for (let index = 0; index <= 1_000; index++) recordStatusCheck(`ses_parent_${index}`);
  const snapshots = state().statusSnapshots;
  assert.equal(snapshots.size, 1_000);
  assert.equal(snapshots.has("ses_parent_0"), false, "the oldest snapshot is evicted");
  assert.equal(snapshots.has("ses_parent_1000"), true, "the newest snapshot is kept");
});

test("a watcher delivers the report and saves the status only after delivery", async () => {
  resetState();
  const fake = fakeContext();
  state().contexts.add(fake.ctx);
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_kid", parentID: "ses_parent", outcome: "succeeded", messages: [assistant("result text")] });
  state().records.set("ses_kid", record("ses_kid"));

  fake.setFailSynthetic(true);
  watch(fake.ctx, "ses_kid");
  await until(() => !state().watching.has("ses_kid"), "failed watcher");
  assert.equal(state().records.get("ses_kid")!.status, "running", "a failed send keeps the child running");

  fake.setFailSynthetic(false);
  watch(fake.ctx, "ses_kid");
  await until(() => fake.synthetic.length === 1, "delivery");
  const sent = fake.synthetic[0]!;
  assert.equal(sent.sessionID, "ses_parent");
  assert.deepEqual(sent.metadata, { source: "subagent", childID: "ses_kid", agent: "general", state: "completed" });
  assert.match(sent.text, /<subagent sessionID="ses_kid" state="completed" description="task">\nresult text\n<\/subagent>/);
  await until(() => state().records.get("ses_kid")!.status === "completed", "saved status");
  assert.equal((fake.storage.get("child/ses_kid") as ChildRecord).status, "completed");
});

test("a waiting child reports nothing when its turn ends", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_kid", parentID: "ses_parent", messages: [assistant("asked")] });
  state().records.set("ses_kid", record("ses_kid", { status: "waiting", question: "which?" }));
  watch(fake.ctx, "ses_kid");
  await until(() => !state().watching.has("ses_kid"), "watcher");
  assert.equal(fake.synthetic.length, 0);
});

test("load resumes watching stored children that were running", async () => {
  resetState();
  const fake = fakeContext();
  state().contexts.add(fake.ctx);
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_old", parentID: "ses_parent", outcome: "interrupted", messages: [assistant("partial", true, { type: "aborted", message: "Step interrupted" })] });
  fake.storage.set("child/ses_old", record("ses_old"));
  fake.storage.set("child/ses_done", record("ses_done", { status: "completed" }));
  await load(fake.ctx);
  await until(() => fake.synthetic.length === 1, "recovered delivery");
  assert.equal(fake.synthetic[0]!.metadata?.state, "cancelled");
  assert.equal(state().records.size, 2);
});

// ---------- plugin ----------

test("setup warns once when the running OpenCode version is unverified and still registers tools", async () => {
  resetState();
  const fake = fakeContext();
  const { cleanup, warnings } = await setupPlugin(fake);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /\[opencode-smart-subagents\] OpenCode 0\.0\.0 is not verified/);
  assert.ok(fake.tools.length > 0);
  if (typeof cleanup === "function") await cleanup();
});

test("setup registers the tools and skill, and the context hook splits parent and child tools", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_kid", parentID: "ses_parent" });
  const { cleanup } = await setupPlugin(fake);
  assert.deepEqual(fake.tools.map((tool) => tool.name).sort(), [...PARENT_TOOLS, ...CHILD_TOOLS].sort());
  assert.ok(fake.tools.every((tool) => tool.options?.codemode === false));
  assert.deepEqual(fake.skills.map((skill) => skill.id), ["smart-subagents"]);

  const event = (sessionID: string) => ({
    sessionID,
    system: [] as { type: string; text: string }[],
    tools: Object.fromEntries([...PARENT_TOOLS, ...CHILD_TOOLS, "read"].map((name) => [name, { description: "", input: {} }])),
  });
  const parent = event("ses_parent");
  await fake.hooks.context!(parent);
  assert.deepEqual(Object.keys(parent.tools).sort(), [...PARENT_TOOLS, "read"].sort());
  assert.deepEqual(parent.system, [{ type: "text", text: PARENT_SYSTEM_NOTE }]);

  const child = event("ses_kid");
  await fake.hooks.context!(child);
  assert.deepEqual(Object.keys(child.tools), ["read"], "a child the plugin did not start gets neither tool set");
  assert.deepEqual(child.system, []);

  fake.addSession({ id: "ses_tracked", parentID: "ses_parent" });
  state().records.set("ses_tracked", { id: "ses_tracked", parentID: "ses_parent", agent: "general", description: "d", status: "running", createdAt: 1, updatedAt: 1 });
  const tracked = event("ses_tracked");
  await fake.hooks.context!(tracked);
  assert.deepEqual(Object.keys(tracked.tools).sort(), [...CHILD_TOOLS, "read"].sort());
  assert.deepEqual(tracked.system, [{ type: "text", text: CHILD_SYSTEM_NOTE }]);
  if (typeof cleanup === "function") await cleanup();
});

test("setup replaces the host subagent schema and execute while preserving its description and namespace", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const hostDescription = "Host subagent description.";
  const hostInput = {
    fields: {
      agent: { type: "string" },
      description: { type: "string" },
      prompt: { type: "string" },
      model: { type: "string" },
      sessionID: { type: "string" },
    },
  };
  fake.tools.push({
    name: "subagent",
    description: hostDescription,
    input: hostInput,
    output: { type: "object", description: "Host output schema" },
    execute: async () => ({ content: "host execute" }),
    options: { codemode: true, namespace: "host", pinned: true },
  });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    const subagent = tool("subagent");
    assert.equal(subagent, fake.tools.find((candidate) => candidate.name === "subagent"));
    assert.equal(subagent.description, withSubagentDelta(hostDescription));
    assert.equal("output" in subagent, false);
    assert.equal(subagent.input.type, "object");
    for (const field of ["agent", "description", "prompt", "model", "sessionID", "fork_turns", "isolation", "capability"]) {
      assert.ok(field in subagent.input.properties, field);
    }
    assert.deepEqual(subagent.input.required, ["agent", "description", "prompt"]);
    assert.equal(subagent.options?.codemode, false);
    assert.equal(subagent.options?.namespace, "host");
    assert.equal("pinned" in (subagent.options ?? {}), false);

    const result = await subagent.execute({ agent: "general", description: "host", prompt: "Work." }, toolContext("ses_parent"));
    assert.deepEqual(result.metadata, { sessionID: "ses_child1", status: "running", fork: { messages: 0, characters: 0 } });
    assert.equal(result.content, backgroundStarted("ses_child1", "general"));
    await until(() => fake.synthetic.length === 1, "report from overridden host tool");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("setup registers the standalone subagent fallback description when no host tool exists", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    const subagent = tool("subagent");
    assert.equal(subagent.description, withSubagentDelta(SUBAGENT_FALLBACK_DESCRIPTION));
    assert.ok(subagent.description.startsWith(SUBAGENT_FALLBACK_DESCRIPTION));
    assert.ok(subagent.description.endsWith(SUBAGENT_DELTA));
    assert.ok("fork_turns" in subagent.input.properties);
    const result = await subagent.execute({ agent: "general", description: "fallback", prompt: "Do." }, toolContext("ses_parent"));
    assert.deepEqual(result.metadata, { sessionID: "ses_child1", status: "running", fork: { messages: 0, characters: 0 } });
    await until(() => fake.synthetic.length === 1, "report from fallback tool");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("setup does not duplicate the plugin delta when a host subagent description already contains it", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const initial = withSubagentDelta("Host subagent description.");
  fake.tools.push({
    name: "subagent",
    description: initial,
    input: { type: "object", properties: {}, required: [] },
    execute: async () => ({ content: "host execute" }),
  });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    assert.equal(withSubagentDelta(initial), initial);
    assert.equal(tool("subagent").description, initial);
    assert.equal(tool("subagent").description.split(SUBAGENT_DELTA).length, 2);
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent_batch composes its description from shared spawn rules without the subagent delta", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    const batch = tool("subagent_batch");
    assert.equal(batch.description, BATCH_DESCRIPTION);
    assert.ok(batch.description.includes(SPAWN_CORE));
    assert.equal(batch.description.includes(SUBAGENT_DELTA), false);
    assert.equal(batch.description.includes(SUBAGENT_FALLBACK_DESCRIPTION), false);
    assert.equal("tasks" in batch.input.properties, true);
    assert.equal("sessionID" in batch.input.properties, false);
    assert.deepEqual(batch.input.required, ["tasks"]);
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("a completion report reminds the parent only while other children are active", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
  fake.setOnPrompt(async (session) => {
    await (session.id === "ses_child1" ? firstGate : secondGate);
    session.messages.push(assistant(`report from ${session.id}`));
    session.outcome = "succeeded";
  });
  try {
    const started = await tool("subagent_batch").execute(
      {
        tasks: [
          { agent: "general", description: "first", prompt: "First." },
          { agent: "general", description: "second", prompt: "Second." },
        ],
      },
      toolContext("ses_parent"),
    );
    assert.ok(started.content.includes(WAIT_FOR_REPORTS));

    releaseFirst();
    await until(() => fake.synthetic.length === 1, "first report");
    const first = fake.synthetic[0]!;
    assert.equal(
      first.text,
      reportMessage({ id: "ses_child1", description: "first" }, "completed", "report from ses_child1", { running: true, waiting: false }),
    );
    assert.ok(first.text.includes(ACTIVE_CHILDREN_REMINDER));

    releaseSecond();
    await until(() => fake.synthetic.length === 2, "second report");
    const second = fake.synthetic[1]!;
    assert.equal(
      second.text,
      reportMessage({ id: "ses_child2", description: "second" }, "completed", "report from ses_child2", { running: false, waiting: false }),
    );
    assert.equal(second.text.includes(ACTIVE_CHILDREN_REMINDER), false);
  } finally {
    releaseFirst();
    releaseSecond();
    if (typeof cleanup === "function") await cleanup();
  }
});

test("simultaneous batch completion sends reports with no sibling reminder", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let entered = 0;
  let releaseBoth!: () => void;
  const gate = new Promise<void>((resolve) => (releaseBoth = resolve));
  fake.setOnPrompt(async (session) => {
    entered++;
    await gate;
    session.messages.push(assistant(`report from ${session.id}`));
    session.outcome = "succeeded";
  });
  try {
    await tool("subagent_batch").execute(
      {
        tasks: [
          { agent: "general", description: "first", prompt: "First." },
          { agent: "general", description: "second", prompt: "Second." },
        ],
      },
      toolContext("ses_parent"),
    );
    await until(() => entered === 2, "both children at the gate");
    releaseBoth();
    await until(() => fake.synthetic.length === 2, "both reports");
    for (const { id, description } of [
      { id: "ses_child1", description: "first" },
      { id: "ses_child2", description: "second" },
    ]) {
      const report = fake.synthetic.find((message) => message.metadata?.childID === id);
      assert.ok(report, `report for ${id}`);
      assert.equal(report.text, reportMessage({ id, description }, "completed", `report from ${id}`, { running: false, waiting: false }));
      assert.equal(report.text.includes(ACTIVE_CHILDREN_REMINDER), false);
      assert.equal(report.text.includes(WAITING_CHILDREN_REMINDER), false);
    }
  } finally {
    releaseBoth();
    if (typeof cleanup === "function") await cleanup();
  }
});

test("a running child's report reminds the parent when a sibling is waiting for an answer", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let releaseRunning!: () => void;
  const runningGate = new Promise<void>((resolve) => (releaseRunning = resolve));
  fake.setOnPrompt(async (session, text) => {
    if (text.endsWith("Running.")) {
      await runningGate;
      session.messages.push(assistant("running report"));
      session.outcome = "succeeded";
      return;
    }
    if (text.endsWith("Waiting.")) {
      await tool("ask_parent").execute({ question: "Need input?" }, toolContext(session.id));
    }
  });
  try {
    await tool("subagent_batch").execute(
      {
        tasks: [
          { agent: "general", description: "running", prompt: "Running." },
          { agent: "general", description: "waiting", prompt: "Waiting." },
        ],
      },
      toolContext("ses_parent"),
    );
    await until(
      () => state().records.get("ses_child2")?.status === "waiting" && !fake.busy.has("ses_child2"),
      "second child waiting and idle",
    );
    releaseRunning();
    await until(
      () => fake.synthetic.some((message) => message.metadata?.source === "subagent" && message.metadata?.childID === "ses_child1"),
      "running child report",
    );
    const report = fake.synthetic.find((message) => message.metadata?.source === "subagent" && message.metadata?.childID === "ses_child1")!;
    assert.equal(
      report.text,
      reportMessage({ id: "ses_child1", description: "running" }, "completed", "running report", { running: false, waiting: true }),
    );
    assert.ok(report.text.includes(WAITING_CHILDREN_REMINDER));
    assert.equal(report.text.includes(ACTIVE_CHILDREN_REMINDER), false);
  } finally {
    releaseRunning();
    if (typeof cleanup === "function") await cleanup();
  }
});

test("a subagent reports to its parent as a message, and a child cannot start subagents", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);

  const result = await tool("subagent").execute(
    { agent: "general", description: "look", prompt: "Find it.", capability: "read-only" },
    toolContext("ses_parent"),
  );
  assert.deepEqual(result.metadata, { sessionID: "ses_child1", status: "running", fork: { messages: 0, characters: 0 } });
  assert.equal(result.content, backgroundStarted("ses_child1", "general"));
  assert.ok(result.content.includes(WAIT_FOR_REPORT));
  assert.equal(fake.prompts[0]!.text, "You are a subagent spawned by another session.\nFind it.");
  await until(() => fake.synthetic.length === 1, "report");
  assert.equal(fake.synthetic[0]!.metadata?.childID, "ses_child1");
  assert.equal(fake.synthetic[0]!.metadata?.state, "completed");

  await assert.rejects(
    tool("subagent").execute({ agent: "general", description: "nested", prompt: "x" }, toolContext("ses_child1")),
    /cannot start or manage subagents/,
  );
  await assert.rejects(tool("subagent").execute({ agent: "build", description: "x", prompt: "x" }, toolContext("ses_parent")), /cannot run as a subagent/);
  if (typeof cleanup === "function") await cleanup();
});

test("subagent accepts fork_turns integers from 0 to 10 and reports copied context statistics", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({
    id: "ses_parent",
    messages: [user("first request"), assistant("first answer"), user("next request"), assistant("next answer"), user("yes")],
  });
  const { tool, cleanup } = await setupPlugin(fake);
  const recentText = "<user>\nnext request\n</user>\n<assistant>\nnext answer\n</assistant>\n<user>\nyes\n</user>";
  const fullText =
    "<user>\nfirst request\n</user>\n<assistant>\nfirst answer\n</assistant>\n<user>\nnext request\n</user>\n<assistant>\nnext answer\n</assistant>\n<user>\nyes\n</user>";
  try {
    const one = await tool("subagent").execute({ agent: "general", description: "one", prompt: "Continue.", fork_turns: 1 }, toolContext("ses_parent"));
    assert.deepEqual(one.metadata, { sessionID: "ses_child1", status: "running", fork: { messages: 3, characters: recentText.length } });
    assert.ok(fake.prompts[0]!.text.includes(recentText));
    assert.doesNotMatch(fake.prompts[0]!.text, /first request/);

    const ten = await tool("subagent").execute({ agent: "general", description: "ten", prompt: "Continue.", fork_turns: 10 }, toolContext("ses_parent"));
    assert.deepEqual(ten.metadata, { sessionID: "ses_child2", status: "running", fork: { messages: 5, characters: fullText.length } });
    assert.ok(fake.prompts[1]!.text.includes(fullText));

    const zero = await tool("subagent").execute({ agent: "general", description: "zero", prompt: "Nothing.", fork_turns: 0 }, toolContext("ses_parent"));
    assert.deepEqual(zero.metadata, { sessionID: "ses_child3", status: "running", fork: { messages: 0, characters: 0 } });
    assert.equal(fake.prompts[2]!.text, "You are a subagent spawned by another session.\nNothing.");
    await until(() => fake.synthetic.length === 3, "all fork child reports");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent rejects invalid fork_turns before creating any child or worktree", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    for (const fork_turns of ["1", "all", "none", 11, -1, 1.5] as const) {
      await assert.rejects(
        tool("subagent").execute(
          { agent: "general", description: "bad", prompt: "x", fork_turns, isolation: "worktree" },
          toolContext("ses_parent"),
        ),
        /fork_turns must be an integer from 0 to 10\./,
      );
    }
    assert.equal(fake.sessions.size, 1, "no child session is created");
    assert.equal(fake.prompts.length, 0, "no prompt is sent");
    assert.equal(fake.worktreeCreates.length, 0, "no worktree is created");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("fork_turns with sessionID allows 0 or omitted and rejects positive values for running and idle children", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  fake.setOnPrompt(async (session, text) => {
    await gate;
    if (text !== "Steer.") {
      session.messages.push(assistant("done"));
      session.outcome = "succeeded";
    }
  });
  try {
    await tool("subagent").execute({ agent: "general", description: "work", prompt: "Start." }, toolContext("ses_parent"));
    for (const fork_turns of [1, 10]) {
      await assert.rejects(
        tool("subagent").execute({ agent: "general", description: "work", prompt: "Again.", sessionID: "ses_child1", fork_turns }, toolContext("ses_parent")),
        /fork_turns only applies when starting a new subagent/,
      );
    }
    for (const invalid of [{ isolation: "worktree" }, { capability: "read-only" }] as const) {
      await assert.rejects(
        tool("subagent").execute({ agent: "general", description: "work", prompt: "Again.", sessionID: "ses_child1", ...invalid }, toolContext("ses_parent")),
        /isolation and capability only apply when starting a new subagent/,
      );
    }
    assert.equal(fake.prompts.length, 1, "rejected calls do not steer the running child");
    const steered = await tool("subagent").execute(
      { agent: "general", description: "work", prompt: "Steer.", sessionID: "ses_child1", fork_turns: 0, isolation: "none", capability: "all" },
      toolContext("ses_parent"),
    );
    assert.deepEqual(steered.metadata, { sessionID: "ses_child1", status: "running" });
    assert.equal(fake.prompts.length, 2);

    release();
    await until(() => fake.synthetic.length === 1 && state().records.get("ses_child1")?.status === "completed", "completed child");
    for (const fork_turns of [1, 10]) {
      await assert.rejects(
        tool("subagent").execute({ agent: "general", description: "work", prompt: "Again.", sessionID: "ses_child1", fork_turns }, toolContext("ses_parent")),
        /fork_turns only applies when starting a new subagent/,
      );
    }
    for (const invalid of [{ isolation: "worktree" }, { capability: "read-only" }] as const) {
      await assert.rejects(
        tool("subagent").execute({ agent: "general", description: "work", prompt: "Again.", sessionID: "ses_child1", ...invalid }, toolContext("ses_parent")),
        /isolation and capability only apply when starting a new subagent/,
      );
    }
    assert.equal(fake.prompts.length, 2, "rejected idle calls do not prompt the child");
    const continued = await tool("subagent").execute({ agent: "general", description: "work", prompt: "Next.", sessionID: "ses_child1" }, toolContext("ses_parent"));
    assert.deepEqual(continued.metadata, { sessionID: "ses_child1", status: "running" });
    assert.equal("fork" in continued.metadata, false, "continued children have no fork stats");
    assert.equal(fake.prompts.length, 3);
    await until(() => fake.synthetic.length === 2, "report after continuing the child");
  } finally {
    release();
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent with a running child's sessionID steers it, and the child still sends one report", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  fake.setOnPrompt(async (session, text) => {
    await gate;
    if (!text.startsWith("Also")) {
      session.messages.push(assistant(`report covering ${session.messages.filter((m) => m.type === "user").length} prompts`));
      session.outcome = "succeeded";
    }
  });

  await tool("subagent").execute({ agent: "general", description: "work", prompt: "Start." }, toolContext("ses_parent"));
  const steered = await tool("subagent").execute({ agent: "general", description: "work", prompt: "Also check docs.", sessionID: "ses_child1" }, toolContext("ses_parent"));
  assert.match(steered.content, /^Steered subagent ses_child1/);
  assert.deepEqual(steered.metadata, { sessionID: "ses_child1", status: "running" });
  assert.equal(fake.prompts.at(-1)!.delivery, "steer");
  await assert.rejects(
    tool("subagent").execute({ agent: "explore", description: "work", prompt: "x", sessionID: "ses_child1" }, toolContext("ses_parent")),
    /Wait for its report before switching/,
  );

  release();
  await until(() => fake.synthetic.length === 1, "report");
  await tick();
  assert.equal(fake.synthetic.length, 1);
  assert.match(fake.synthetic[0]!.text, /report covering 2 prompts/);
  if (typeof cleanup === "function") await cleanup();
});

test("subagent returns immediately and delivers reports and questions as messages later", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fake.setOnPrompt(async (session) => {
      await gate;
      session.messages.push(assistant("report ready"));
      session.outcome = "succeeded";
    });
    const started = await tool("subagent").execute({ agent: "general", description: "quick", prompt: "Answer." }, toolContext("ses_parent"));
    assert.deepEqual(started.metadata, { sessionID: "ses_child1", status: "running", fork: { messages: 0, characters: 0 } });
    assert.match(started.content, /^Started subagent ses_child1 \(general\)\./);
    assert.equal(fake.synthetic.length, 0, "the call returns before the report arrives");
    release();
    await until(() => fake.synthetic.length === 1, "report message");
    const report = fake.synthetic[0]!;
    assert.equal(report.sessionID, "ses_parent");
    assert.equal(report.metadata?.childID, "ses_child1");
    assert.equal(report.metadata?.state, "completed");
    assert.match(report.text, /<subagent sessionID="ses_child1" state="completed"[^>]*>\nreport ready\n<\/subagent>/);

    fake.setOnPrompt(async (session, text) => {
      if (text.endsWith("Ask first.")) {
        await tool("ask_parent").execute({ question: "Which name?" }, toolContext(session.id));
        return;
      }
      if (text === "kiwi") {
        session.messages.push(assistant("named kiwi"));
        session.outcome = "succeeded";
      }
    });
    const asked = await tool("subagent").execute({ agent: "general", description: "ask", prompt: "Ask first." }, toolContext("ses_parent"));
    assert.deepEqual(asked.metadata, { sessionID: "ses_child2", status: "running", fork: { messages: 0, characters: 0 } });
    assert.doesNotMatch(asked.content, /Which name\?/, "the call returns before the question arrives");
    await until(() => fake.synthetic.length === 2, "question message");
    const question = fake.synthetic[1]!;
    assert.equal(question.sessionID, "ses_parent");
    assert.deepEqual(question.metadata, { source: "subagent-question", childID: "ses_child2" });
    assert.match(question.text, /^<subagent_question sessionID="ses_child2" description="ask">\nWhich name\?\n<\/subagent_question>/);
    assert.equal(state().records.get("ses_child2")?.status, "waiting");
    assert.equal(state().records.get("ses_child2")?.question, "Which name?");

    const answered = await tool("subagent_message").execute({ sessionID: "ses_child2", message: "kiwi" }, toolContext("ses_parent"));
    assert.match(answered.content, /^Answered subagent ses_child2/);
    await until(() => fake.synthetic.length === 3, "report after the answer");
    const resumed = fake.synthetic[2]!;
    assert.equal(resumed.metadata?.childID, "ses_child2");
    assert.equal(resumed.metadata?.state, "completed");
    assert.match(resumed.text, /named kiwi/);
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent_message checks agent permission before steering the child", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    state().records.set("ses_child1", record("ses_child1", { status: "waiting", question: "Which?" }));
    const denied = Object.assign(new Error("subagent permission denied"), { type: "permission_denied" });
    fake.setPermission((request) => {
      if (request.action === "subagent" && request.resources?.includes("general")) throw denied;
    });
    await assert.rejects(tool("subagent_message").execute({ sessionID: "ses_child1", message: "Answer." }, toolContext("ses_parent")), (error: unknown) => {
      assert.equal(error, denied);
      return true;
    });
    assert.equal(fake.prompts.length, 0, "no prompt is sent when the agent permission is denied");
    assert.equal(state().records.get("ses_child1")?.status, "waiting", "the child stays waiting");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent_stop interrupts running and waiting children", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let releaseRunning!: () => void;
  const runningGate = new Promise<void>((resolve) => (releaseRunning = resolve));
  let releaseWaiting!: () => void;
  const waitingGate = new Promise<void>((resolve) => (releaseWaiting = resolve));
  fake.setOnPrompt(async (session, text) => {
    if (text.endsWith("Running.")) {
      await runningGate;
      return;
    }
    if (text.endsWith("Waiting.")) {
      await tool("ask_parent").execute({ question: "Need input?" }, toolContext(session.id));
      await waitingGate;
    }
  });
  try {
    await tool("subagent").execute({ agent: "general", description: "running", prompt: "Running." }, toolContext("ses_parent"));
    const stoppedRunning = await tool("subagent_stop").execute({ sessionIDs: ["ses_child1"] }, toolContext("ses_parent"));
    assert.match(stoppedRunning.content, /ses_child1: stopped\./);
    assert.equal(fake.sessions.get("ses_child1")?.outcome, "interrupted");
    await until(() => fake.synthetic.some((message) => message.metadata?.childID === "ses_child1"), "stopped running report");
    const runningReport = fake.synthetic.find((message) => message.metadata?.childID === "ses_child1")!;
    assert.equal(runningReport.metadata?.state, "cancelled");
    await until(() => state().records.get("ses_child1")?.status === "cancelled", "running child cancelled");

    await tool("subagent").execute({ agent: "general", description: "waiting", prompt: "Waiting." }, toolContext("ses_parent"));
    await until(
      () => fake.synthetic.some((message) => message.metadata?.source === "subagent-question" && message.metadata?.childID === "ses_child2"),
      "waiting child question",
    );
    assert.equal(state().records.get("ses_child2")?.status, "waiting");
    const stoppedWaiting = await tool("subagent_stop").execute({ sessionIDs: ["ses_child2"] }, toolContext("ses_parent"));
    assert.match(stoppedWaiting.content, /ses_child2: stopped\./);
    assert.equal(state().records.get("ses_child2")?.status, "cancelled");
    assert.equal(state().records.get("ses_child2")?.question, undefined);
    await tick();
    assert.equal(
      fake.synthetic.filter((message) => message.metadata?.childID === "ses_child2").length,
      1,
      "a stopped waiting child sends no report",
    );
  } finally {
    releaseRunning();
    releaseWaiting();
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent_batch starts every child or none", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  const task = (description: string) => ({ agent: "general", description, prompt: "Work." });

  await assert.rejects(tool("subagent_batch").execute({ tasks: [task("a"), { agent: "missing", description: "b", prompt: "x" }] }, toolContext("ses_parent")), /Unknown agent/);
  assert.equal(fake.prompts.length, 0, "a rejected batch starts nothing");

  const result = await tool("subagent_batch").execute({ tasks: [task("a"), task("b")] }, toolContext("ses_parent"));
  assert.equal(result.metadata.sessionIDs.length, 2);
  assert.ok(result.content.includes(WAIT_FOR_REPORTS));
  await until(() => fake.synthetic.length === 2, "both reports");
  if (typeof cleanup === "function") await cleanup();
});

test("subagent_status appends the no-change note only on repeated unchanged checks for the same parent", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_other_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  fake.setOnPrompt(async (session) => {
    await gate;
    session.messages.push(assistant("done"));
    session.outcome = "succeeded";
  });
  try {
    await tool("subagent").execute({ agent: "general", description: "work", prompt: "Start." }, toolContext("ses_parent"));
    const first = await tool("subagent_status").execute({}, toolContext("ses_parent"));
    assert.match(first.content, /ses_child1 \(general\) running/);
    assert.equal(first.content.includes(STATUS_UNCHANGED_NOTE), false, "the first check has no no-change note");

    const second = await tool("subagent_status").execute({}, toolContext("ses_parent"));
    assert.equal(second.content, `${first.content}\n\n${STATUS_UNCHANGED_NOTE}`);

    state().records.set("ses_other_child", record("ses_other_child", { parentID: "ses_other_parent", description: "other" }));
    const otherFirst = await tool("subagent_status").execute({}, toolContext("ses_other_parent"));
    assert.match(otherFirst.content, /ses_other_child \(general\) running/);
    assert.equal(otherFirst.content.includes(STATUS_UNCHANGED_NOTE), false, "each parent has its own snapshot");

    release();
    await until(() => state().records.get("ses_child1")?.status === "completed", "child completed");
    const third = await tool("subagent_status").execute({}, toolContext("ses_parent"));
    assert.match(third.content, /ses_child1 \(general\) completed/);
    assert.equal(third.content.includes(STATUS_UNCHANGED_NOTE), false, "a state change clears the no-change note");
    const fourth = await tool("subagent_status").execute({}, toolContext("ses_parent"));
    assert.equal(fourth.content, `${third.content}\n\n${STATUS_UNCHANGED_NOTE}`);
  } finally {
    release();
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent_status returns the empty message without a repeated-check note for a fresh parent", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  try {
    const first = await tool("subagent_status").execute({}, toolContext("ses_parent"));
    const second = await tool("subagent_status").execute({}, toolContext("ses_parent"));
    assert.equal(first.content, "You have no subagents.");
    assert.equal(second.content, "You have no subagents.");
    assert.equal(state().statusSnapshots.size, 0, "empty status checks record no snapshot");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("subagent_batch accepts integer fork_turns and reports per-task stats", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent", messages: [user("parent fact"), assistant("noted")] });
  const { tool, cleanup } = await setupPlugin(fake);
  const transcript = "<user>\nparent fact\n</user>\n<assistant>\nnoted\n</assistant>";
  try {
    const result = await tool("subagent_batch").execute(
      {
        tasks: [
          { agent: "general", description: "a", prompt: "A", fork_turns: 1 },
          { agent: "general", description: "b", prompt: "B", fork_turns: 0 },
        ],
      },
      toolContext("ses_parent"),
    );
    assert.deepEqual(result.metadata, {
      sessionIDs: ["ses_child1", "ses_child2"],
      status: "running",
      forks: [
        { sessionID: "ses_child1", messages: 2, characters: transcript.length },
        { sessionID: "ses_child2", messages: 0, characters: 0 },
      ],
    });
    assert.ok(fake.prompts[0]!.text.includes(transcript));
    assert.doesNotMatch(fake.prompts[1]!.text, /parent fact/);
    await until(() => fake.synthetic.length === 2, "both reports");

    const sessions = fake.sessions.size;
    await assert.rejects(
      tool("subagent_batch").execute(
        { tasks: [{ agent: "general", description: "bad", prompt: "x", fork_turns: 11, isolation: "worktree" }] },
        toolContext("ses_parent"),
      ),
      /fork_turns must be an integer from 0 to 10\./,
    );
    assert.equal(fake.sessions.size, sessions, "no child is created for an invalid batch");
    assert.equal(fake.prompts.length, 2, "no prompt is sent for an invalid batch");
    assert.equal(fake.worktreeCreates.length, 0, "no worktree is created for an invalid batch");
  } finally {
    if (typeof cleanup === "function") await cleanup();
  }
});

test("peers can list and message each other, and updates do not wake the parent", async () => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool, cleanup } = await setupPlugin(fake);
  await tool("subagent_batch").execute({ tasks: [{ agent: "general", description: "a", prompt: "A" }, { agent: "general", description: "b", prompt: "B" }] }, toolContext("ses_parent"));
  await until(() => fake.synthetic.length === 2, "first reports");

  const peers = await tool("list_peers").execute({}, toolContext("ses_child1"));
  assert.match(peers.content, /ses_child2 \(general\) completed: b/);
  await tool("message_peer").execute({ sessionID: "ses_child2", message: "banana" }, toolContext("ses_child1"));
  assert.match(fake.prompts.at(-1)!.text, /<peer_message sessionID="ses_child1" description="a">\nbanana\n<\/peer_message>/);
  await until(() => fake.synthetic.length === 3, "report after the peer message");

  await tool("message_parent").execute({ message: "halfway" }, toolContext("ses_child1"));
  const update = fake.synthetic.at(-1)!;
  assert.equal(update.resume, false);
  assert.equal(update.metadata?.source, "subagent-update");

  await assert.rejects(tool("message_parent").execute({ message: "x" }, toolContext("ses_parent")), /Only subagents/);
  await assert.rejects(tool("message_peer").execute({ sessionID: "ses_parent", message: "x" }, toolContext("ses_child1")), /not one of your peers/);
  if (typeof cleanup === "function") await cleanup();
});

// ---------- worktree ----------

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
}

function scratchRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smart-subagents-test-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  /** A detached worktree, the way OpenCode's git strategy creates one. */
  const addWorktree = (name: string) => {
    const directory = path.join(root, name);
    git(repo, "worktree", "add", "-q", "--detach", directory, "HEAD");
    return directory;
  };
  return { root, repo: fs.realpathSync(repo), addWorktree, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("worktree isolation needs a clean checkout", async () => {
  const scratch = scratchRepo();
  try {
    assert.equal(await cleanRepoRoot(scratch.repo), scratch.repo);
    fs.writeFileSync(path.join(scratch.repo, "new.txt"), "x");
    await assert.rejects(cleanRepoRoot(scratch.repo), /clean checkout/);
  } finally {
    scratch.cleanup();
  }
});

test("a detached worktree gets its own branch, and patch applies uncommitted changes", async () => {
  const scratch = scratchRepo();
  try {
    const info = await describeWorktree(scratch.repo, scratch.addWorktree("wt-patch"), "project");
    assert.equal(info.branch, "opencode-subagent/wt-patch");
    fs.appendFileSync(path.join(info.path, "a.txt"), "two\n");
    fs.writeFileSync(path.join(info.path, "b.txt"), "new\n");
    const inspected = await inspectWorktree(info);
    assert.deepEqual([...inspected.files].sort(), ["a.txt", "b.txt"]);
    assert.equal(inspected.dirty, true);
    const patched = await patchWorktree(info);
    assert.deepEqual([...patched.files].sort(), ["a.txt", "b.txt"]);
    assert.equal(fs.readFileSync(path.join(scratch.repo, "a.txt"), "utf8"), "one\ntwo\n");
    assert.equal(fs.readFileSync(path.join(scratch.repo, "b.txt"), "utf8"), "new\n");
  } finally {
    scratch.cleanup();
  }
});

test("worktree inspection reports both sides of renames and raw non-ASCII paths", async () => {
  const scratch = scratchRepo();
  try {
    fs.mkdirSync(path.join(scratch.repo, "protected"));
    fs.writeFileSync(path.join(scratch.repo, "protected", "secret.txt"), "secret\n");
    git(scratch.repo, "add", "-A");
    git(scratch.repo, "commit", "-qm", "add protected");
    const info = await describeWorktree(scratch.repo, scratch.addWorktree("wt-rename"), "project");
    git(info.path, "mv", "protected/secret.txt", "public.txt");
    git(info.path, "commit", "-qm", "rename secret");
    fs.mkdirSync(path.join(info.path, "protected"), { recursive: true });
    fs.writeFileSync(path.join(info.path, "protected", "café.txt"), "cafe\n");
    const expected = ["protected/secret.txt", "public.txt", "protected/café.txt"];
    const reports = [
      (await inspectWorktree(info)).files,
      await worktreeChangedFiles(info, "patch"),
      await worktreeChangedFiles(info, "cherry-pick"),
    ];
    for (const files of reports) {
      for (const file of expected) assert.ok(files.includes(file), `expected ${file} in ${files.join(", ")}`);
    }
  } finally {
    scratch.cleanup();
  }
});

test("merge and cherry-pick commit the worktree's changes and integrate them", async () => {
  const scratch = scratchRepo();
  try {
    const merged = await describeWorktree(scratch.repo, scratch.addWorktree("wt-merge"), "project");
    fs.appendFileSync(path.join(merged.path, "a.txt"), "merged\n");
    const mergeResult = await integrateWorktree(merged, "merge", "merge test");
    assert.equal(mergeResult.changed, true);
    assert.match(git(scratch.repo, "log", "--oneline", "-1"), /Merge branch 'opencode-subagent\/wt-merge'/);

    const picked = await describeWorktree(scratch.repo, scratch.addWorktree("wt-pick"), "project");
    fs.writeFileSync(path.join(picked.path, "c.txt"), "picked\n");
    const pickResult = await integrateWorktree(picked, "cherry-pick", "pick test");
    assert.equal(pickResult.commits.length, 1);
    assert.equal(fs.readFileSync(path.join(scratch.repo, "c.txt"), "utf8"), "picked\n");
    assert.match(git(scratch.repo, "log", "--format=%s", "-1"), /^Apply subagent changes: pick test$/);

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
    const info = await describeWorktree(scratch.repo, scratch.addWorktree("wt-conflict"), "project");
    fs.writeFileSync(path.join(info.path, "a.txt"), "theirs\n");
    fs.writeFileSync(path.join(scratch.repo, "a.txt"), "ours\n");
    git(scratch.repo, "commit", "-qam", "ours");
    const head = git(scratch.repo, "rev-parse", "HEAD");
    await assert.rejects(integrateWorktree(info, "merge", "conflict"), /Preflight found merge conflicts/);
    assert.equal(git(scratch.repo, "rev-parse", "HEAD"), head);
    assert.equal(git(scratch.repo, "status", "--porcelain"), "");
    fs.writeFileSync(path.join(scratch.repo, "dirty.txt"), "x");
    await assert.rejects(integrateWorktree(info, "cherry-pick", "dirty"), /must be clean/);
  } finally {
    scratch.cleanup();
  }
});

const forwardSlashes = (value: string) => value.split(path.sep).join("/");
const readText = (file: string) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

const editPermissionFailures = [
  { mode: "denied", error: Object.assign(new Error("edit permission denied"), { type: "permission_denied" }) },
  { mode: "rejected", error: Object.assign(new Error("edit permission rejected"), { type: "permission_rejected" }) },
] as const;

async function rejectsExactly(promise: Promise<unknown>, expected: Error, message: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(error, expected, message);
    return true;
  });
}

test("worktree creation requires edit permission on the source checkout", async () => {
  const spawners = [
    {
      name: "subagent",
      spawn: (tool: (name: string) => any, context: ReturnType<typeof toolContext>) =>
        tool("subagent").execute({ agent: "general", description: "isolated", prompt: "Work.", isolation: "worktree" }, context),
    },
    {
      name: "subagent_batch",
      spawn: (tool: (name: string) => any, context: ReturnType<typeof toolContext>) =>
        tool("subagent_batch").execute(
          {
            tasks: [
              { agent: "general", description: "first", prompt: "Work.", isolation: "worktree" },
              { agent: "general", description: "second", prompt: "Work.", isolation: "worktree" },
            ],
          },
          context,
        ),
    },
  ];

  for (const failure of editPermissionFailures) {
    for (const { name, spawn } of spawners) {
      resetState();
      const scratch = scratchRepo();
      try {
        const fake = fakeContext();
        fake.addSession({ id: "ses_parent", location: scratch.repo });
        fake.setPermission((request) => {
          if (request.action === "edit") throw failure.error;
        });
        const { tool, cleanup } = await setupPlugin(fake);
        try {
          await rejectsExactly(spawn(tool, toolContext("ses_parent")), failure.error, `${name} ${failure.mode}`);

          assert.equal(fake.worktreeCreates.length, 0, `${name} ${failure.mode}: no worktree is created`);
          assert.equal(fake.sessions.size, 1, `${name} ${failure.mode}: no child session is created`);
          assert.equal(fake.prompts.length, 0, `${name} ${failure.mode}: no child is prompted`);
          const edits = fake.permissionAssertions.filter((request) => request.action === "edit");
          assert.equal(edits.length, 1, `${name} ${failure.mode}: edit permission is requested once`);
          const edit = edits[0];
          assert.deepEqual(edit.resources, ["."], `${name} ${failure.mode}: edit resource is the repository root`);
          assert.deepEqual(edit.save, ["*"], `${name} ${failure.mode}: edit permission can be saved`);
          assert.equal(edit.sessionID, "ses_parent");
          assert.equal(edit.agent, "build");
          assert.deepEqual(edit.source, { type: "tool", messageID: "msg_1", id: "call_1" });
        } finally {
          if (typeof cleanup === "function") await cleanup();
        }
      } finally {
        scratch.cleanup();
      }
    }
  }
});

test("mutating apply actions require edit permission on the source checkout", async () => {
  for (const failure of editPermissionFailures) {
    for (const action of ["patch", "cherry-pick", "merge"] as const) {
      resetState();
      const scratch = scratchRepo();
      try {
        const fake = fakeContext();
        fake.addSession({ id: "ses_parent", location: scratch.repo });
        const worktree = await describeWorktree(scratch.repo, scratch.addWorktree(`wt-${action}`), "project");
        fs.appendFileSync(path.join(worktree.path, "a.txt"), "changed\n");
        fs.mkdirSync(path.join(worktree.path, "src"));
        fs.writeFileSync(path.join(worktree.path, "src", "secret.txt"), "secret\n");
        fs.writeFileSync(path.join(worktree.path, "gone.txt"), "temporary\n");
        git(worktree.path, "add", "gone.txt");
        git(worktree.path, "commit", "-qm", "add gone");
        git(worktree.path, "rm", "-q", "gone.txt");
        git(worktree.path, "commit", "-qm", "remove gone");
        const head = git(scratch.repo, "rev-parse", "HEAD");
        state().records.set("ses_kid", record("ses_kid", { status: "completed", worktree }));
        fake.setPermission((request) => {
          if (request.action === "edit") throw failure.error;
        });
        const { tool, cleanup } = await setupPlugin(fake);
        try {
          await rejectsExactly(
            tool("subagent_apply").execute({ sessionID: "ses_kid", action }, toolContext("ses_parent")),
            failure.error,
            `${action} ${failure.mode}`,
          );

          assert.equal(readText(path.join(scratch.repo, "a.txt")), "one\n", `${action} ${failure.mode}: source checkout content is unchanged`);
          assert.equal(git(scratch.repo, "status", "--porcelain"), "", `${action} ${failure.mode}: source checkout has no changes`);
          assert.equal(git(scratch.repo, "rev-parse", "HEAD"), head, `${action} ${failure.mode}: source checkout HEAD is unchanged`);
          const edits = fake.permissionAssertions.filter((request) => request.action === "edit");
          assert.equal(edits.length, 1, `${action} ${failure.mode}: edit permission is requested once`);
          const edit = edits[0];
          const expected = action === "patch" ? ["a.txt", "src/secret.txt"] : ["a.txt", "gone.txt", "src/secret.txt"];
          assert.deepEqual(edit.resources, expected, `${action} ${failure.mode}: edit resources are the changed files`);
          assert.deepEqual(edit.save, ["*"], `${action} ${failure.mode}: edit permission can be saved`);
        } finally {
          if (typeof cleanup === "function") await cleanup();
        }
      } finally {
        scratch.cleanup();
      }
    }
  }
});

test("apply requests edit permission for renamed and non-ASCII protected paths", async () => {
  resetState();
  const scratch = scratchRepo();
  try {
    fs.mkdirSync(path.join(scratch.repo, "protected"));
    fs.writeFileSync(path.join(scratch.repo, "protected", "secret.txt"), "secret\n");
    git(scratch.repo, "add", "-A");
    git(scratch.repo, "commit", "-qm", "add protected");
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktree = await describeWorktree(scratch.repo, scratch.addWorktree("wt-protected"), "project");
    git(worktree.path, "mv", "protected/secret.txt", "public.txt");
    git(worktree.path, "commit", "-qm", "rename secret");
    fs.mkdirSync(path.join(worktree.path, "protected"), { recursive: true });
    fs.writeFileSync(path.join(worktree.path, "protected", "café.txt"), "cafe\n");
    const error = Object.assign(new Error("edit permission denied"), { type: "permission_denied" });
    fake.setPermission((request) => {
      if (request.action === "edit" && request.resources?.includes("protected/secret.txt")) throw error;
    });
    state().records.set("ses_kid", record("ses_kid", { status: "completed", worktree }));
    const { tool, cleanup } = await setupPlugin(fake);
    try {
      await rejectsExactly(
        tool("subagent_apply").execute({ sessionID: "ses_kid", action: "patch" }, toolContext("ses_parent")),
        error,
        "patch rejects when a rename source path is protected",
      );
      const edits = fake.permissionAssertions.filter((request) => request.action === "edit");
      assert.equal(edits.length, 1);
      const expected = ["protected/secret.txt", "public.txt", "protected/café.txt"].map(forwardSlashes).sort();
      assert.deepEqual([...edits[0].resources].sort(), expected);
      assert.equal(fs.existsSync(path.join(scratch.repo, "protected", "secret.txt")), true, "source keeps the rename source");
      assert.equal(fs.existsSync(path.join(scratch.repo, "public.txt")), false, "source does not gain the rename destination");
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  } finally {
    scratch.cleanup();
  }
});

test("apply waits for a pending edit approval and then patches the source checkout", async () => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktree = await describeWorktree(scratch.repo, scratch.addWorktree("wt-approval"), "project");
    fs.appendFileSync(path.join(worktree.path, "a.txt"), "approved\n");
    fs.mkdirSync(path.join(worktree.path, "src"));
    fs.writeFileSync(path.join(worktree.path, "src", "secret.txt"), "secret\n");
    state().records.set("ses_kid", record("ses_kid", { status: "completed", worktree }));
    let release!: () => void;
    const approval = new Promise<void>((resolve) => (release = resolve));
    fake.setPermission(async (request) => {
      if (request.action === "edit") await approval;
    });
    const { tool, cleanup } = await setupPlugin(fake);
    try {
      const pending = tool("subagent_apply").execute({ sessionID: "ses_kid", action: "patch" }, toolContext("ses_parent"));
      await until(() => fake.permissionAssertions.some((request) => request.action === "edit"), "edit permission request");
      assert.equal(readText(path.join(scratch.repo, "a.txt")), "one\n", "source checkout is unchanged while approval is pending");
      assert.equal(git(scratch.repo, "status", "--porcelain"), "", "source checkout stays clean while approval is pending");

      const edits = fake.permissionAssertions.filter((request) => request.action === "edit");
      assert.equal(edits.length, 1);
      assert.deepEqual(edits[0].save, ["*"]);
      assert.deepEqual(edits[0].resources, ["a.txt", "src/secret.txt"]);

      release();
      const result = await pending;
      assert.equal(result.metadata.changed, true);
      assert.equal(readText(path.join(scratch.repo, "a.txt")), "one\napproved\n");
      assert.equal(readText(path.join(scratch.repo, "src", "secret.txt")), "secret\n");
    } finally {
      release();
      if (typeof cleanup === "function") await cleanup();
    }
  } finally {
    scratch.cleanup();
  }
});

test("subagent_apply blocks mutating actions while the child is waiting for an answer", async () => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktree = await describeWorktree(scratch.repo, scratch.addWorktree("wt-waiting"), "project");
    fs.appendFileSync(path.join(worktree.path, "a.txt"), "changed\n");
    state().records.set("ses_kid", record("ses_kid", { status: "waiting", question: "Which?", worktree }));
    const { tool, cleanup } = await setupPlugin(fake);
    try {
      await assert.rejects(
        tool("subagent_apply").execute({ sessionID: "ses_kid", action: "patch" }, toolContext("ses_parent")),
        /still active/,
      );
      assert.equal(readText(path.join(scratch.repo, "a.txt")), "one\n", "source checkout is unchanged");
      assert.equal(fake.permissionAssertions.some((request) => request.action === "edit"), false, "no edit permission is requested");
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  } finally {
    scratch.cleanup();
  }
});

test("inspect reports worktree changes without requesting edit permission", async () => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktree = await describeWorktree(scratch.repo, scratch.addWorktree("wt-inspect"), "project");
    fs.appendFileSync(path.join(worktree.path, "a.txt"), "changed\n");
    const content = readText(path.join(worktree.path, "a.txt"));
    const status = git(worktree.path, "status", "--porcelain");
    state().records.set("ses_kid", record("ses_kid", { status: "completed", worktree }));
    const { tool, cleanup } = await setupPlugin(fake);
    try {
      const result = await tool("subagent_apply").execute({ sessionID: "ses_kid", action: "inspect" }, toolContext("ses_parent"));
      assert.match(result.content, /1 changed file\(s\)/);
      assert.match(result.content, /a\.txt/);
      assert.deepEqual(result.metadata.files, ["a.txt"]);
      assert.equal(fake.permissionAssertions.some((request) => request.action === "edit"), false, "inspect does not request edit permission");
      assert.equal(readText(path.join(worktree.path, "a.txt")), content, "inspect leaves the worktree unchanged");
      assert.equal(git(worktree.path, "status", "--porcelain"), status, "inspect leaves the worktree status unchanged");
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  } finally {
    scratch.cleanup();
  }
});

test("discard keeps the worktree and branch when edit permission fails", async () => {
  resetState();
  const scratch = scratchRepo();
  try {
    const fake = fakeContext();
    fake.addSession({ id: "ses_parent", location: scratch.repo });
    const worktree = await describeWorktree(scratch.repo, scratch.addWorktree("wt-discard"), "project");
    state().records.set("ses_kid", record("ses_kid", { status: "completed", worktree }));
    const error = Object.assign(new Error("discard denied"), { type: "permission_denied" });
    fake.setPermission((request) => {
      if (request.action === "edit") throw error;
    });
    const { tool, cleanup } = await setupPlugin(fake);
    try {
      await rejectsExactly(
        tool("subagent_apply").execute({ sessionID: "ses_kid", action: "discard" }, toolContext("ses_parent")),
        error,
        "discard propagates the edit permission error",
      );
      const edits = fake.permissionAssertions.filter((request) => request.action === "edit");
      assert.equal(edits.length, 1);
      assert.deepEqual(edits[0].resources, [forwardSlashes(path.resolve(worktree.path))]);
      assert.deepEqual(edits[0].save, ["*"]);
      assert.equal(fs.existsSync(worktree.path), true, "the worktree directory still exists");
      assert.ok(git(scratch.repo, "branch", "--list", worktree.branch).includes(worktree.branch), "the worktree branch still exists");
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  } finally {
    scratch.cleanup();
  }
});