import type { Plugin } from "@opencode/plugin";
import { latestError, type ContextMessage } from "./messages.ts";
import type { WorktreeInfo } from "./worktree.ts";

export type Ctx = Plugin.Context;
export type ChildStatus =
  "running" | "waiting" | "completed" | "failed" | "cancelled";
export type ResultState = "completed" | "error" | "cancelled";

export interface ChildRecord {
  id: string;
  parentID: string;
  agent: string;
  description: string;
  status: ChildStatus;
  /** The question a waiting child asked its parent. */
  question?: string;
  worktree?: WorktreeInfo;
  createdAt: number;
  updatedAt: number;
}

const STORAGE_PREFIX = "child/";
const WATCH_RETRIES = 3;
const WATCH_RETRY_DELAY_MS = 1_000;
const defaultWatchRetryDelay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
let watchRetryDelay = defaultWatchRetryDelay;

/** Replaces the wait between watcher retries; pass undefined to restore the default delay. */
export function setWatchRetryDelay(delay?: (ms: number) => Promise<void>) {
  watchRetryDelay = delay ?? defaultWatchRetryDelay;
}

const activeWatchers = new Set<Promise<void>>();

/** Waits for active completion watchers to finish, so callers can observe settled work. */
export async function settleWatchers() {
  while (activeWatchers.size) await Promise.all([...activeWatchers]);
}

interface State {
  records: Map<string, ChildRecord>;
  loading?: Promise<void>;
  /** Children whose current run has a completion watcher. */
  watching: Set<string>;
  /** Last child-status snapshot shown per parent, used to flag repeated status checks. */
  statusSnapshots: Map<string, string>;
  /** Live plugin instances, one per location, used when a watcher's own instance has gone away. */
  contexts: Set<Ctx>;
  /** Event IDs already handled, so each instance's event stream doesn't repeat work. */
  seenEvents: Set<string>;
}

/**
 * OpenCode runs one plugin instance per location and unloads idle ones, but every instance shares the server process,
 * its event bus, and this plugin's storage. The state lives on `globalThis` so instances agree on which child has a
 * watcher, and in storage so a restart can pick up children that were still running.
 */
const KEY = Symbol.for("opencode-smart-subagents/state/v1");
const globalState = globalThis as typeof globalThis & { [KEY]?: State };

export function state(): State {
  globalState[KEY] ??= {
    records: new Map(),
    watching: new Set(),
    statusSnapshots: new Map(),
    contexts: new Set(),
    seenEvents: new Set(),
  };
  return globalState[KEY]!;
}

export const PLUGIN_ID = "opencode-smart-subagents";
export const warn = (message: string) =>
  console.warn(`[${PLUGIN_ID}] ${message}`);

export async function save(ctx: Ctx, record: ChildRecord) {
  record.updatedAt = Date.now();
  state().records.set(record.id, record);
  await ctx.storage.set(
    `${STORAGE_PREFIX}${record.id}`,
    JSON.parse(JSON.stringify(record)),
  );
}

/** Loads stored children once per process and resumes watching the ones that were still running. */
export function load(ctx: Ctx): Promise<void> {
  const shared = state();
  shared.loading ??= (async () => {
    let after: string | undefined;
    do {
      const page = await ctx.storage.scan({
        prefix: STORAGE_PREFIX,
        ...(after ? { after } : {}),
        limit: 500,
      });
      for (const entry of page.entries) {
        const record = entry.value as unknown as ChildRecord;
        if (
          record &&
          typeof record.id === "string" &&
          !shared.records.has(record.id)
        )
          shared.records.set(record.id, record);
      }
      after = page.next;
    } while (after);
    for (const record of shared.records.values())
      if (record.status === "running") watch(ctx, record.id);
  })().catch((error) => {
    shared.loading = undefined;
    warn(`could not load stored subagents: ${String(error)}`);
  });
  return shared.loading;
}

export const children = (parentID: string) =>
  [...state().records.values()].filter(
    (record) => record.parentID === parentID,
  );

/** Records a parent's current child-status snapshot and returns true when it matches the previous status check. */
export function recordStatusCheck(parentID: string): boolean {
  const shared = state();
  const snapshot = children(parentID)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((record) => `${record.id}:${record.status}:${record.question ?? ""}`)
    .join("\n");
  const unchanged = shared.statusSnapshots.get(parentID) === snapshot;
  shared.statusSnapshots.set(parentID, snapshot);
  if (shared.statusSnapshots.size > 1_000)
    shared.statusSnapshots.delete(shared.statusSnapshots.keys().next().value!);
  return unchanged;
}

function liveContext(preferred: Ctx): Ctx | undefined {
  const contexts = state().contexts;
  if (contexts.has(preferred)) return preferred;
  return contexts.values().next().value;
}

/** The outcome of a child's last run, read once it is idle. */
export async function outcome(
  ctx: Ctx,
  record: ChildRecord,
): Promise<ResultState> {
  const [info, messages] = await Promise.all([
    ctx.session.get({ sessionID: record.id }),
    ctx.session.context({ sessionID: record.id }) as Promise<ContextMessage[]>,
  ]);
  // The newest assistant message describes the run that just ended; the session outcome can still describe an
  // earlier run while a shutdown interrupts this one.
  const error = latestError(messages);
  const interrupted =
    info.outcome === "interrupted" ||
    (error !== undefined && /\baborted\b|interrupted/i.test(error));
  if (interrupted) return "cancelled";
  if (error !== undefined || info.outcome === "failed") return "error";
  return "completed";
}

const statusOf = (result: ResultState): ChildStatus =>
  result === "completed"
    ? "completed"
    : result === "error"
      ? "failed"
      : "cancelled";

/** Records the final child status. OpenCode reports the settled child session to its parent itself. */
async function recordOutcome(ctx: Ctx, record: ChildRecord) {
  const status = statusOf(await outcome(ctx, record));
  const previous = record.status;
  record.status = status;
  try {
    await save(ctx, record);
  } catch (error) {
    record.status = previous;
    throw error;
  }
}

/**
 * Waits for a child to go idle, then records its final status. Outcome reads and saves retry while the watcher
 * stays registered, so a failure cannot start a second concurrent watcher. One watcher per child: OpenCode's wait
 * follows runs that start while it waits, such as a steer. A child waiting on its question keeps its waiting
 * status, because the question already reached the parent.
 */
export function watch(ctx: Ctx, id: string) {
  const shared = state();
  if (shared.watching.has(id)) return;
  shared.watching.add(id);
  const task = (async () => {
    let current: Ctx | undefined = ctx;
    for (let attempt = 0; ; attempt++) {
      try {
        await current!.session.wait({ sessionID: id });
        break;
      } catch (error) {
        current = liveContext(ctx);
        if (!current || attempt + 1 >= WATCH_RETRIES) throw error;
        await watchRetryDelay(WATCH_RETRY_DELAY_MS);
      }
    }
    const record = shared.records.get(id);
    if (!record || record.status !== "running") return;
    for (let attempt = 0; ; attempt++) {
      try {
        await recordOutcome(liveContext(current!) ?? current!, record);
        break;
      } catch (error) {
        current = liveContext(current!) ?? current;
        if (attempt + 1 >= WATCH_RETRIES) throw error;
        await watchRetryDelay(WATCH_RETRY_DELAY_MS);
      }
    }
  })()
    .catch((error) => warn(`could not update subagent ${id}: ${String(error)}`))
    .finally(() => {
      shared.watching.delete(id);
      activeWatchers.delete(task);
    });
  activeWatchers.add(task);
}

/**
 * A run of a known child that the plugin did not start, such as one started through the server API, gets a
 * watcher too, so its status is still recorded.
 */
export function handleEvent(
  ctx: Ctx,
  event: { id?: string; type: string; data?: unknown },
) {
  if (event.type !== "session.execution.started") return;
  const shared = state();
  if (event.id) {
    if (shared.seenEvents.has(event.id)) return;
    shared.seenEvents.add(event.id);
    if (shared.seenEvents.size > 1_000)
      shared.seenEvents.delete(shared.seenEvents.values().next().value!);
  }
  const id = (event.data as { sessionID?: unknown } | undefined)?.sessionID;
  if (typeof id !== "string") return;
  const record = shared.records.get(id);
  if (!record || shared.watching.has(id)) return;
  if (record.status !== "running" || record.question) {
    record.status = "running";
    record.question = undefined;
    void save(ctx, record).catch((error) =>
      warn(`could not save subagent ${id}: ${String(error)}`),
    );
  }
  watch(ctx, id);
}
