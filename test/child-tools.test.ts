import assert from "node:assert/strict";
import test from "node:test";
import { settleWatchers } from "../src/coordinator.ts";
import { STATUS_UNCHANGED_NOTE } from "../src/prompt.ts";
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

test("subagent_stop interrupts running and waiting children", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const runningGate = deferred();
  try {
    const { tool } = await setupPlugin(t, fake);
    fake.setOnPrompt(async (session, text) => {
      if (text.endsWith("Running.")) {
        await runningGate.promise;
        return;
      }
      if (text.endsWith("Waiting.")) {
        await tool("ask_parent").execute(
          { question: "Need input?" },
          toolContext(session.id),
        );
        session.outcome = "succeeded";
      }
    });
    await tool("subagent").execute(
      { agent: "general", description: "running", prompt: "Running." },
      toolContext("ses_parent"),
    );
    const stoppedRunning = await tool("subagent_stop").execute(
      { sessionIDs: ["ses_child1"] },
      toolContext("ses_parent"),
    );
    assert.match(stoppedRunning.content, /ses_child1: stopped\./);
    assert.equal(fake.sessions.get("ses_child1")?.outcome, "interrupted");
    await settleWatchers();
    let status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) cancelled/,
      "the running child is recorded as cancelled",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );
    runningGate.resolve();
    await fake.settle();

    await tool("subagent").execute(
      { agent: "general", description: "waiting", prompt: "Waiting." },
      toolContext("ses_parent"),
    );
    await settleWork(fake);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) waiting/,
      "the second child is recorded as waiting",
    );
    assert.match(status.content, /Question: Need input\?/);
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "a waiting child sends no completion synthetic",
    );
    const stoppedWaiting = await tool("subagent_stop").execute(
      { sessionIDs: ["ses_child2"] },
      toolContext("ses_parent"),
    );
    assert.match(stoppedWaiting.content, /ses_child2: stopped\./);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) cancelled/,
      "the waiting child is recorded as cancelled",
    );
    assert.doesNotMatch(
      status.content,
      /Question:/,
      "stopping the waiting child clears its question",
    );
    const child2Completions = fake.synthetic.filter(
      (message) =>
        message.metadata?.source === "subagent" &&
        message.metadata?.childID === "ses_child2",
    );
    assert.equal(
      child2Completions.length,
      0,
      "stopping the waiting child sends no completion synthetic",
    );
    assert.equal(
      fake.synthetic.filter(
        (message) =>
          message.metadata?.source === "subagent-question" &&
          message.metadata?.childID === "ses_child2",
      ).length,
      1,
      "the waiting child's question is sent once",
    );
  } finally {
    runningGate.resolve();
  }
});

test("subagent_status appends the no-change note only on repeated unchanged checks for the same parent", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  fake.addSession({ id: "ses_other_parent" });
  const gate = deferred();
  fake.setOnPrompt(async (session) => {
    await gate.promise;
    session.messages.push(assistant("done"));
    session.outcome = "succeeded";
  });
  try {
    const { tool } = await setupPlugin(t, fake);
    await tool("subagent").execute(
      { agent: "general", description: "work", prompt: "Start." },
      toolContext("ses_parent"),
    );
    const first = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(first.content, /ses_child1 \(general\) running/);
    assert.equal(
      first.content.includes(STATUS_UNCHANGED_NOTE),
      false,
      "the first check has no no-change note",
    );

    const second = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.equal(
      second.content,
      `${first.content}\n\n${STATUS_UNCHANGED_NOTE}`,
    );

    await tool("subagent").execute(
      { agent: "general", description: "other", prompt: "Other." },
      toolContext("ses_other_parent"),
    );
    const otherFirst = await tool("subagent_status").execute(
      {},
      toolContext("ses_other_parent"),
    );
    assert.match(otherFirst.content, /ses_child2 \(general\) running/);
    assert.equal(
      otherFirst.content.includes(STATUS_UNCHANGED_NOTE),
      false,
      "each parent has its own snapshot",
    );

    gate.resolve();
    await settleWork(fake);
    const third = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(third.content, /ses_child1 \(general\) completed/);
    assert.equal(
      third.content.includes(STATUS_UNCHANGED_NOTE),
      false,
      "a state change clears the no-change note",
    );
    const fourth = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.equal(
      fourth.content,
      `${third.content}\n\n${STATUS_UNCHANGED_NOTE}`,
    );
  } finally {
    gate.resolve();
  }
});

test("subagent_status returns the empty message without a repeated-check note for a fresh parent", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  const first = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  const second = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.equal(first.content, "You have no subagents.");
  assert.equal(second.content, "You have no subagents.");
});
