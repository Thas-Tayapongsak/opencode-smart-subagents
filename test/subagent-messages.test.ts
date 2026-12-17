import assert from "node:assert/strict";
import test from "node:test";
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

test("subagent returns immediately, records its status later, and sends question messages", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const firstGate = deferred();
  const askGate = deferred();
  const answerGate = deferred();
  try {
    const { tool } = await setupPlugin(t, fake);
    fake.setOnPrompt(async (session, text) => {
      if (text.endsWith("Ask first.")) {
        await askGate.promise;
        await tool("ask_parent").execute(
          { question: "Which name?" },
          toolContext(session.id),
        );
        session.outcome = "succeeded";
        return;
      }
      if (text === "kiwi") {
        await answerGate.promise;
        session.messages.push(assistant("named kiwi"));
        session.outcome = "succeeded";
        return;
      }
      await firstGate.promise;
      session.messages.push(assistant("report ready"));
      session.outcome = "succeeded";
    });
    const started = await tool("subagent").execute(
      { agent: "general", description: "quick", prompt: "Answer." },
      toolContext("ses_parent"),
    );
    assert.deepEqual(started.metadata, {
      sessionID: "ses_child1",
      status: "running",
      fork: { messages: 0, characters: 0 },
    });
    assert.match(started.content, /^Started subagent ses_child1 \(general\)\./);
    let status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) running/,
      "the call returns before the run settles",
    );
    assert.equal(fake.synthetic.length, 0, "the call sends no synthetic");
    firstGate.resolve();
    await settleWork(fake);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) completed/,
      "the first child is recorded as completed",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );

    const asked = await tool("subagent").execute(
      { agent: "general", description: "ask", prompt: "Ask first." },
      toolContext("ses_parent"),
    );
    assert.deepEqual(asked.metadata, {
      sessionID: "ses_child2",
      status: "running",
      fork: { messages: 0, characters: 0 },
    });
    assert.doesNotMatch(
      asked.content,
      /Which name\?/,
      "the call returns before the question arrives",
    );
    askGate.resolve();
    await settleWork(fake);
    const question = fake.synthetic.find(
      (message) =>
        message.metadata?.source === "subagent-question" &&
        message.metadata?.childID === "ses_child2",
    );
    assert.ok(question, "the question message is sent");
    assert.equal(question.sessionID, "ses_parent");
    assert.deepEqual(question.metadata, {
      source: "subagent-question",
      childID: "ses_child2",
    });
    assert.match(
      question.text,
      /^<subagent_question sessionID="ses_child2" description="ask">\nWhich name\?\n<\/subagent_question>/,
    );
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) waiting/,
      "the child is recorded as waiting",
    );
    assert.match(status.content, /Question: Which name\?/);
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "a waiting child sends no completion synthetic",
    );

    const answered = await tool("subagent_message").execute(
      { sessionID: "ses_child2", message: "kiwi" },
      toolContext("ses_parent"),
    );
    assert.match(answered.content, /^Answered subagent ses_child2/);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) running/,
      "answering starts a new run",
    );
    answerGate.resolve();
    await settleWork(fake);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) completed/,
      "the answered child is recorded as completed",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );
    assert.equal(
      fake.synthetic.filter(
        (message) =>
          message.metadata?.source === "subagent-question" &&
          message.metadata?.childID === "ses_child2",
      ).length,
      1,
      "the question synthetic is sent once",
    );
  } finally {
    firstGate.resolve();
    askGate.resolve();
    answerGate.resolve();
  }
});

test("subagent_message checks agent permission before steering the child", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  fake.setOnPrompt(async (session) => {
    await tool("ask_parent").execute(
      { question: "Which?" },
      toolContext(session.id),
    );
    session.outcome = "succeeded";
  });
  await tool("subagent").execute(
    { agent: "general", description: "work", prompt: "Ask." },
    toolContext("ses_parent"),
  );
  await settleWork(fake);
  const denied = Object.assign(new Error("subagent permission denied"), {
    type: "permission_denied",
  });
  fake.setPermission((request) => {
    if (request.action === "subagent" && request.resources?.includes("general"))
      throw denied;
  });
  await assert.rejects(
    tool("subagent_message").execute(
      { sessionID: "ses_child1", message: "Answer." },
      toolContext("ses_parent"),
    ),
    (error: unknown) => {
      assert.equal(error, denied);
      return true;
    },
  );
  assert.equal(
    fake.prompts.some((prompt) => prompt.delivery === "steer"),
    false,
    "no steer prompt is sent when the agent permission is denied",
  );
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(
    status.content,
    /ses_child1 \(general\) waiting/,
    "the child stays waiting",
  );
});

test("peers can list and message each other, and updates do not wake the parent", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const peerGate = deferred();
  try {
    const { tool } = await setupPlugin(t, fake);
    fake.setOnPrompt(async (session, text) => {
      if (text.includes("<peer_message")) await peerGate.promise;
      session.messages.push(assistant(`report from ${session.id}`));
      session.outcome = "succeeded";
    });
    await tool("subagent_batch").execute(
      {
        tasks: [
          { agent: "general", description: "a", prompt: "A" },
          { agent: "general", description: "b", prompt: "B" },
        ],
      },
      toolContext("ses_parent"),
    );
    await settleWork(fake);
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
    );

    const peers = await tool("list_peers").execute(
      {},
      toolContext("ses_child1"),
    );
    assert.match(peers.content, /ses_child2 \(general\) completed: b/);
    await tool("message_peer").execute(
      { sessionID: "ses_child2", message: "banana" },
      toolContext("ses_child1"),
    );
    const peerPrompt = fake.prompts.find(
      (prompt) =>
        prompt.sessionID === "ses_child2" && prompt.delivery === "steer",
    );
    assert.ok(peerPrompt, "the peer receives a steer prompt");
    assert.match(
      peerPrompt.text,
      /<peer_message sessionID="ses_child1" description="a">\nbanana\n<\/peer_message>/,
    );
    let status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) running/,
      "the peer starts a new run",
    );
    peerGate.resolve();
    await settleWork(fake);
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child2 \(general\) completed/,
      "the child completes after the peer message",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
    );

    await tool("message_parent").execute(
      { message: "halfway" },
      toolContext("ses_child1"),
    );
    const update = fake.synthetic.find(
      (message) =>
        message.metadata?.source === "subagent-update" &&
        message.metadata?.childID === "ses_child1",
    );
    assert.ok(update, "a parent update synthetic is sent");
    assert.equal(update.resume, false);
    assert.equal(update.metadata?.source, "subagent-update");

    await assert.rejects(
      tool("message_parent").execute(
        { message: "x" },
        toolContext("ses_parent"),
      ),
      /Only subagents/,
    );
    await assert.rejects(
      tool("message_peer").execute(
        { sessionID: "ses_parent", message: "x" },
        toolContext("ses_child1"),
      ),
      /not one of your peers/,
    );
  } finally {
    peerGate.resolve();
  }
});
