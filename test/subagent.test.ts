import assert from "node:assert/strict";
import test from "node:test";
import { settleWatchers } from "../src/coordinator.ts";
import { buildChildPrompt } from "../src/messages.ts";
import {
  backgroundStarted,
  CHILD_PROMPT_PREFIX,
  WAIT_FOR_REPORT,
} from "../src/prompt.ts";
import {
  assistant,
  deferred,
  fakeContext,
  resetState,
  settleWork,
  setupPlugin,
  toolContext,
  usePluginTestHooks,
} from "./support/fake-context.ts";

usePluginTestHooks();

test("a single subagent run is recorded as completed without a plugin completion synthetic", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  await tool("subagent").execute(
    { agent: "general", description: "look", prompt: "Find it." },
    toolContext("ses_parent"),
  );
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(
    status.content,
    /ses_child1 \(general\) completed/,
    "the run is recorded as completed",
  );
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
    "the plugin sends no completion synthetic",
  );
  assert.equal(fake.synthetic.length, 0);
});

test("continuing a child records each run's completed status without a plugin completion synthetic", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const secondGate = deferred();
  let promptCount = 0;
  fake.setOnPrompt(async (session) => {
    if (++promptCount === 2) await secondGate.promise;
    session.messages.push(assistant(`report from ${session.id}`));
    session.outcome = "succeeded";
  });
  try {
    const { tool } = await setupPlugin(t, fake);
    await tool("subagent").execute(
      { agent: "general", description: "work", prompt: "Start." },
      toolContext("ses_parent"),
    );
    await settleWork(fake);
    let status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(status.content, /ses_child1 \(general\) completed/);
    const continued = await tool("subagent").execute(
      {
        agent: "general",
        description: "work",
        prompt: "Next.",
        sessionID: "ses_child1",
      },
      toolContext("ses_parent"),
    );
    assert.deepEqual(continued.metadata, {
      sessionID: "ses_child1",
      status: "running",
    });
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) running/,
      "continuing starts a new run",
    );
    secondGate.resolve();
    await settleWork(fake);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) completed/,
      "the continued run is recorded as completed",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );
    assert.equal(fake.synthetic.length, 0);
  } finally {
    secondGate.resolve();
  }
});

test("stopping a running child records cancelled status without a plugin completion synthetic", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const gate = deferred();
  try {
    const { tool } = await setupPlugin(t, fake);
    fake.setOnPrompt(async () => {
      await gate.promise;
    });
    await tool("subagent").execute(
      { agent: "general", description: "running", prompt: "Running." },
      toolContext("ses_parent"),
    );
    const stopped = await tool("subagent_stop").execute(
      { sessionIDs: ["ses_child1"] },
      toolContext("ses_parent"),
    );
    assert.match(stopped.content, /ses_child1: stopped\./);
    assert.equal(fake.sessions.get("ses_child1")?.outcome, "interrupted");
    await settleWatchers();
    const status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) cancelled/,
      "stopping records the child as cancelled",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );
    assert.equal(fake.synthetic.length, 0);
  } finally {
    gate.resolve();
  }
});

test("a subagent records its stored status, and a child cannot start subagents", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);

  const result = await tool("subagent").execute(
    {
      agent: "general",
      description: "look",
      prompt: "Find it.",
      capability: "read-only",
    },
    toolContext("ses_parent"),
  );
  assert.deepEqual(result.metadata, {
    sessionID: "ses_child1",
    status: "running",
    fork: { messages: 0, characters: 0 },
  });
  assert.equal(result.content, backgroundStarted("ses_child1", "general"));
  assert.ok(result.content.includes(WAIT_FOR_REPORT));
  const prompt = fake.prompts.find(
    (candidate) => candidate.sessionID === "ses_child1",
  );
  assert.ok(prompt, "the child is prompted");
  assert.equal(
    prompt.text,
    buildChildPrompt({ prefix: CHILD_PROMPT_PREFIX, task: "Find it." }),
    "the child receives the built task prompt",
  );
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(
    status.content,
    /ses_child1 \(general\) completed/,
    "the child is recorded as completed",
  );
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
    "the plugin sends no completion synthetic",
  );

  await assert.rejects(
    tool("subagent").execute(
      { agent: "general", description: "nested", prompt: "x" },
      toolContext("ses_child1"),
    ),
    /cannot start or manage subagents/,
  );
  await assert.rejects(
    tool("subagent").execute(
      { agent: "build", description: "x", prompt: "x" },
      toolContext("ses_parent"),
    ),
    /cannot run as a subagent/,
  );
  assert.equal(
    fake.prompts.some((candidate) => candidate.sessionID !== "ses_child1"),
    false,
    "rejected calls send no prompt",
  );
});

test("subagent with a running child's sessionID steers it and records one completed status", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const gate = deferred();
  try {
    const { tool } = await setupPlugin(t, fake);
    fake.setOnPrompt(async (session, text) => {
      await gate.promise;
      if (!text.startsWith("Also")) {
        session.messages.push(
          assistant(
            `report covering ${session.messages.filter((m) => m.type === "user").length} prompts`,
          ),
        );
        session.outcome = "succeeded";
      }
    });

    await tool("subagent").execute(
      { agent: "general", description: "work", prompt: "Start." },
      toolContext("ses_parent"),
    );
    const steered = await tool("subagent").execute(
      {
        agent: "general",
        description: "work",
        prompt: "Also check docs.",
        sessionID: "ses_child1",
      },
      toolContext("ses_parent"),
    );
    assert.match(steered.content, /^Steered subagent ses_child1/);
    assert.deepEqual(steered.metadata, {
      sessionID: "ses_child1",
      status: "running",
    });
    const steerPrompt = fake.prompts.find(
      (prompt) =>
        prompt.sessionID === "ses_child1" && prompt.delivery === "steer",
    );
    assert.ok(steerPrompt, "a steer prompt is sent to the running child");
    assert.equal(steerPrompt.text, "Also check docs.");
    await assert.rejects(
      tool("subagent").execute(
        {
          agent: "explore",
          description: "work",
          prompt: "x",
          sessionID: "ses_child1",
        },
        toolContext("ses_parent"),
      ),
      /Wait for its report before switching/,
    );
    assert.equal(
      fake.prompts.some((prompt) => prompt.text === "x"),
      false,
      "rejected agent switch sends no prompt",
    );

    gate.resolve();
    await settleWork(fake);
    const status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) completed/,
      "the steered child is recorded as completed",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );
    assert.equal(fake.synthetic.length, 0);
  } finally {
    gate.resolve();
  }
});
