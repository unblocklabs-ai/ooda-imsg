import type { Principal } from "@unblocklabs/ooda-sdk";
import { compileMentionPattern, type ChatRule, type IMessageChatType, type IMessageConfig, type ReplyToMode } from "./config.js";
import { allowlistMatches, normalizeHandle } from "./targets.js";
import type { IMsgMessage } from "./types.js";

export function imessageSessionKey(chatType: IMessageChatType, channelId: string): string {
  return `imessage:${chatType === "direct" ? "dm" : "group"}:${channelId}`;
}

/** `chat_guid` survives chat.db rebuilds; identifiers and ROWIDs are fallbacks. */
export function imessageChannelId(msg: IMsgMessage): string | undefined {
  const guid = msg.chat_guid?.trim();
  if (guid) return guid;
  const identifier = msg.chat_identifier?.trim();
  if (identifier) return `chat_identifier:${identifier}`;
  return typeof msg.chat_id === "number" ? `chat_id:${msg.chat_id}` : undefined;
}

export function imessageChatType(msg: IMsgMessage): IMessageChatType {
  if (typeof msg.is_group === "boolean") return msg.is_group ? "group" : "direct";
  return msg.chat_guid?.includes(";+;") ? "group" : "direct";
}

function chatKeys(msg: IMsgMessage, region: string): string[] {
  const keys: string[] = [];
  const guid = msg.chat_guid?.trim();
  const identifier = msg.chat_identifier?.trim();
  if (guid) keys.push(`chat_guid:${guid}`);
  if (identifier) keys.push(`chat_identifier:${identifier}`, normalizeHandle(identifier, region));
  if (typeof msg.chat_id === "number") keys.push(`chat_id:${msg.chat_id}`);
  return keys;
}

export function matchesMentionPatterns(text: string, patterns: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return patterns.some((pattern) => {
    const compiled = compileMentionPattern(pattern);
    return typeof compiled === "string" ? Boolean(compiled) && lower.includes(compiled) : compiled.test(text);
  });
}

export type IMessageEventKind = "message" | "reaction" | "edited" | "unsent";

export function imessageEventKind(msg: IMsgMessage, type?: string): IMessageEventKind {
  const kind = type ?? msg.type;
  if (kind === "edited" || kind === "unsent") return kind;
  return msg.is_reaction === true || msg.is_tapback === true ? "reaction" : "message";
}

export type EchoCheck = (msg: IMsgMessage, channelId: string) => boolean;

export interface IMessageOrigin {
  channelId: string;
  chatType: IMessageChatType;
  senderId: string;
  rule?: ChatRule;
  defaults?: ChatRule;
}

function chatRule(msg: IMsgMessage, cfg: IMessageConfig): ChatRule | undefined {
  return chatKeys(msg, cfg.region).map((key) => Object.hasOwn(cfg.chats, key) ? cfg.chats[key] : undefined).find(Boolean);
}

/** `inboundServices` empty admits every service; otherwise a row without a matching `service` is dropped. */
function serviceAllowed(msg: IMsgMessage, cfg: IMessageConfig): boolean {
  return !cfg.inboundServices.length || cfg.inboundServices.includes(msg.service?.trim().toLowerCase() ?? "");
}

/** Gates shared by every inbound kind: echo, from-me, service, policy, enablement and allowlists. */
export function imessageOrigin(msg: IMsgMessage, cfg: IMessageConfig, isEcho?: EchoCheck): IMessageOrigin | null {
  const channelId = imessageChannelId(msg);
  if (!channelId || !serviceAllowed(msg, cfg) || isEcho?.(msg, channelId)) return null;
  const chatType = imessageChatType(msg);
  const rule = chatRule(msg, cfg);
  const defaults = cfg.chats["*"];
  if (msg.is_from_me && (rule?.ignoreFromMe ?? defaults?.ignoreFromMe ?? cfg.ignoreFromMe)) return null;
  const policy = chatType === "direct" ? cfg.dmPolicy : cfg.groupPolicy;
  if (policy === "disabled" || (rule?.enabled ?? defaults?.enabled) === false) return null;
  const sender = msg.sender?.trim();
  const senderId = sender ? normalizeHandle(sender, cfg.region) : msg.is_from_me ? "me" : undefined;
  if (!senderId) return null;
  const ids = [senderId, ...chatKeys(msg, cfg.region)];
  const senderRule = rule?.allowFrom ?? defaults?.allowFrom;
  if (senderRule && !allowlistMatches(senderRule, ids, cfg.region)) return null;
  if (policy === "allowlist" && !rule && !senderRule && defaults?.enabled !== true) {
    const list = chatType === "group" && cfg.groupAllowFrom.length ? cfg.groupAllowFrom : cfg.allowFrom;
    if (!allowlistMatches(list, ids, cfg.region)) return null;
  }
  return { channelId, chatType, senderId, rule, defaults };
}

export interface IMessageRoute extends IMessageOrigin {
  sessionKey: string;
  principal: Principal;
  prompt: string;
  mentioned: boolean;
  allowSilentReply: boolean;
  replyToMode: ReplyToMode;
  initialHistoryLimit: number;
}

function toRoute(origin: IMessageOrigin, msg: IMsgMessage, cfg: IMessageConfig, prompt: string, mentioned: boolean): IMessageRoute {
  const { rule, defaults, chatType, channelId, senderId } = origin;
  const group = chatType === "group";
  return {
    ...origin,
    sessionKey: imessageSessionKey(chatType, channelId),
    principal: {
      medium: "imessage", accountId: cfg.accountId, userId: senderId, userName: msg.sender_name?.trim() || undefined,
      channelId, messageId: msg.guid?.trim() || undefined, chatType,
    },
    prompt,
    mentioned,
    allowSilentReply: group && !mentioned && (rule?.allowSilentReply ?? defaults?.allowSilentReply ?? cfg.allowSilentReply),
    replyToMode: rule?.replyToMode ?? defaults?.replyToMode ?? cfg.replyToModeByChatType[chatType] ?? cfg.replyToMode,
    initialHistoryLimit: rule?.initialHistoryLimit ?? defaults?.initialHistoryLimit ?? cfg.initialHistoryLimit,
  };
}

/** A new message that should dispatch a turn. */
export function routeIMessageEvent(msg: IMsgMessage, cfg: IMessageConfig, isEcho?: EchoCheck): IMessageRoute | null {
  if (imessageEventKind(msg) !== "message") return null;
  const origin = imessageOrigin(msg, cfg, isEcho);
  if (!origin) return null;
  const text = msg.text?.trim() ?? "";
  const group = origin.chatType === "group";
  const mentioned = group && matchesMentionPatterns(text, cfg.mentionPatterns);
  const requireMention = group && (origin.rule?.requireMention ?? origin.defaults?.requireMention ?? cfg.requireMention);
  if (requireMention && !mentioned) return null;
  if (!text && !msg.attachments?.length) return null;
  return toRoute(origin, msg, cfg, text, mentioned);
}

/**
 * A message the agent may observe but was not asked to act on. The opted-in chat list replaces the turn
 * allowlists (empty = every chat of `chatTypes`, default groups only); mentioned messages never qualify, and
 * your own messages only with `includeFromMe`.
 */
export function ambientIMessageEvent(msg: IMsgMessage, cfg: IMessageConfig, isEcho?: EchoCheck): IMessageOrigin | null {
  const { enabled, chats, chatTypes, includeFromMe } = cfg.observeAmbient;
  const chatType = imessageChatType(msg);
  if (!enabled || imessageEventKind(msg) !== "message" || !chatTypes.includes(chatType) || (msg.is_from_me && !includeFromMe)) return null;
  if (chats.length && !chatKeys(msg, cfg.region).some((key) => chats.includes(key))) return null;
  if (matchesMentionPatterns(msg.text ?? "", cfg.mentionPatterns)) return null;
  const channelId = imessageChannelId(msg);
  const sender = msg.sender?.trim();
  const senderId = sender ? normalizeHandle(sender, cfg.region) : msg.is_from_me ? "me" : undefined;
  if (!channelId || !senderId || !serviceAllowed(msg, cfg) || isEcho?.(msg, channelId)) return null;
  if ((chatType === "direct" ? cfg.dmPolicy : cfg.groupPolicy) === "disabled") return null;
  const rule = chatRule(msg, cfg);
  if ((rule?.enabled ?? cfg.chats["*"]?.enabled) === false) return null;
  return { channelId, chatType, senderId, rule, defaults: cfg.chats["*"] };
}

export function reactionPrompt(msg: IMsgMessage, senderId: string): string {
  const what = [msg.reaction_emoji, msg.reaction_type && `(${msg.reaction_type})`].filter(Boolean).join(" ") || "a tapback";
  const verb = msg.is_reaction_add === false ? "removed" : "added";
  return `[iMessage reaction] ${senderId} ${verb} ${what} on message ${msg.reacted_to_guid ?? "unknown"}`;
}

export type IMessageClassification =
  | { kind: "turn"; route: IMessageRoute }
  | { kind: "reaction"; origin: IMessageOrigin; route?: IMessageRoute }
  | { kind: "edited" | "unsent" | "ambient"; origin: IMessageOrigin };

export function classifyIMessageEvent(msg: IMsgMessage, cfg: IMessageConfig,
  opts: { type?: string; isEcho?: EchoCheck } = {}): IMessageClassification | null {
  // Echo fingerprints are one-shot: ask once, so the ambient pass sees the same answer as the turn pass.
  let echo: boolean | undefined;
  const isEcho: EchoCheck | undefined = opts.isEcho && ((message, channelId) => echo ??= opts.isEcho!(message, channelId));
  const kind = imessageEventKind(msg, opts.type);
  if (kind === "message") {
    const route = routeIMessageEvent(msg, cfg, isEcho);
    if (route) return { kind: "turn", route };
    const ambient = ambientIMessageEvent(msg, cfg, isEcho);
    return ambient && { kind: "ambient", origin: ambient };
  }
  const origin = imessageOrigin(msg, cfg, isEcho);
  if (!origin) return null;
  if (kind !== "reaction") return { kind, origin };
  return cfg.dispatchReactions
    // A tapback row is not a reply target.
    ? { kind, origin, route: { ...toRoute(origin, msg, cfg, reactionPrompt(msg, origin.senderId), false), replyToMode: "off" } }
    : { kind, origin };
}
