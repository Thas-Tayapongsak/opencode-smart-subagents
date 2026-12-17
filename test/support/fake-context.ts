import { after, beforeEach, type TestContext } from "node:test";
import {
  setWatchRetryDelay,
  settleWatchers,
  type Ctx,
} from "../../src/coordinator.ts";
import plugin from "../../src/index.ts";
import type { ContextMessage } from "../../src/messages.ts";

// ---------- helpers ----------

export const user = (text: string): ContextMessage => ({
  type: "user",
  text,
});
export const assistant = (
  text: string,
  completed = true,
  error?: unknown,
): ContextMessage =>
  ({
    type: "assistant",
    time: completed ? { completed: 1 } : {},
    content: [
      { type: "reasoning", text: "private" },
      { type: "text", text },
    ],
    ...(error ? { error } : {}),
  }) as ContextMessage;

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const STATE_KEY = Symbol.for("opencode-smart-subagents/state/v1");

export function resetState() {
  Reflect.deleteProperty(globalThis, STATE_KEY);
}

export async function captureWarnings<T>(run: () => Promise<T>) {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) =>
    warnings.push(args.map(String).join(" "));
  try {
    return { value: await run(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

export function usePluginTestHooks() {
  beforeEach(() => {
    resetState();
    setWatchRetryDelay(async () => {});
  });
  after(() => setWatchRetryDelay());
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

interface FakeOptions {
  storage?: Map<string, unknown>;
}

/** An in-memory stand-in for the parts of the OpenCode 2.5.1 plugin context the plugin uses. */
export function fakeContext(options: FakeOptions = {}) {
  const sessions = new Map<string, FakeSession>();
  const storage = options.storage ?? new Map<string, unknown>();
  const synthetic: {
    sessionID: string;
    description?: string;
    text: string;
    metadata?: Record<string, unknown>;
    resume?: boolean;
  }[] = [];
  const prompts: { sessionID: string; text: string; delivery?: string }[] = [];
  const waiters = new Map<string, Array<() => void>>();
  const busy = new Set<string>();
  const runs = new Set<Promise<void>>();
  const tools: any[] = [];
  const hooks: Record<string, (event: any) => unknown> = {};
  const skills: any[] = [];
  const permissionAssertions: any[] = [];
  const worktreeCreates: any[] = [];
  let onPermission: (input: any) => void | Promise<void> = () => undefined;
  let created = 0;
  let storageSetFailures = 0;
  let waitFailures = 0;
  let createWorktree: (
    input: any,
  ) => Promise<{ directory: string }> = async () => ({
    directory: "/wt",
  });
  /** What a child does when prompted; defaults to replying with a report. */
  let onPrompt: (
    session: FakeSession,
    text: string,
  ) => void | Promise<unknown> = (session) => {
    session.messages.push(assistant(`report from ${session.id}`));
    session.outcome = "succeeded";
  };

  const finish = (id: string) => {
    busy.delete(id);
    for (const resolve of waiters.get(id) ?? []) resolve();
    waiters.delete(id);
  };

  const ctx = {
    app: { name: "opencode", version: "2.5.1", channel: "local" },
    options: {},
    location: { directory: "/repo" },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => {
        if (storageSetFailures > 0) {
          storageSetFailures--;
          throw new Error("storage unavailable");
        }
        storage.set(key, value);
      },
      remove: async (key: string) => void storage.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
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
      context: async ({ sessionID }: { sessionID: string }) =>
        sessions.get(sessionID)!.messages,
      create: async (input: {
        parentID: string;
        title: string;
        agent: string;
      }) => {
        const id = `ses_child${++created}`;
        sessions.set(id, {
          id,
          parentID: input.parentID,
          agent: input.agent,
          title: input.title,
          messages: [],
          location: "/repo",
        });
        return { id };
      },
      prompt: async (input: {
        sessionID: string;
        text: string;
        delivery?: string;
      }) => {
        prompts.push(input);
        const session = sessions.get(input.sessionID)!;
        session.messages.push(user(input.text));
        busy.add(session.id);
        // The run ends only after the child's own work, including any tool calls it makes, has finished.
        const run = (async () => {
          try {
            await onPrompt(session, input.text);
          } finally {
            if (busy.has(session.id)) finish(session.id);
          }
        })();
        runs.add(run);
        void run.catch(() => undefined).finally(() => runs.delete(run));
        return {};
      },
      wait: async ({ sessionID }: { sessionID: string }) => {
        if (waitFailures > 0) {
          waitFailures--;
          throw new Error("session wait unavailable");
        }
        if (!busy.has(sessionID)) return;
        await new Promise<void>((resolve) => {
          waiters.set(sessionID, [...(waiters.get(sessionID) ?? []), resolve]);
        });
      },
      synthetic: async (input: {
        sessionID: string;
        text: string;
        metadata?: Record<string, unknown>;
        resume?: boolean;
      }) => {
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
      move: async ({
        sessionID,
        directory,
      }: {
        sessionID: string;
        directory: string;
      }) => {
        const session = sessions.get(sessionID);
        if (session) session.location = directory;
      },
      remove: async () => undefined,
      hook: async (name: string, callback: (event: any) => unknown) => {
        hooks[name] = callback;
        return { dispose: async () => undefined };
      },
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) =>
        agentID === "build"
          ? { data: { id: "build", mode: "primary" } }
          : agentID === "missing"
            ? Promise.reject(new Error("missing"))
            : { data: { id: agentID, mode: "subagent" } },
    },
    model: {
      list: async () => ({
        data: [{ providerID: "p", id: "cheap", variants: [{ id: "low" }] }],
      }),
    },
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
    skill: {
      transform: async (callback: (editor: any) => void) =>
        callback({ add: (skill: any) => skills.push(skill) }),
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    worktree: {
      create: async (input: any) => {
        worktreeCreates.push(input);
        return await createWorktree(input);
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
    addSession(session: Partial<FakeSession> & { id: string }) {
      sessions.set(session.id, { messages: [], location: "/repo", ...session });
    },
    setOnPrompt(handler: typeof onPrompt) {
      onPrompt = handler;
    },
    setPermission(handler: (input: any) => void | Promise<void>) {
      onPermission = handler;
    },
    failNextStorageSets(count: number) {
      storageSetFailures = count;
    },
    failNextWaits(count: number) {
      waitFailures = count;
    },
    setWorktreeCreate(handler: (input: any) => Promise<{ directory: string }>) {
      createWorktree = handler;
    },
    async settle() {
      while (runs.size) await Promise.all([...runs]);
    },
  };
}

export type FakeContext = ReturnType<typeof fakeContext>;

export const toolContext = (sessionID: string) => ({
  sessionID,
  agent: "build",
  messageID: "msg_1",
  id: "call_1",
  signal: new AbortController().signal,
  progress: async () => undefined,
});

export async function settleWork(fake: FakeContext) {
  await fake.settle();
  await settleWatchers();
}

export async function setupPlugin(
  t: TestContext,
  fake: FakeContext,
  options: unknown = {},
) {
  (fake.ctx as unknown as { options: unknown }).options = options;
  const { value: cleanup, warnings } = await captureWarnings(() =>
    plugin.setup(fake.ctx),
  );
  t.after(async () => {
    await settleWork(fake);
    if (typeof cleanup === "function") await cleanup();
  });
  const tool = (name: string) =>
    fake.tools.find((candidate) => candidate.name === name)!;
  return { tool, warnings };
}
