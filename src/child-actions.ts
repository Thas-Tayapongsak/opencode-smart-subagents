import * as path from "node:path";
import { childRules } from "./capability.ts";
import {
  load,
  save,
  state,
  watch,
  type ChildRecord,
  type Ctx,
} from "./coordinator.ts";
import {
  buildChildPrompt,
  forkTranscript,
  type ContextMessage,
} from "./messages.ts";
import { parseModelRef, type ModelRef } from "./options.ts";
import * as text from "./prompt.ts";
import type { SpawnSpec } from "./tool-spec.ts";
import { cleanRepoRoot, describeWorktree } from "./worktree.ts";

type ToolEditor = Parameters<Parameters<Ctx["tool"]["transform"]>[0]>[0];
export type ToolInfo = Parameters<ToolEditor["add"]>[0];
export type ToolContext = Parameters<ToolInfo["execute"]>[1];
type SessionInfo = Awaited<ReturnType<Ctx["session"]["get"]>>;
type AgentInfo = NonNullable<Awaited<ReturnType<Ctx["agent"]["get"]>>["data"]>;

const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "subagent";

/** Converts a target path to the edit permission resource OpenCode expects for `parent`. */
export function editResource(
  parent: SessionInfo,
  repoRoot: string,
  target: string,
): string {
  const absolute = path.resolve(target);
  const relativeToRoot = path.relative(path.resolve(repoRoot), absolute);
  const insideRoot =
    relativeToRoot === "" ||
    (relativeToRoot !== ".." &&
      !relativeToRoot.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativeToRoot));
  if (!insideRoot) return absolute.split(path.sep).join("/");
  const relative = path.relative(
    path.resolve(parent.location.directory),
    absolute,
  );
  return (relative || ".").split(path.sep).join("/");
}

export interface Prepared {
  spec: SpawnSpec;
  agent: AgentInfo;
  model?: ModelRef;
  turns: number;
}

/** Child session operations bound to one plugin instance's context. */
export function createChildActions(ctx: Ctx) {
  const sessionCache = new Map<string, Promise<SessionInfo>>();
  const getSession = (sessionID: string) => {
    let cached = sessionCache.get(sessionID);
    if (!cached) {
      cached = ctx.session.get({ sessionID });
      cached.catch(() => sessionCache.delete(sessionID));
      sessionCache.set(sessionID, cached);
    }
    return cached;
  };

  /** True when the session is a child, which may not start or manage subagents. */
  const isChild = async (sessionID: string) =>
    state().records.has(sessionID) || !!(await getSession(sessionID)).parentID;

  async function requireParent(sessionID: string) {
    await load(ctx);
    const session = await ctx.session.get({ sessionID });
    if (session.parentID)
      throw new Error(
        "Subagents cannot start or manage subagents. Ask your parent with ask_parent instead.",
      );
    return session;
  }

  /** A child of `parentID`. Children started before the plugin loaded are adopted on first use. */
  async function ownChild(id: string, parentID: string): Promise<ChildRecord> {
    const known = state().records.get(id);
    if (known) {
      if (known.parentID !== parentID)
        throw new Error(`Session ${id} is not one of your subagents.`);
      return known;
    }
    const session = await ctx.session
      .get({ sessionID: id })
      .catch(() => undefined);
    if (!session || session.parentID !== parentID)
      throw new Error(`Session ${id} is not one of your subagents.`);
    const record: ChildRecord = {
      id,
      parentID,
      agent: session.agent ?? "subagent",
      description: session.title ?? id,
      status: "completed",
      createdAt: session.time.created,
      updatedAt: Date.now(),
    };
    await save(ctx, record);
    return record;
  }

  async function resolveModel(input: string): Promise<ModelRef> {
    const ref = parseModelRef(input);
    if (!ref)
      throw new Error(
        `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
      );
    const models = (await ctx.model.list()).data;
    const model = models.find(
      (item) => item.providerID === ref.providerID && item.id === ref.id,
    );
    if (!model)
      throw new Error(`Model "${ref.providerID}/${ref.id}" is not available.`);
    if (
      ref.variant !== undefined &&
      !model.variants.some((variant) => variant.id === ref.variant)
    ) {
      const available = model.variants.map((variant) => variant.id).join(", ");
      throw new Error(
        `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}".${available ? ` Available: ${available}.` : " Omit the variant."}`,
      );
    }
    return ref;
  }

  async function resolveAgent(id: string) {
    const agent = (await ctx.agent.get({ agentID: id }).catch(() => undefined))
      ?.data;
    if (!agent) throw new Error(`Unknown agent: ${id}`);
    if (agent.mode === "primary")
      throw new Error(`Agent ${id} cannot run as a subagent.`);
    return agent;
  }

  async function assertPermission(
    context: ToolContext,
    request: {
      action: "subagent" | "edit";
      resources: string[];
      save: string[];
    },
  ) {
    await ctx.permission.assert({
      ...request,
      sessionID: context.sessionID,
      agent: context.agent,
      source: { type: "tool", messageID: context.messageID, id: context.id },
    });
  }

  async function assertAllowed(context: ToolContext, agentID: string) {
    await assertPermission(context, {
      action: "subagent",
      resources: [agentID],
      save: [agentID],
    });
  }

  async function assertEdit(context: ToolContext, resources: string[]) {
    await assertPermission(context, { action: "edit", resources, save: ["*"] });
  }

  async function prepare(
    context: ToolContext,
    spec: SpawnSpec,
  ): Promise<Prepared> {
    const agent = await resolveAgent(spec.agent);
    await assertAllowed(context, agent.id);
    return {
      spec,
      agent,
      model: spec.model ? await resolveModel(spec.model) : undefined,
      turns: spec.fork_turns,
    };
  }

  /** Asks once for edit permission on the source checkout when any prepared task creates a worktree. */
  async function assertWorktreeEdit(
    parent: SessionInfo,
    prepared: Prepared[],
    context: ToolContext,
  ) {
    if (!prepared.some((item) => item.spec.isolation === "worktree")) return;
    const repoRoot = await cleanRepoRoot(parent.location.directory);
    const resources = [editResource(parent, repoRoot, repoRoot)];
    await assertEdit(context, resources);
  }

  /** Creates the child session and records it; the caller sends the first prompt. */
  async function create(parent: SessionInfo, prepared: Prepared) {
    const { spec, agent } = prepared;
    let worktree: ChildRecord["worktree"];
    if (spec.isolation === "worktree") {
      const repoRoot = await cleanRepoRoot(parent.location.directory);
      const created = await ctx.worktree.create({
        projectID: parent.projectID,
        name: `subagent-${slug(spec.description)}-${Date.now().toString(36)}`,
      });
      worktree = await describeWorktree(
        repoRoot,
        created.directory,
        parent.projectID,
      );
    }
    const transcript =
      prepared.turns === 0
        ? undefined
        : forkTranscript(
            (await ctx.session.context({
              sessionID: parent.id,
            })) as ContextMessage[],
            prepared.turns,
          );
    const fork = {
      messages: transcript?.messages ?? 0,
      characters: transcript?.characters ?? 0,
    };
    const model = prepared.model ?? agent.model ?? parent.model;
    // Explicit permissions replace the ones a child would inherit from its parent session, so carry those over first.
    const child = await ctx.session.create({
      parentID: parent.id,
      title: spec.description,
      agent: agent.id,
      ...(model ? { model } : {}),
      permissions: [
        ...(parent.permissions ?? []),
        ...childRules(spec.capability),
      ],
    });
    // OpenCode creates a child in its parent's location. The move goes through the child's inbox, so wait for it to
    // apply and confirm it before the first prompt; otherwise the first run would still work in the parent's checkout.
    if (worktree) {
      await ctx.session.move({
        sessionID: child.id,
        directory: worktree.path,
        delivery: "steer",
      });
      await ctx.session.wait({ sessionID: child.id });
      const moved = await ctx.session.get({ sessionID: child.id });
      if (moved.location.directory !== worktree.path) {
        await ctx.session
          .remove({ sessionID: child.id })
          .catch(() => undefined);
        await ctx.worktree
          .remove({
            projectID: worktree.projectID,
            directory: worktree.path,
            force: true,
          })
          .catch(() => undefined);
        throw new Error(
          `Could not move the subagent into its worktree ${worktree.path}; it is still in ${moved.location.directory}.`,
        );
      }
    }
    const record: ChildRecord = {
      id: child.id,
      parentID: parent.id,
      agent: agent.id,
      description: spec.description,
      status: "running",
      ...(worktree ? { worktree } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await save(ctx, record);
    const prompt = buildChildPrompt({
      prefix: text.CHILD_PROMPT_PREFIX,
      task: spec.prompt,
      transcript: transcript?.text,
    });
    return { record, prompt, model, fork };
  }

  /** Sends a prompt to a child and starts its completion watcher. */
  async function run(
    record: ChildRecord,
    prompt: string,
    extra: Record<string, unknown> = {},
  ) {
    try {
      await ctx.session.prompt({ sessionID: record.id, text: prompt });
    } catch (error) {
      record.status = "failed";
      await save(ctx, record);
      throw new Error(
        `Failed to prompt subagent ${record.id}: ${String(error)}`,
      );
    }
    watch(ctx, record.id);
    return {
      content: text.backgroundStarted(
        record.id,
        record.agent,
        record.worktree?.path,
      ),
      metadata: { sessionID: record.id, status: "running", ...extra },
    };
  }

  /** Steers a running child, answers its question, or starts its next turn; its watcher records the next status. */
  async function steer(record: ChildRecord, body: string) {
    record.status = "running";
    record.question = undefined;
    await save(ctx, record);
    await ctx.session.prompt({
      sessionID: record.id,
      text: body,
      delivery: "steer",
    });
    watch(ctx, record.id);
  }

  return {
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
  };
}

export type ChildActions = ReturnType<typeof createChildActions>;
