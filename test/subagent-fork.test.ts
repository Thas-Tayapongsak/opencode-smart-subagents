import assert from "node:assert/strict";
import test from "node:test";
import { buildChildPrompt } from "../src/messages.ts";
import { CHILD_PROMPT_PREFIX } from "../src/prompt.ts";
import {
  assistant,
  deferred,
  fakeContext,
  resetState,
  settleWork,
  setupPlugin,
  toolContext,
  usePluginTestHooks,
  user,
} from "./support/fake-context.ts";

usePluginTestHooks();

test("subagent accepts fork_turns integers from 0 to 10 and reports copied context statistics", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({
    id: "ses_parent",
    messages: [
      user("first request"),
      assistant("first answer"),
      user("next request"),
      assistant("next answer"),
      user("yes"),
    ],
  });
  const { tool } = await setupPlugin(t, fake);
  const recentText =
    "<user>\nnext request\n</user>\n<assistant>\nnext answer\n</assistant>\n<user>\nyes\n</user>";
  const fullText =
    "<user>\nfirst request\n</user>\n<assistant>\nfirst answer\n</assistant>\n<user>\nnext request\n</user>\n<assistant>\nnext answer\n</assistant>\n<user>\nyes\n</user>";
  const one = await tool("subagent").execute(
    {
      agent: "general",
      description: "one",
      prompt: "Continue.",
      fork_turns: 1,
    },
    toolContext("ses_parent"),
  );
  assert.deepEqual(one.metadata, {
    sessionID: "ses_child1",
    status: "running",
    fork: { messages: 3, characters: recentText.length },
  });
  const onePrompt = fake.prompts.find(
    (candidate) => candidate.sessionID === "ses_child1",
  );
  assert.ok(onePrompt, "the fork_turns 1 child is prompted");
  assert.ok(
    onePrompt.text.includes(recentText),
    "fork_turns 1 includes the recent exchange",
  );
  assert.doesNotMatch(
    onePrompt.text,
    /first request/,
    "fork_turns 1 omits earlier turns",
  );

  const ten = await tool("subagent").execute(
    {
      agent: "general",
      description: "ten",
      prompt: "Continue.",
      fork_turns: 10,
    },
    toolContext("ses_parent"),
  );
  assert.deepEqual(ten.metadata, {
    sessionID: "ses_child2",
    status: "running",
    fork: { messages: 5, characters: fullText.length },
  });
  const tenPrompt = fake.prompts.find(
    (candidate) => candidate.sessionID === "ses_child2",
  );
  assert.ok(tenPrompt, "the fork_turns 10 child is prompted");
  assert.ok(
    tenPrompt.text.includes(fullText),
    "fork_turns 10 includes all copied turns",
  );

  const zero = await tool("subagent").execute(
    {
      agent: "general",
      description: "zero",
      prompt: "Nothing.",
      fork_turns: 0,
    },
    toolContext("ses_parent"),
  );
  assert.deepEqual(zero.metadata, {
    sessionID: "ses_child3",
    status: "running",
    fork: { messages: 0, characters: 0 },
  });
  const zeroPrompt = fake.prompts.find(
    (candidate) => candidate.sessionID === "ses_child3",
  );
  assert.ok(zeroPrompt, "the fork_turns 0 child is prompted");
  assert.equal(
    zeroPrompt.text,
    buildChildPrompt({ prefix: CHILD_PROMPT_PREFIX, task: "Nothing." }),
    "fork_turns 0 copies no conversation",
  );
  await settleWork(fake);
  const status = await tool("subagent_status").execute(
    {},
    toolContext("ses_parent"),
  );
  for (const id of ["ses_child1", "ses_child2", "ses_child3"])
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
});

test("subagent rejects invalid fork_turns before creating any child or worktree", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const { tool } = await setupPlugin(t, fake);
  for (const fork_turns of ["1", "all", "none", 11, -1, 1.5] as const) {
    await assert.rejects(
      tool("subagent").execute(
        {
          agent: "general",
          description: "bad",
          prompt: "x",
          fork_turns,
          isolation: "worktree",
        },
        toolContext("ses_parent"),
      ),
      /fork_turns must be an integer from 0 to 10\./,
    );
  }
  assert.equal(fake.sessions.size, 1, "no child session is created");
  assert.equal(fake.prompts.length, 0, "no prompt is sent");
  assert.equal(fake.worktreeCreates.length, 0, "no worktree is created");
});

test("fork_turns with sessionID allows 0 or omitted and rejects positive values for running and idle children", async (t) => {
  resetState();
  const fake = fakeContext();
  fake.addSession({ id: "ses_parent" });
  const gate = deferred();
  const continueGate = deferred();
  fake.setOnPrompt(async (session, text) => {
    if (text === "Next.") await continueGate.promise;
    else await gate.promise;
    if (text !== "Steer.") {
      session.messages.push(assistant("done"));
      session.outcome = "succeeded";
    }
  });
  try {
    const { tool } = await setupPlugin(t, fake);
    await tool("subagent").execute(
      { agent: "general", description: "work", prompt: "Start." },
      toolContext("ses_parent"),
    );
    for (const fork_turns of [1, 10]) {
      await assert.rejects(
        tool("subagent").execute(
          {
            agent: "general",
            description: "work",
            prompt: "Again.",
            sessionID: "ses_child1",
            fork_turns,
          },
          toolContext("ses_parent"),
        ),
        /fork_turns only applies when starting a new subagent/,
      );
    }
    for (const invalid of [
      { isolation: "worktree" },
      { capability: "read-only" },
    ] as const) {
      await assert.rejects(
        tool("subagent").execute(
          {
            agent: "general",
            description: "work",
            prompt: "Again.",
            sessionID: "ses_child1",
            ...invalid,
          },
          toolContext("ses_parent"),
        ),
        /isolation and capability only apply when starting a new subagent/,
      );
    }
    assert.equal(
      fake.prompts.some((prompt) => prompt.delivery === "steer"),
      false,
      "rejected calls do not steer the running child",
    );
    const steered = await tool("subagent").execute(
      {
        agent: "general",
        description: "work",
        prompt: "Steer.",
        sessionID: "ses_child1",
        fork_turns: 0,
        isolation: "none",
        capability: "all",
      },
      toolContext("ses_parent"),
    );
    assert.deepEqual(steered.metadata, {
      sessionID: "ses_child1",
      status: "running",
    });
    const steerPrompt = fake.prompts.find(
      (prompt) =>
        prompt.sessionID === "ses_child1" && prompt.delivery === "steer",
    );
    assert.ok(steerPrompt, "the running child receives the steer prompt");
    assert.equal(steerPrompt.text, "Steer.");

    gate.resolve();
    await settleWork(fake);
    let status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) completed/,
      "the steered child is recorded as completed",
    );
    for (const fork_turns of [1, 10]) {
      await assert.rejects(
        tool("subagent").execute(
          {
            agent: "general",
            description: "work",
            prompt: "Again.",
            sessionID: "ses_child1",
            fork_turns,
          },
          toolContext("ses_parent"),
        ),
        /fork_turns only applies when starting a new subagent/,
      );
    }
    for (const invalid of [
      { isolation: "worktree" },
      { capability: "read-only" },
    ] as const) {
      await assert.rejects(
        tool("subagent").execute(
          {
            agent: "general",
            description: "work",
            prompt: "Again.",
            sessionID: "ses_child1",
            ...invalid,
          },
          toolContext("ses_parent"),
        ),
        /isolation and capability only apply when starting a new subagent/,
      );
    }
    assert.equal(
      fake.prompts.some((prompt) => prompt.text === "Again."),
      false,
      "rejected idle calls do not prompt the child",
    );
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
    assert.equal(
      "fork" in continued.metadata,
      false,
      "continued children have no fork stats",
    );
    const continuedPrompt = fake.prompts.find(
      (prompt) => prompt.sessionID === "ses_child1" && prompt.text === "Next.",
    );
    assert.ok(continuedPrompt, "continuing prompts the child");
    status = await tool("subagent_status").execute(
      {},
      toolContext("ses_parent"),
    );
    assert.match(
      status.content,
      /ses_child1 \(general\) running/,
      "continuing starts a new run",
    );
    continueGate.resolve();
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
  } finally {
    gate.resolve();
    continueGate.resolve();
  }
});
