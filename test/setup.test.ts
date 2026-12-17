import assert from "node:assert/strict";
import test from "node:test";
import {
  backgroundStarted,
  BATCH_DESCRIPTION,
  CHILD_SYSTEM_NOTE,
  CHILD_TOOLS,
  PARENT_SYSTEM_NOTE,
  PARENT_TOOLS,
  SPAWN_CORE,
  SUBAGENT_DELTA,
  SUBAGENT_FALLBACK_DESCRIPTION,
  withSubagentDelta,
} from "../src/prompt.ts";
import {
  fakeContext,
  resetState,
  settleWork,
  setupPlugin,
  toolContext,
  usePluginTestHooks,
} from "./support/fake-context.ts";

usePluginTestHooks();

// ---------- plugin ----------

test("setup warns once when the running OpenCode version is unverified and still registers tools", async (t) => {
  resetState();
  const fake = fakeContext();
  const { warnings } = await setupPlugin(t, fake);
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0]!,
    /\[opencode-smart-subagents\] OpenCode 2\.5\.1 is not verified/,
  );
  assert.ok(fake.tools.length > 0);
});

test("setup warns that resultDelivery has no effect and warns about it only when the option is present", async (t) => {
  for (const { options, expected } of [
    { options: {}, expected: false },
    { options: { other: true }, expected: false },
    { options: null, expected: false },
    { options: "resultDelivery", expected: false },
    { options: { resultDelivery: "queue" }, expected: true },
  ]) {
    resetState();
    const fake = fakeContext();
    const { warnings } = await setupPlugin(t, fake, options);
    assert.equal(
      warnings.some((warning) => /resultDelivery/.test(warning)),
      expected,
    );
  }
});

test("setup registers the tools and skill, and the context hook splits parent and child tools", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_kid", parentID: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  assert.deepEqual(
    fake.tools.map((tool) => tool.name).sort(),
    [...PARENT_TOOLS, ...CHILD_TOOLS].sort(),
  );
  assert.ok(fake.tools.every((tool) => tool.options?.codemode === false));
  assert.deepEqual(
    fake.skills.map((skill) => skill.id),
    ["smart-subagents"],
  );

  const event = (sessionID: string) => ({
    sessionID,
    system: [] as { type: string; text: string }[],
    tools: Object.fromEntries(
      [...PARENT_TOOLS, ...CHILD_TOOLS, "read"].map((name) => [
        name,
        { description: "", input: {} },
      ]),
    ),
  });
  const parent = event("ses_parent");
  await fake.hooks.context!(parent);
  assert.deepEqual(
    Object.keys(parent.tools).sort(),
    [...PARENT_TOOLS, "read"].sort(),
  );
  assert.deepEqual(parent.system, [{ type: "text", text: PARENT_SYSTEM_NOTE }]);

  const child = event("ses_kid");
  await fake.hooks.context!(child);
  assert.deepEqual(
    Object.keys(child.tools),
    ["read"],
    "a child the plugin did not start gets neither tool set",
  );
  assert.deepEqual(child.system, []);

  await tool("subagent").execute(
    { agent: "general", description: "tracked", prompt: "Work." },
    toolContext("ses_parent"),
  );
  const tracked = event("ses_child1");
  await fake.hooks.context!(tracked);
  assert.deepEqual(
    Object.keys(tracked.tools).sort(),
    [...CHILD_TOOLS, "read"].sort(),
  );
  assert.deepEqual(tracked.system, [{ type: "text", text: CHILD_SYSTEM_NOTE }]);
  await settleWork(fake);
});

test("setup replaces the host subagent schema and execute while preserving its description and namespace", async (t) => {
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
  const { tool } = await setupPlugin(t, fake);
  const subagent = tool("subagent");
  assert.equal(subagent.description, withSubagentDelta(hostDescription));
  assert.equal("output" in subagent, false);
  assert.equal(subagent.input.type, "object");
  for (const field of [
    "agent",
    "description",
    "prompt",
    "model",
    "sessionID",
    "fork_turns",
    "isolation",
    "capability",
  ]) {
    assert.ok(field in subagent.input.properties, field);
  }
  assert.deepEqual(subagent.input.required, ["agent", "description", "prompt"]);
  assert.equal(subagent.options?.codemode, false);
  assert.equal(subagent.options?.namespace, "host");
  assert.equal("pinned" in (subagent.options ?? {}), false);

  const result = await subagent.execute(
    { agent: "general", description: "host", prompt: "Work." },
    toolContext("ses_parent"),
  );
  assert.deepEqual(result.metadata, {
    sessionID: "ses_child1",
    status: "running",
    fork: { messages: 0, characters: 0 },
  });
  assert.equal(result.content, backgroundStarted("ses_child1", "general"));
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(
    status.content,
    /ses_child1 \(general\) completed/,
    "status from overridden host tool",
  );
  assert.equal(fake.synthetic.length, 0);
});

test("setup registers the standalone subagent fallback description when no host tool exists", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  const subagent = tool("subagent");
  assert.equal(
    subagent.description,
    withSubagentDelta(SUBAGENT_FALLBACK_DESCRIPTION),
  );
  assert.ok("fork_turns" in subagent.input.properties);
  const result = await subagent.execute(
    { agent: "general", description: "fallback", prompt: "Do." },
    toolContext("ses_parent"),
  );
  assert.deepEqual(result.metadata, {
    sessionID: "ses_child1",
    status: "running",
    fork: { messages: 0, characters: 0 },
  });
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(
    status.content,
    /ses_child1 \(general\) completed/,
    "status from fallback tool",
  );
  assert.equal(fake.synthetic.length, 0);
});

test("setup does not duplicate the plugin delta when a host subagent description already contains it", async (t) => {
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
  const { tool } = await setupPlugin(t, fake);
  assert.equal(tool("subagent").description, initial);
});

test("subagent_batch composes its description from shared spawn rules without the subagent delta", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  const batch = tool("subagent_batch");
  assert.equal(batch.description, BATCH_DESCRIPTION);
  assert.ok(batch.description.includes(SPAWN_CORE));
  assert.equal(batch.description.includes(SUBAGENT_DELTA), false);
  assert.equal(
    batch.description.includes(SUBAGENT_FALLBACK_DESCRIPTION),
    false,
  );
  assert.equal("tasks" in batch.input.properties, true);
  assert.equal("sessionID" in batch.input.properties, false);
  assert.deepEqual(batch.input.required, ["tasks"]);
});
