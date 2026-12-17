import * as path from "node:path";
import {
  createChildActions,
  editResource,
  type Prepared,
  type ToolInfo,
} from "./child-actions.ts";
import { createChildTools } from "./child-tools.ts";
import {
  children,
  recordStatusCheck,
  save,
  watch,
  type ChildRecord,
  type Ctx,
} from "./coordinator.ts";
import { latestReport, type ContextMessage } from "./messages.ts";
import * as text from "./prompt.ts";
import {
  optionalString,
  readSpec,
  spawnFields,
  stringField,
} from "./tool-spec.ts";
import {
  deleteWorktreeBranch,
  inspectWorktree,
  integrateWorktree,
  patchWorktree,
  WORKTREE_ACTIONS,
  worktreeChangedFiles,
  type WorktreeAction,
} from "./worktree.ts";

/** Plugin tools registered for one location, sharing the process-wide coordinator. */
export function createTools(ctx: Ctx) {
  const actions = createChildActions(ctx);
  const {
    isChild,
    requireParent,
    ownChild,
    resolveAgent,
    resolveModel,
    assertAllowed,
    assertEdit,
    prepare,
    assertWorktreeEdit,
    create,
    run,
    steer,
  } = actions;

  const executeSubagent: ToolInfo["execute"] = async (input, context) => {
    const parent = await requireParent(context.sessionID);
    const spec = readSpec(input);
    const continueID = optionalString(
      (input as { sessionID?: unknown }).sessionID,
    );
    await context.progress({ status: "running" });

    if (continueID) {
      if (spec.fork_turns !== 0) {
        throw new Error(
          `fork_turns only applies when starting a new subagent; omit fork_turns or pass 0 when continuing ${continueID}.`,
        );
      }
      if (
        spec.isolation === "worktree" ||
        (spec.capability !== undefined && spec.capability !== "all")
      ) {
        throw new Error(
          `isolation and capability only apply when starting a new subagent; omit them when continuing ${continueID}.`,
        );
      }
      const record = await ownChild(continueID, parent.id);
      if (record.status === "running") {
        // Like OpenCode's built-in tool, a running child takes the prompt mid-run and still sends one report.
        if (spec.agent !== record.agent || spec.model)
          throw new Error(
            `Subagent ${record.id} is running. Wait for its report before switching its agent or model.`,
          );
        await assertAllowed(context, record.agent);
        await steer(record, spec.prompt);
        return {
          content: text.steered("Steered", record.id),
          metadata: { sessionID: record.id, status: "running" },
        };
      }
      const agent = await resolveAgent(spec.agent);
      await assertAllowed(context, agent.id);
      const model = spec.model
        ? await resolveModel(spec.model)
        : agent.id !== record.agent
          ? agent.model
          : undefined;
      if (agent.id !== record.agent)
        await ctx.session.switchAgent({
          sessionID: record.id,
          agent: agent.id,
        });
      if (model) await ctx.session.switchModel({ sessionID: record.id, model });
      record.agent = agent.id;
      record.status = "running";
      record.question = undefined;
      await save(ctx, record);
      await context.progress({ sessionID: record.id, status: "running" });
      return run(record, spec.prompt);
    }

    const prepared = await prepare(context, spec);
    await assertWorktreeEdit(parent, [prepared], context);
    const { record, prompt, fork } = await create(parent, prepared);
    await context.progress({ sessionID: record.id, status: "running" });
    return run(record, prompt, { fork });
  };

  const subagentInput = {
    type: "object",
    properties: {
      ...spawnFields,
      sessionID: stringField(text.PARAM.sessionID),
    },
    required: ["agent", "description", "prompt"],
  } as const;

  const subagent: ToolInfo = {
    name: "subagent",
    description: text.withSubagentDelta(text.SUBAGENT_FALLBACK_DESCRIPTION),
    options: { codemode: false },
    input: subagentInput,
    execute: executeSubagent,
  };

  const batch: ToolInfo = {
    name: "subagent_batch",
    description: text.BATCH_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          description: text.PARAM.tasks,
          items: {
            type: "object",
            properties: spawnFields,
            required: ["agent", "description", "prompt"],
          },
        },
      },
      required: ["tasks"],
    },
    async execute(input, context) {
      const parent = await requireParent(context.sessionID);
      const tasks = (input as { tasks?: unknown }).tasks;
      if (!Array.isArray(tasks) || tasks.length === 0)
        throw new Error("tasks must list at least one subagent.");
      const specs = tasks.map(readSpec);
      const prepared: Prepared[] = [];
      for (const spec of specs) prepared.push(await prepare(context, spec));
      await assertWorktreeEdit(parent, prepared, context);

      const started: ChildRecord[] = [];
      const forks: {
        sessionID: string;
        messages: number;
        characters: number;
      }[] = [];
      try {
        for (const item of prepared) {
          const { record, prompt, fork } = await create(parent, item);
          started.push(record);
          forks.push({ sessionID: record.id, ...fork });
          await ctx.session.prompt({ sessionID: record.id, text: prompt });
          watch(ctx, record.id);
        }
      } catch (error) {
        for (const record of started) {
          await ctx.session
            .interrupt({ sessionID: record.id })
            .catch(() => undefined);
          record.status = "cancelled";
          await save(ctx, record).catch(() => undefined);
        }
        throw new Error(
          `No subagents were left running: starting ${prepared[started.length]?.spec.description ?? "one"} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const lines = started.map(
        (record) =>
          `- ${record.id} (${record.agent}${record.worktree ? `, worktree ${record.worktree.path}` : ""}): ${record.description}`,
      );
      return {
        content: text.batchStarted(lines),
        metadata: {
          sessionIDs: started.map((record) => record.id),
          status: "running",
          forks,
        },
      };
    },
  };

  const message: ToolInfo = {
    name: "subagent_message",
    description: text.MESSAGE_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        sessionID: stringField(text.PARAM.messageTarget),
        message: stringField(text.PARAM.subagentMessage),
      },
      required: ["sessionID", "message"],
    },
    async execute(input, context) {
      const parent = await requireParent(context.sessionID);
      const { sessionID, message: body } = input as {
        sessionID?: unknown;
        message?: unknown;
      };
      if (
        typeof sessionID !== "string" ||
        typeof body !== "string" ||
        !body.trim()
      )
        throw new Error("sessionID and message are required.");
      const record = await ownChild(sessionID, parent.id);
      await assertAllowed(context, record.agent);
      const verb =
        record.status === "waiting"
          ? "Answered"
          : record.status === "running"
            ? "Steered"
            : "Continued";
      await steer(record, body);
      return {
        content: text.steered(verb, record.id),
        metadata: { sessionID: record.id, status: "running" },
      };
    },
  };

  const status: ToolInfo = {
    name: "subagent_status",
    description: text.STATUS_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        sessionIDs: {
          type: "array",
          items: { type: "string" },
          description: text.PARAM.statusIDs,
        },
      },
    },
    async execute(input, context) {
      const parent = await requireParent(context.sessionID);
      const ids = (input as { sessionIDs?: unknown }).sessionIDs;
      const named = Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string")
        : [];
      for (const id of named) await ownChild(id, parent.id);
      const list = children(parent.id).sort(
        (a, b) => a.createdAt - b.createdAt,
      );
      if (list.length === 0) return { content: "You have no subagents." };
      const unchanged = recordStatusCheck(parent.id);
      const now = Date.now();
      const lines: string[] = [];
      for (const record of list) {
        const minutes = Math.max(
          0,
          Math.round((now - record.createdAt) / 60_000),
        );
        lines.push(
          `- ${record.id} (${record.agent}) ${record.status}, started ${minutes}m ago: ${record.description}${record.worktree ? ` [worktree ${record.worktree.path}]` : ""}`,
        );
        if (record.question) lines.push(`  Question: ${record.question}`);
        if (named.includes(record.id)) {
          const messages = (await ctx.session.context({
            sessionID: record.id,
          })) as ContextMessage[];
          const latest = latestReport(messages);
          lines.push(
            latest
              ? `  Latest output:\n${latest.slice(-4_000).replace(/^/gm, "    ")}`
              : "  No output yet.",
          );
        }
      }
      const content = lines.join("\n");
      return {
        content: unchanged
          ? `${content}\n\n${text.STATUS_UNCHANGED_NOTE}`
          : content,
      };
    },
  };

  const stop: ToolInfo = {
    name: "subagent_stop",
    description: text.STOP_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        sessionIDs: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: text.PARAM.stopIDs,
        },
      },
      required: ["sessionIDs"],
    },
    async execute(input, context) {
      const parent = await requireParent(context.sessionID);
      const ids = (input as { sessionIDs?: unknown }).sessionIDs;
      if (!Array.isArray(ids) || ids.length === 0)
        throw new Error("sessionIDs must list at least one subagent.");
      const lines: string[] = [];
      for (const id of ids) {
        if (typeof id !== "string") continue;
        const record = await ownChild(id, parent.id);
        if (record.status !== "running" && record.status !== "waiting") {
          lines.push(`${id}: not running (${record.status}).`);
          continue;
        }
        await ctx.session.interrupt({ sessionID: id });
        if (record.status === "waiting") {
          record.status = "cancelled";
          record.question = undefined;
          await save(ctx, record);
        }
        lines.push(`${id}: stopped.`);
      }
      return { content: lines.join("\n") };
    },
  };

  const apply: ToolInfo = {
    name: "subagent_apply",
    description: text.APPLY_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        sessionID: stringField(text.PARAM.applyTarget),
        action: {
          type: "string",
          enum: WORKTREE_ACTIONS,
          description: text.PARAM.applyAction,
        },
      },
      required: ["sessionID"],
    },
    async execute(input, context) {
      const parent = await requireParent(context.sessionID);
      const { sessionID, action: rawAction } = input as {
        sessionID?: unknown;
        action?: unknown;
      };
      if (typeof sessionID !== "string")
        throw new Error("sessionID is required.");
      const action = (rawAction ?? "patch") as WorktreeAction;
      if (!WORKTREE_ACTIONS.includes(action))
        throw new Error(
          `action must be one of ${WORKTREE_ACTIONS.join(", ")}.`,
        );
      const record = await ownChild(sessionID, parent.id);
      const worktree = record.worktree;
      if (!worktree)
        throw new Error(`Subagent ${sessionID} has no isolated worktree.`);
      if (
        (record.status === "running" || record.status === "waiting") &&
        action !== "inspect"
      ) {
        throw new Error(
          `Subagent ${sessionID} is still active; wait for its report, answer it, or stop it before ${action}.`,
        );
      }

      if (action === "inspect") {
        const result = await inspectWorktree(worktree);
        const files = result.files.length ? `\n${result.files.join("\n")}` : "";
        return {
          content: `${sessionID}: ${result.files.length} changed file(s), ${result.commits.length} commit(s), uncommitted changes: ${result.dirty ? "yes" : "no"}. Worktree ${worktree.path}, branch ${worktree.branch}.${files}`,
          metadata: { sessionID, action, ...result },
        };
      }
      if (action === "discard") {
        await assertEdit(context, [
          editResource(parent, worktree.repoRoot, worktree.path),
        ]);
        await ctx.worktree.remove({
          projectID: worktree.projectID,
          directory: worktree.path,
          force: true,
        });
        await deleteWorktreeBranch(worktree);
        record.worktree = undefined;
        await save(ctx, record);
        return {
          content: `Discarded the worktree ${worktree.path} and branch ${worktree.branch} of ${sessionID}.`,
          metadata: { sessionID, action },
        };
      }
      const files = await worktreeChangedFiles(worktree, action);
      if (files.length > 0) {
        const resources = new Set(
          files.map((file) =>
            editResource(
              parent,
              worktree.repoRoot,
              path.resolve(worktree.repoRoot, file),
            ),
          ),
        );
        await assertEdit(context, [...resources]);
      }
      const result =
        action === "patch"
          ? await patchWorktree(worktree)
          : await integrateWorktree(worktree, action, record.description);
      return {
        content: result.changed
          ? `${action} applied ${result.files.length} file(s) from ${sessionID} to ${worktree.repoRoot}:\n${result.files.join("\n")}`
          : `${sessionID} has no changes to ${action}.`,
        metadata: { sessionID, action, ...result },
      };
    },
  };

  const { messageParent, askParent, listPeers, messagePeer } = createChildTools(
    ctx,
    actions,
  );

  return {
    tools: [
      subagent,
      batch,
      message,
      status,
      stop,
      apply,
      messageParent,
      askParent,
      listPeers,
      messagePeer,
    ],
    isChild,
  };
}
