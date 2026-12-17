/** Every string the model reads: tool and parameter descriptions, tool results, and injected guidance. */

export const PARENT_TOOLS = ["subagent", "subagent_batch", "subagent_message", "subagent_status", "subagent_stop", "subagent_apply"] as const;
export const CHILD_TOOLS = ["message_parent", "ask_parent", "list_peers", "message_peer"] as const;

/** Shared background-return and wait rule used by the launcher tool descriptions. */
export const SPAWN_CORE =
  "Returns immediately; each report arrives later as a message and wakes you. Waiting means ending your turn: never run sleep commands, timers, or polling loops, and use subagent_status only when a snapshot is needed, not repeatedly to wait.";

export const SUBAGENT_FALLBACK_DESCRIPTION = [
  "Start a subagent in a child session, or continue one by passing its sessionID.",
  "Delegate only when the user asks for subagents, delegation, or parallel work.",
  "A new child sees only its prompt unless fork_turns is positive, so state the goal, relevant paths and facts, allowed scope, and the report you expect.",
].join(" ");

/** Plugin-specific additions appended to the host subagent description, or to the fallback description. */
export const SUBAGENT_DELTA = [
  SPAWN_CORE,
  'fork_turns copies recent parent exchanges into a new child; isolation "worktree" runs concurrent writers in an isolated checkout; capability narrows edits and shell access.',
  "While it works, a child can send updates and questions. Use subagent_message to answer it, steer a running child, correct scope, or relay user instructions; do not tell a running child to hurry or wrap up on your own, only when the user asks.",
].join(" ");

/** Appends the plugin delta once, leaving an existing host description and any earlier append intact. */
export function withSubagentDelta(description: string) {
  return description.includes(SUBAGENT_DELTA) ? description : `${description}\n\n${SUBAGENT_DELTA}`;
}

export const BATCH_DESCRIPTION = [
  "Start several independent new subagents at once; tasks lists their spawn inputs. If one fails to start, already-started children are interrupted and the call returns an error.",
  SPAWN_CORE,
].join(" ");

/** Always-visible guidance injected into parent sessions. */
export const PARENT_SYSTEM_NOTE =
  "Waiting for subagents means ending your turn; report messages wake you. End with a one-line status when no independent work remains. Do not call subagent_status repeatedly, run sleep commands or timers, or tell running children to hurry or wrap up on your own.";

export const PARAM = {
  agent: "Subagent to run, from the list of available subagents.",
  description: "Short 3-5 word label shown to the user.",
  prompt: "Complete task: goal, context, paths, scope, and the report you expect.",
  sessionID: "Continue this child session instead of starting a new one. A running child takes the prompt mid-run.",
  model:
    'Set only when the user asks for a specific model. Written as "providerID/modelID" or "providerID/modelID#variant". Default: the agent\'s model, otherwise yours.',
  forkTurns: "Copy recent parent context into a new child: integer 0 to 10, default 0. New child only.",
  isolation:
    'Use "worktree" only when concurrent writers would overlap: the child then works in its own git worktree, which needs a clean checkout. Default none.',
  capability:
    '"read-only" (no edits or shell), "execute" (shell but no edits), "read-write" (edits but no shell), or "all". Default: the agent\'s own permissions.',
  tasks: "The subagents to start.",
  messageTarget: "Child sessionID.",
  subagentMessage: "Answer, steer, or give the next task; do not tell a running child to hurry or wrap up on your own.",
  statusIDs: "Child sessionIDs whose latest output to include. Omit to list every child.",
  stopIDs: "Child sessionIDs to stop.",
  applyTarget: "SessionID of a child that ran with isolation worktree.",
  applyAction: "Default patch.",
  update: "The update or warning.",
  question: "The question, with the options you see when there are any.",
  peer: "Peer sessionID from list_peers.",
  peerMessage: "Message for the peer.",
} as const;

export const MESSAGE_DESCRIPTION =
  "Answer a child's question, steer it, correct scope, relay user instructions, or start an idle child's next turn. Reports arrive as messages. Do not tell a running child to hurry or wrap up on your own.";

export const STATUS_DESCRIPTION =
  "Show a snapshot of subagent status, pending questions, and named children's latest output. It never waits. Use it when the user asks, a child seems stuck, or a coordination decision needs it; reports arrive as messages.";

export const STOP_DESCRIPTION = "Stop running or waiting subagents. Their sessions and partial work are kept, and they can be continued later.";

export const APPLY_DESCRIPTION =
  "Inspect, patch, cherry-pick, merge, or permanently discard the worktree of a finished subagent. Cherry-pick and merge are tried in a temporary worktree first, so a conflict leaves your checkout unchanged.";

export const MESSAGE_PARENT_DESCRIPTION =
  "Send your parent a short update or warning and keep working. It reaches the parent at its next step and does not wake an idle parent.";

export const ASK_PARENT_DESCRIPTION =
  "Ask your parent a question you need answered to continue. After calling it, end your turn; the answer arrives as your next message.";

export const LIST_PEERS_DESCRIPTION = "List the other subagents your parent started, with their status.";

export const MESSAGE_PEER_DESCRIPTION =
  "Send a message to another subagent your parent started. It steers a running peer or starts an idle peer's next turn.";

export const CHILD_SYSTEM_NOTE = [
  "You are a subagent working for a parent session, which sees only your final message and the messages you send it.",
  "Make your final message a complete report: what you did, what you found, what you verified, and anything left open.",
  `You do not get these parent tools: ${PARENT_TOOLS.join(", ")}. When a decision belongs to the parent, ask with ask_parent and end your turn.`,
].join(" ");

export const CHILD_PROMPT_PREFIX = "You are a subagent spawned by another session.";

const attr = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/"/g, "'");

export type ResultState = "completed" | "error" | "cancelled";

export function resultMessage(child: { id: string; description: string }, state: ResultState, text: string) {
  return `<subagent sessionID="${child.id}" state="${state}" description="${attr(child.description)}">\n${text}\n</subagent>`;
}

export function questionMessage(child: { id: string; description: string }, question: string) {
  return [
    `<subagent_question sessionID="${child.id}" description="${attr(child.description)}">`,
    question,
    "</subagent_question>",
    "The subagent is waiting. Answer with subagent_message, or ask the user when the decision needs their authority.",
  ].join("\n");
}

export function updateMessage(child: { id: string; description: string }, update: string) {
  return `<subagent_update sessionID="${child.id}" description="${attr(child.description)}">\n${update}\n</subagent_update>`;
}

export function peerMessage(from: { id: string; description: string }, message: string) {
  return `<peer_message sessionID="${from.id}" description="${attr(from.description)}">\n${message}\n</peer_message>`;
}

const waitGuidance = (reports: "report message" | "report messages") =>
  `Continue only work independent of every running child; if none remains, end your turn now with a one-line status and wait for the ${reports} instead of calling subagent_status repeatedly. Do not run sleep or timer commands, and do not tell running children to hurry or wrap up on your own.`;

export const WAIT_FOR_REPORT = waitGuidance("report message");
export const WAIT_FOR_REPORTS = waitGuidance("report messages");

export const ACTIVE_CHILDREN_REMINDER =
  "Other subagents are still running; their reports arrive as messages. Review this report; if no new independent work remains, end your turn now instead of checking status repeatedly. Do not tell running children to hurry or wrap up on your own.";

export const WAITING_CHILDREN_REMINDER =
  "Other subagents are waiting for your answer; answer them with subagent_message. Review this report, and if no new independent work remains, end your turn instead of checking status repeatedly.";

export const STATUS_UNCHANGED_NOTE =
  "Note: no child state changed since the last check; end your turn and let report messages wake you; check again when the user asks, a child seems stuck, or a coordination decision depends on it.";

export function reportMessage(
  child: { id: string; description: string },
  state: ResultState,
  text: string,
  active: { running: boolean; waiting: boolean },
) {
  const report = resultMessage(child, state, text);
  const reminders = [
    ...(active.running ? [ACTIVE_CHILDREN_REMINDER] : []),
    ...(active.waiting ? [WAITING_CHILDREN_REMINDER] : []),
  ];
  return reminders.length ? [report, ...reminders].join("\n\n") : report;
}

export function batchStarted(lines: readonly string[]) {
  return [`Started ${lines.length} subagents:`, ...lines, `Each report will arrive as its own message. ${WAIT_FOR_REPORTS}`].join("\n");
}

export function backgroundStarted(id: string, agent: string, worktree?: string) {
  return [
    `Started subagent ${id} (${agent}${worktree ? `, worktree ${worktree}` : ""}).`,
    `Its report will arrive as a message. ${WAIT_FOR_REPORT}`,
  ].join("\n");
}

export function steered(verb: "Steered" | "Answered" | "Continued", id: string) {
  return `${verb} subagent ${id}. Its report will arrive as a message.`;
}

export const NO_TEXT = "Subagent completed without a text response.";
