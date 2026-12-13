import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { JsonSchemaObject, OodaTool, ToolCallContext, ToolExecutionResult } from "@unblocklabs/ooda-sdk";
import { parseService, type IMessageAdapter } from "./adapter.js";
import { expandHome } from "./config.js";
import { isNotStarted } from "./outbound.js";
import { resolveImsgBinary, type IMsgRpcClient } from "./rpc.js";
import { buildChatSelectorParams, normalizeHandle, parseIMessageTarget, targetChannelId, type IMessageTarget } from "./targets.js";
import type { IMsgChat } from "./types.js";

const run = promisify(execFile);
const string: JsonSchemaObject = { type: "string" };
const boolean: JsonSchemaObject = { type: "boolean" };
const positive: JsonSchemaObject = { type: "integer", minimum: 1 };
const partIndex: JsonSchemaObject = { type: "integer", minimum: 0, description: "Message part for multi-part messages (default 0)." };
const messageGuid: JsonSchemaObject = { type: "string", description: "GUID of the target message." };
const addressing: Record<string, JsonSchemaObject> = {
  target: { type: "string", description: "Phone, email, chat_guid:…, chat_identifier:…, chat_id:N or a bare chat GUID. Defaults to the current iMessage chat." },
  chatId: { type: ["integer", "string"], description: "chat.db chat_id (alternative to target)." },
};
const TAPBACKS = ["love", "like", "dislike", "laugh", "emphasize", "question"];

function schema(properties: Record<string, JsonSchemaObject>, required: string[] = []): JsonSchemaObject {
  return { type: "object", additionalProperties: false, properties, ...(required.length && { required }) };
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function required(params: Record<string, unknown>, key: string): string {
  const value = optionalString(params, key);
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function optionalInteger(params: Record<string, unknown>, key: string, min: number): number | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new Error(`${key} must be an integer >= ${min}`);
  return value;
}

function optionalBoolean(params: Record<string, unknown>, key: string): boolean | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
  return value;
}

/** Drops undefined keys so imsg never sees a parameter it did not ask for. */
function defined(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

function jsonResult(value: Record<string, unknown>): ToolExecutionResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
}

function chatMatches(chat: IMsgChat, target: IMessageTarget, region: string): boolean {
  switch (target.kind) {
    case "chat_id": return chat.id === target.chatId;
    case "chat_guid": return chat.guid === target.chatGuid;
    case "chat_identifier": return chat.identifier === target.chatIdentifier;
    case "handle": return !chat.is_group && Boolean(chat.identifier) && normalizeHandle(chat.identifier!, region) === target.to;
  }
}

export function createIMessageTools(adapter: IMessageAdapter): OodaTool[] {
  const cfg = () => adapter.config;

  function explicitTarget(params: Record<string, unknown>): IMessageTarget | undefined {
    const target = optionalString(params, "target");
    const chatId = typeof params.chatId === "string" && !params.chatId.trim() ? undefined : params.chatId;
    if (target && chatId !== undefined) throw new Error("Provide target or chatId, not both");
    if (chatId !== undefined) {
      const id = typeof chatId === "number" ? chatId : Number(String(chatId).trim());
      if (!Number.isSafeInteger(id) || id < 0) throw new Error("chatId must be a non-negative integer");
      return { kind: "chat_id", chatId: id };
    }
    return target ? parseIMessageTarget(target, cfg().region) : undefined;
  }

  function currentChannel(ctx: ToolCallContext): string | undefined {
    if (ctx.principal.medium === "imessage") return ctx.principal.channelId;
    const conversation = adapter.host.transcripts.getConversation(ctx.conversationId);
    return conversation?.medium === "imessage" ? conversation.nativeChannelId ?? undefined : undefined;
  }

  function resolveTarget(params: Record<string, unknown>, ctx: ToolCallContext): IMessageTarget {
    const explicit = explicitTarget(params);
    const current = currentChannel(ctx);
    if (cfg().toolScope === "current") {
      if (!current) throw new Error('toolScope "current": iMessage tools only work inside an iMessage conversation');
      const own = parseIMessageTarget(current, cfg().region);
      if (explicit && targetChannelId(explicit) !== targetChannelId(own)) throw new Error('toolScope "current" restricts iMessage tools to the current chat');
      return own;
    }
    if (explicit) return explicit;
    if (!current) throw new Error("target or chatId is required outside an iMessage conversation");
    return parseIMessageTarget(current, cfg().region);
  }

  function requireBridge(method: string, tool: string): void {
    if (!adapter.rpc.supports(method)) {
      throw new Error(`${tool} needs the imsg IMCore bridge (${method}), which is unavailable. Run \`imsg launch\` (SIP disabled), then check imsg_status.`);
    }
  }

  /** Calls imsg over the connection of the session's in-flight turn, so a reload never redirects it to another account. */
  async function call(method: string, params: Record<string, unknown>, ctx: ToolCallContext, mutation = false, client?: IMsgRpcClient) {
    client ??= await adapter.clientFor(ctx.sessionId, ctx.signal);
    const timeoutMs = mutation ? cfg().sendTimeoutMs : cfg().rpcTimeoutMs;
    return await client.request<Record<string, unknown> | null>(method, defined(params), { timeoutMs, signal: ctx.signal }) ?? {};
  }

  /** A bridge mutation whose watch echo (tapback row, edit update) must never start a turn. */
  async function mutate(method: string, params: Record<string, unknown>, ctx: ToolCallContext, fingerprint: string) {
    const client = await adapter.clientFor(ctx.sessionId, ctx.signal); // Before arming, so a scope change leaves no stale echo.
    const echo = adapter.expectEcho(fingerprint);
    try {
      const result = await call(method, params, ctx, true, client);
      echo.sent(typeof result.guid === "string" ? result.guid : undefined);
      return result;
    } catch (error) {
      if (isNotStarted(error)) echo.rejected();
      throw error;
    }
  }

  /** Defaults to the inbound message only when the tool targets the current chat. */
  function messageGuidFor(params: Record<string, unknown>, ctx: ToolCallContext): string {
    const guid = optionalString(params, "messageGuid")
      ?? (explicitTarget(params) || ctx.principal.medium !== "imessage" ? undefined : ctx.principal.messageId);
    if (!guid) throw new Error("messageGuid is required");
    return guid;
  }

  async function groupFallback(target: IMessageTarget, ctx: ToolCallContext): Promise<Record<string, unknown>> {
    const { chats } = await call("chats.list", {}, ctx) as { chats?: IMsgChat[] };
    const chat = (chats ?? []).find((candidate) => chatMatches(candidate, target, cfg().region));
    if (chat) return { chat, source: "chats.list" };
    if (target.kind !== "chat_id") throw new Error("Chat not found; try chatId from imsg_chats");
    const { cliPath, dbPath, rpcTimeoutMs } = cfg();
    const binary = resolveImsgBinary(cliPath) ?? cliPath;
    const args = ["group", "--chat-id", String(target.chatId), "--json", ...(dbPath ? ["--db", dbPath] : [])];
    const { stdout } = await run(binary, args, { timeout: rpcTimeoutMs, maxBuffer: Number.MAX_SAFE_INTEGER, signal: ctx.signal });
    return { chat: JSON.parse(stdout), source: "imsg group" };
  }

  return [
    {
      name: "imsg_status",
      label: "iMessage Status",
      description: "Report imsg readiness: macOS, chat.db access, IMCore bridge, supported methods and capabilities, with fix-it warnings.",
      readOnly: true,
      parameters: schema({}),
      async execute() {
        return jsonResult({ ...await adapter.preflight() });
      },
    },
    {
      name: "imsg_chats",
      label: "iMessage Chats",
      description: "List recent iMessage/SMS chats with their chat_id, GUID, identifier and participants.",
      readOnly: true,
      parameters: schema({ limit: positive, unreadOnly: boolean }),
      async execute(params, ctx) {
        if (cfg().toolScope === "current") throw new Error('toolScope "current" does not allow listing other chats');
        return jsonResult(await call("chats.list", {
          limit: optionalInteger(params, "limit", 1), unread_only: optionalBoolean(params, "unreadOnly"),
        }, ctx));
      },
    },
    {
      name: "imsg_history",
      label: "iMessage History",
      description: "Read recent messages in a chat, or search messages with query (optionally scoped by target/chatId).",
      readOnly: true,
      parameters: schema({
        ...addressing, limit: positive, participants: { type: "array", items: string }, start: string, end: string,
        attachments: boolean, query: string, match: { type: "string", description: "Search match mode understood by imsg (e.g. contains, exact)." },
      }),
      async execute(params, ctx) {
        const query = optionalString(params, "query");
        const limit = optionalInteger(params, "limit", 1);
        if (query) {
          const target = cfg().toolScope === "current" ? resolveTarget(params, ctx) : explicitTarget(params);
          return jsonResult(await call("messages.search", {
            ...(target && buildChatSelectorParams(target)), query, match: optionalString(params, "match"), limit,
          }, ctx));
        }
        const participants = params.participants;
        if (participants !== undefined && (!Array.isArray(participants) || !participants.every((item) => typeof item === "string"))) {
          throw new Error("participants must be an array of strings");
        }
        return jsonResult(await call("messages.history", {
          ...buildChatSelectorParams(resolveTarget(params, ctx)), limit, participants,
          start: optionalString(params, "start"), end: optionalString(params, "end"), attachments: optionalBoolean(params, "attachments"),
        }, ctx));
      },
    },
    {
      name: "imsg_group",
      label: "iMessage Group",
      description: "Inspect a chat's identity and participants.",
      readOnly: true,
      parameters: schema(addressing),
      async execute(params, ctx) {
        const target = resolveTarget(params, ctx);
        if (adapter.rpc.supports("chats.get")) return jsonResult({ ...await call("chats.get", buildChatSelectorParams(target), ctx), source: "chats.get" });
        return jsonResult(await groupFallback(target, ctx));
      },
    },
    {
      name: "imsg_send",
      label: "iMessage Send",
      description: "Send text and/or a file. replyTo, effect and subject use the IMCore bridge when available and degrade to a plain send otherwise.",
      parameters: schema({
        ...addressing, text: string, file: { type: "string", description: "Local file path (relative to the workspace)." },
        replyTo: { type: "string", description: "GUID of the message to thread a reply to." },
        effect: { type: "string", description: "iMessage effect id or short name (bridge only)." },
        subject: string, service: { type: "string", enum: ["auto", "imessage", "sms"] },
        audio: { type: "boolean", description: "Send the file as an audio message (bridge only)." },
      }),
      async execute(params, ctx) {
        const file = optionalString(params, "file");
        const results = await adapter.send(resolveTarget(params, ctx), {
          text: typeof params.text === "string" ? params.text : undefined,
          file: file && path.resolve(ctx.workspace, expandHome(file)),
          replyTo: optionalString(params, "replyTo"), effect: optionalString(params, "effect"),
          subject: optionalString(params, "subject"), service: parseService(params.service), audio: optionalBoolean(params, "audio"),
        }, { sessionId: ctx.sessionId, runId: ctx.runId }, ctx.signal);
        return jsonResult({ ok: true, messageIds: results.map((result) => result.guid ?? null), results });
      },
    },
    {
      name: "imsg_react",
      label: "iMessage Tapback",
      description: `Add or remove a tapback (${TAPBACKS.join(", ")}) or emoji reaction on a message. Needs the IMCore bridge.`,
      parameters: schema({ ...addressing, messageGuid, kind: { type: "string", enum: TAPBACKS }, emoji: string, remove: boolean, partIndex }),
      async execute(params, ctx) {
        const target = resolveTarget(params, ctx);
        const guid = messageGuidFor(params, ctx);
        const kind = optionalString(params, "kind");
        const emoji = optionalString(params, "emoji");
        if (Boolean(kind) === Boolean(emoji)) throw new Error("Provide exactly one of kind or emoji");
        if (kind && !TAPBACKS.includes(kind)) throw new Error(`kind must be one of ${TAPBACKS.join(", ")}`);
        requireBridge("tapback", "imsg_react");
        return jsonResult({ ok: true, ...await mutate("tapback", {
          ...buildChatSelectorParams(target), message_guid: guid, kind, emoji,
          remove: optionalBoolean(params, "remove"), part_index: optionalInteger(params, "partIndex", 0),
        }, ctx, `react:${guid}`) });
      },
    },
    {
      name: "imsg_read",
      label: "iMessage Mark Read",
      description: "Mark a chat as read. Needs the IMCore bridge.",
      parameters: schema(addressing),
      async execute(params, ctx) {
        const target = resolveTarget(params, ctx);
        requireBridge("read", "imsg_read");
        return jsonResult({ ok: true, ...await call("read", buildChatSelectorParams(target), ctx) });
      },
    },
    {
      name: "imsg_edit",
      label: "iMessage Edit",
      description: "Edit a message this account sent. Needs the IMCore bridge and a macOS version that supports editing.",
      parameters: schema({ ...addressing, messageGuid, text: string, partIndex }, ["messageGuid", "text"]),
      async execute(params, ctx) {
        const target = resolveTarget(params, ctx);
        const guid = required(params, "messageGuid");
        const text = required(params, "text");
        requireBridge("message.edit", "imsg_edit");
        return jsonResult({ ok: true, ...await mutate("message.edit", {
          ...buildChatSelectorParams(target), message_guid: guid, text, part_index: optionalInteger(params, "partIndex", 0),
        }, ctx, `edit:${guid}`) });
      },
    },
    {
      name: "imsg_unsend",
      label: "iMessage Unsend",
      description: "Retract a message this account sent. Needs the IMCore bridge and a macOS version that supports unsend.",
      parameters: schema({ ...addressing, messageGuid, partIndex }, ["messageGuid"]),
      async execute(params, ctx) {
        const target = resolveTarget(params, ctx);
        const guid = required(params, "messageGuid");
        requireBridge("message.unsend", "imsg_unsend");
        return jsonResult({ ok: true, ...await call("message.unsend", {
          ...buildChatSelectorParams(target), message_guid: guid, part_index: optionalInteger(params, "partIndex", 0),
        }, ctx, true) });
      },
    },
  ];
}
