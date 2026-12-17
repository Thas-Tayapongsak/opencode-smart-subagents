import { children, load, save, state, type Ctx } from "./coordinator.ts";
import * as text from "./prompt.ts";
import { stringField } from "./tool-spec.ts";
import type { ChildActions, ToolInfo } from "./child-actions.ts";

/** Tools a child uses to talk to its parent and peers. */
export function createChildTools(ctx: Ctx, actions: ChildActions) {
  async function requireChild(sessionID: string) {
    await load(ctx);
    const record = state().records.get(sessionID);
    if (!record) throw new Error("Only subagents can use this tool.");
    return record;
  }

  const messageParent: ToolInfo = {
    name: "message_parent",
    description: text.MESSAGE_PARENT_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: { message: stringField(text.PARAM.update) },
      required: ["message"],
    },
    async execute(input, context) {
      const record = await requireChild(context.sessionID);
      const body = (input as { message?: unknown }).message;
      if (typeof body !== "string" || !body.trim())
        throw new Error("message is required.");
      await ctx.session.synthetic({
        sessionID: record.parentID,
        description: record.description,
        text: text.updateMessage(record, body.trim()),
        metadata: { source: "subagent-update", childID: record.id },
        delivery: "steer",
        resume: false,
      });
      return { content: "Sent to your parent. Keep working." };
    },
  };

  const askParent: ToolInfo = {
    name: "ask_parent",
    description: text.ASK_PARENT_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: { question: stringField(text.PARAM.question) },
      required: ["question"],
    },
    async execute(input, context) {
      const record = await requireChild(context.sessionID);
      const question = (input as { question?: unknown }).question;
      if (typeof question !== "string" || !question.trim())
        throw new Error("question is required.");
      record.status = "waiting";
      record.question = question.trim();
      await save(ctx, record);
      await ctx.session.synthetic({
        sessionID: record.parentID,
        description: record.description,
        text: text.questionMessage(record, record.question),
        metadata: { source: "subagent-question", childID: record.id },
        delivery: "steer",
      });
      return {
        content:
          "Your parent has the question. End your turn now; the answer will arrive as your next message.",
      };
    },
  };

  const listPeers: ToolInfo = {
    name: "list_peers",
    description: text.LIST_PEERS_DESCRIPTION,
    options: { codemode: false },
    input: { type: "object", properties: {} },
    async execute(_input, context) {
      const record = await requireChild(context.sessionID);
      const peers = children(record.parentID).filter(
        (peer) => peer.id !== record.id,
      );
      if (peers.length === 0) return { content: "You have no peers." };
      return {
        content: peers
          .map(
            (peer) =>
              `- ${peer.id} (${peer.agent}) ${peer.status}: ${peer.description}`,
          )
          .join("\n"),
      };
    },
  };

  const messagePeer: ToolInfo = {
    name: "message_peer",
    description: text.MESSAGE_PEER_DESCRIPTION,
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        sessionID: stringField(text.PARAM.peer),
        message: stringField(text.PARAM.peerMessage),
      },
      required: ["sessionID", "message"],
    },
    async execute(input, context) {
      const record = await requireChild(context.sessionID);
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
      const peer = state().records.get(sessionID);
      if (!peer || peer.parentID !== record.parentID || peer.id === record.id)
        throw new Error(`Session ${sessionID} is not one of your peers.`);
      await actions.steer(peer, text.peerMessage(record, body.trim()));
      return { content: `Sent to ${peer.id}.` };
    },
  };

  return { messageParent, askParent, listPeers, messagePeer };
}
