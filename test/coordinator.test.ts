import assert from "node:assert/strict";
import test from "node:test";
import {
  load,
  outcome,
  recordStatusCheck,
  setWatchRetryDelay,
  settleWatchers,
  type ChildRecord,
} from "../src/coordinator.ts";
import {
  assistant,
  captureWarnings,
  deferred,
  fakeContext,
  resetState,
  setupPlugin,
  settleWork,
  toolContext,
  usePluginTestHooks,
} from "./support/fake-context.ts";

usePluginTestHooks();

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
  fake.addSession({
    id: "ses_a",
    outcome: "succeeded",
    messages: [
      assistant("half", true, { type: "aborted", message: "Step interrupted" }),
    ],
  });
  assert.equal(await outcome(fake.ctx, record("ses_a")), "cancelled");
  fake.addSession({
    id: "ses_b",
    outcome: "failed",
    messages: [assistant("", true, { message: "rate limited" })],
  });
  assert.equal(await outcome(fake.ctx, record("ses_b")), "error");
  fake.addSession({
    id: "ses_c",
    outcome: "succeeded",
    messages: [assistant("all done")],
  });
  assert.equal(await outcome(fake.ctx, record("ses_c")), "completed");
});

test("status snapshots are bounded to 1000 parents", () => {
  resetState();
  for (let index = 0; index <= 1_000; index++)
    assert.equal(
      recordStatusCheck(`ses_parent_${index}`),
      false,
      `first check for parent ${index}`,
    );
  assert.equal(
    recordStatusCheck("ses_parent_1000"),
    true,
    "the newest snapshot is kept",
  );
  assert.equal(
    recordStatusCheck("ses_parent_0"),
    false,
    "the oldest snapshot is evicted",
  );
});

test("a watcher records the child's final status without sending a synthetic", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  await tool("subagent").execute(
    { agent: "general", description: "work", prompt: "Find it." },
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
    "the watcher records the final status",
  );
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
    "OpenCode owns the completion report",
  );
});

test("a waiting child's watcher keeps it waiting and sends no synthetic", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  fake.setOnPrompt(async (session) => {
    await tool("ask_parent").execute(
      { question: "which?" },
      toolContext(session.id),
    );
    session.outcome = "succeeded";
  });
  await tool("subagent").execute(
    { agent: "general", description: "ask", prompt: "Ask." },
    toolContext("ses_parent"),
  );
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(status.content, /ses_child1 \(general\) waiting/);
  assert.match(status.content, /Question: which\?/);
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
    "the plugin sends no completion synthetic",
  );
  assert.equal(
    fake.synthetic.some(
      (message) =>
        message.metadata?.source === "subagent-question" &&
        message.metadata?.childID === "ses_child1",
    ),
    true,
    "the question message is sent",
  );
});

test("a watcher retries recording the outcome after a transient storage failure", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const promptGate = deferred();
  fake.setOnPrompt(async (session) => {
    await promptGate.promise;
    session.messages.push(assistant("result text"));
    session.outcome = "succeeded";
  });
  const retryStarted = deferred();
  const retryGate = deferred();
  setWatchRetryDelay(() => {
    retryStarted.resolve();
    return retryGate.promise;
  });
  try {
    const { tool } = await setupPlugin(t, fake);
    await tool("subagent").execute(
      { agent: "general", description: "work", prompt: "Find it." },
      toolContext("ses_parent"),
    );
    fake.failNextStorageSets(1);
    const { warnings } = await captureWarnings(async () => {
      promptGate.resolve();
      await fake.settle();
      await retryStarted.promise;
      const during = await tool("subagent_status").execute(
        {},
        toolContext("ses_parent"),
      );
      assert.match(
        during.content,
        /ses_child1 \(general\) running/,
        "a failed save leaves the status running while retry waits",
      );
      retryGate.resolve();
      await settleWatchers();
    });
    assert.deepEqual(warnings, [], "the retry does not warn");
    const afterStatus = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      afterStatus.content,
      /ses_child1 \(general\) completed/,
      "the retry records the final status",
    );
    assert.equal(
      fake.synthetic.some((message) => message.metadata?.source === "subagent"),
      false,
      "the plugin sends no completion synthetic",
    );
  } finally {
    setWatchRetryDelay(async () => {});
    promptGate.resolve();
    retryGate.resolve();
  }
});

test("load resumes watching stored children that were running", async (t) => {
  resetState();
  const original = fakeContext();
  original.addSession({ id: "ses_parent" });
  original.failNextWaits(3);
  const { tool: originalTool } = await setupPlugin(t, original);
  const { warnings } = await captureWarnings(async () => {
    await originalTool("subagent").execute(
      { agent: "general", description: "old", prompt: "Work." },
      toolContext("ses_parent"),
    );
    await settleWork(original);
  });
  assert.ok(
    warnings.some((warning) =>
      /could not update subagent ses_child1/.test(warning),
    ),
    "the first watcher gives up after its retries",
  );
  await originalTool("subagent").execute(
    { agent: "general", description: "done", prompt: "Done." },
    toolContext("ses_parent"),
  );
  await settleWork(original);
  resetState();
  const restarted = fakeContext({ storage: original.storage });
  restarted.addSession({ id: "ses_parent" });
  restarted.addSession({
    id: "ses_child1",
    parentID: "ses_parent",
    outcome: "interrupted",
    messages: [
      assistant("partial", true, {
        type: "aborted",
        message: "Step interrupted",
      }),
    ],
  });
  restarted.addSession({
    id: "ses_child2",
    parentID: "ses_parent",
    outcome: "succeeded",
    messages: [assistant("finished")],
  });
  const { tool } = await setupPlugin(t, restarted);
  await load(restarted.ctx);
  await settleWork(restarted);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  assert.match(
    status.content,
    /ses_child1 \(general\) cancelled/,
    "load resumes watching the running child and records its outcome",
  );
  assert.match(
    status.content,
    /ses_child2 \(general\) completed/,
    "load keeps a completed child",
  );
  assert.equal(restarted.synthetic.length, 0);
});
