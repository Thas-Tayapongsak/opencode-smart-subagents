import assert from "node:assert/strict";
import test from "node:test";
import { WAIT_FOR_REPORTS } from "../src/prompt.ts";
import {
  assistant,
  fakeContext,
  resetState,
  settleWork,
  setupPlugin,
  toolContext,
  usePluginTestHooks,
  user,
} from "./support/fake-context.ts";

usePluginTestHooks();

test("a batch records every child as completed without plugin completion synthetics", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  await tool("subagent_batch").execute(
    {
      tasks: [
        { agent: "general", description: "first", prompt: "First." },
        { agent: "general", description: "second", prompt: "Second." },
      ],
    },
    toolContext("ses_parent"),
  );
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  for (const id of ["ses_child1", "ses_child2"])
    assert.match(
      status.content,
      new RegExp(`${id} \\(general\\) completed`),
      `${id} is recorded as completed`,
    );
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
    "the plugin sends no completion synthetic",
  );
  assert.equal(fake.synthetic.length, 0);
});

test("subagent_batch starts every child or none", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  const task = (description: string) => ({
    agent: "general",
    description,
    prompt: "Work.",
  });

  await assert.rejects(
    tool("subagent_batch").execute(
      {
        tasks: [task("a"), { agent: "missing", description: "b", prompt: "x" }],
      },
      toolContext("ses_parent"),
    ),
    /Unknown agent/,
  );
  assert.equal(fake.prompts.length, 0, "a rejected batch starts nothing");

  const result = await tool("subagent_batch").execute(
    { tasks: [task("a"), task("b")] },
    toolContext("ses_parent"),
  );
  assert.equal(result.metadata.sessionIDs.length, 2);
  assert.ok(result.content.includes(WAIT_FOR_REPORTS));
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  for (const id of ["ses_child1", "ses_child2"])
    assert.match(
      status.content,
      new RegExp(`${id} \\(general\\) completed`),
      `${id} is recorded as completed`,
    );
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
  );
  assert.equal(fake.synthetic.length, 0);
});

test("subagent_batch accepts integer fork_turns and reports per-task stats", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({
    id: "ses_parent",
    messages: [user("parent fact"), assistant("noted")],
  });
  const { tool } = await setupPlugin(t, fake);
  const transcript =
    "<user>\nparent fact\n</user>\n<assistant>\nnoted\n</assistant>";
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
  const firstPrompt = fake.prompts.find(
    (candidate) => candidate.sessionID === "ses_child1",
  );
  assert.ok(firstPrompt, "the first batch child is prompted");
  assert.ok(
    firstPrompt.text.includes(transcript),
    "fork_turns 1 includes the copied transcript",
  );
  const secondPrompt = fake.prompts.find(
    (candidate) => candidate.sessionID === "ses_child2",
  );
  assert.ok(secondPrompt, "the second batch child is prompted");
  assert.doesNotMatch(
    secondPrompt.text,
    /parent fact/,
    "fork_turns 0 omits the parent conversation",
  );
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  for (const id of ["ses_child1", "ses_child2"])
    assert.match(
      status.content,
      new RegExp(`${id} \\(general\\) completed`),
      `${id} is recorded as completed`,
    );
  assert.equal(
    fake.synthetic.some((message) => message.metadata?.source === "subagent"),
    false,
  );
  assert.equal(fake.synthetic.length, 0);

  const sessions = fake.sessions.size;
  await assert.rejects(
    tool("subagent_batch").execute(
      {
        tasks: [
          {
            agent: "general",
            description: "bad",
            prompt: "x",
            fork_turns: 11,
            isolation: "worktree",
          },
        ],
      },
      toolContext("ses_parent"),
    ),
    /fork_turns must be an integer from 0 to 10\./,
  );
  assert.equal(
    fake.sessions.size,
    sessions,
    "no child is created for an invalid batch",
  );
  assert.equal(
    fake.prompts.some(
      (prompt) =>
        prompt.sessionID !== "ses_child1" && prompt.sessionID !== "ses_child2",
    ),
    false,
    "no prompt is sent for an invalid batch",
  );
  assert.equal(
    fake.worktreeCreates.length,
    0,
    "no worktree is created for an invalid batch",
  );
});
