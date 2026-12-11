import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyIMessageEvent, imessageSessionKey, matchesMentionPatterns, normalizeIMessageConfig, routeIMessageEvent,
} from "@unblocklabs/ooda-imsg";
import { ambientIMessageEvent, imessageChannelId, imessageChatType } from "../dist/classify.js";
import { DM_CHANNEL, GROUP_CHANNEL, dm, group } from "./helpers.ts";

const cfg = (raw: Record<string, unknown> = {}) => normalizeIMessageConfig(raw);

test("channel IDs prefer chat_guid and chat type follows is_group or the GUID", () => {
  assert.equal(imessageChannelId(dm()), DM_CHANNEL);
  assert.equal(imessageChannelId(dm({ chat_guid: undefined })), "chat_identifier:+15551234567");
  assert.equal(imessageChannelId(dm({ chat_guid: undefined, chat_identifier: undefined })), "chat_id:1");
  assert.equal(imessageChannelId(dm({ chat_guid: undefined, chat_identifier: undefined, chat_id: undefined })), undefined);
  assert.equal(imessageChatType(group({ is_group: undefined })), "group");
  assert.equal(imessageChatType(dm({ is_group: undefined })), "direct");
  assert.equal(imessageSessionKey("direct", DM_CHANNEL), `imessage:dm:${DM_CHANNEL}`);
  assert.equal(imessageSessionKey("group", GROUP_CHANNEL), `imessage:group:${GROUP_CHANNEL}`);
});

test("DM policy: allowlist by default, open, and disabled", () => {
  assert.equal(routeIMessageEvent(dm(), cfg()), null, "empty allowlist admits nobody");
  const allowed = routeIMessageEvent(dm({ sender: "5551234567" }), cfg({ allowFrom: ["+1 (555) 123-4567"] }));
  assert.ok(allowed);
  assert.equal(allowed.sessionKey, `imessage:dm:${DM_CHANNEL}`);
  assert.deepEqual(allowed.principal, {
    medium: "imessage", accountId: "default", userId: "+15551234567", userName: undefined,
    channelId: DM_CHANNEL, messageId: allowed.principal.messageId, chatType: "direct",
  });
  assert.equal(allowed.allowSilentReply, false);
  assert.equal(allowed.mentioned, false);
  assert.ok(routeIMessageEvent(dm(), cfg({ allowFrom: [`chat_guid:${DM_CHANNEL}`] })), "chat keys are allowlistable");
  assert.ok(routeIMessageEvent(dm(), cfg({ chats: { [DM_CHANNEL]: {} } })), "a chat rule admits the chat");
  assert.ok(routeIMessageEvent(dm(), cfg({ dmPolicy: "open" })));
  assert.equal(routeIMessageEvent(dm(), cfg({ dmPolicy: "disabled", allowFrom: ["*"] })), null);
  const stranger = dm({ sender: "stranger@example.com", chat_id: 2, chat_guid: "iMessage;-;stranger@example.com", chat_identifier: "stranger@example.com" });
  assert.equal(routeIMessageEvent(stranger, cfg({ allowFrom: ["+15551234567"] })), null);
  assert.equal(routeIMessageEvent(dm(), cfg({ dmPolicy: "open", chats: { "chat_id:1": { enabled: false } } })), null);
  assert.equal(routeIMessageEvent(dm(), cfg({ dmPolicy: "open", chats: { "*": { allowFrom: ["vip@example.com"] } } })), null);
});

test("group policy: groupAllowFrom overrides allowFrom, chat rules admit chats, mentions gate turns", () => {
  const base = { requireMention: false };
  assert.equal(routeIMessageEvent(group(), cfg(base)), null);
  assert.ok(routeIMessageEvent(group(), cfg({ ...base, allowFrom: ["friend@example.com"] })));
  assert.equal(routeIMessageEvent(group(), cfg({ ...base, allowFrom: ["friend@example.com"], groupAllowFrom: ["boss@example.com"] })), null);
  assert.ok(routeIMessageEvent(group(), cfg({ ...base, groupAllowFrom: ["chat_id:7"] })));
  assert.ok(routeIMessageEvent(group(), cfg({ ...base, chats: { "chat_identifier:chat777": {} } })));
  assert.equal(routeIMessageEvent(group(), cfg({ ...base, chats: { "chat:7": { allowFrom: ["boss@example.com"] } } })), null);
  assert.ok(routeIMessageEvent(group(), cfg({ ...base, chats: { "*": { enabled: true } } })));
  assert.equal(routeIMessageEvent(group(), cfg({ ...base, groupPolicy: "disabled", chats: { "chat:7": {} } })), null);

  const open = { groupPolicy: "open", mentionPatterns: ["@vera", "/\\bvera\\b/i"] };
  assert.equal(routeIMessageEvent(group({ text: "lunch?" }), cfg(open)), null, "requireMention defaults on for groups");
  const mentioned = routeIMessageEvent(group({ text: "Hey VERA can you help" }), cfg(open));
  assert.ok(mentioned?.mentioned);
  assert.equal(mentioned.allowSilentReply, false);
  assert.equal(mentioned.sessionKey, `imessage:group:${GROUP_CHANNEL}`);
  assert.ok(routeIMessageEvent(group({ text: "ping @Vera" }), cfg({ ...open, mentionPatterns: ["@vera"] })));
  assert.equal(routeIMessageEvent(group({ text: "veranda" }), cfg({ ...open, mentionPatterns: ["/\\bvera\\b/i"] })), null);

  const unmentioned = routeIMessageEvent(group({ text: "lunch?" }), cfg({ ...open, requireMention: false }));
  assert.equal(unmentioned?.allowSilentReply, true, "unmentioned group turns get the NO_REPLY hint");
  assert.equal(routeIMessageEvent(group({ text: "lunch?" }), cfg({ ...open, requireMention: false, allowSilentReply: false }))?.allowSilentReply, false);
  assert.ok(routeIMessageEvent(group({ text: "lunch?" }), cfg({ ...open, chats: { [GROUP_CHANNEL]: { requireMention: false } } })));
  assert.equal(matchesMentionPatterns("anything", []), false);
  assert.equal(matchesMentionPatterns("x", [""]), false);
});

test("echo suppression: is_from_me filtering is configurable and sent GUIDs always drop", () => {
  const open = cfg({ dmPolicy: "open" });
  assert.equal(routeIMessageEvent(dm({ is_from_me: true, sender: "" }), open), null);
  const selfChat = cfg({ dmPolicy: "open", ignoreFromMe: false });
  const own = routeIMessageEvent(dm({ is_from_me: true, sender: "" }), selfChat);
  assert.equal(own?.principal.userId, "me");
  assert.equal(routeIMessageEvent(dm({ is_from_me: true, sender: "" }), cfg({ dmPolicy: "open", chats: { "*": { ignoreFromMe: true } }, ignoreFromMe: false })), null);
  const sent = new Set(["msg-sent"]);
  const isEcho = (msg: { guid?: string }) => sent.has(msg.guid ?? "");
  assert.equal(routeIMessageEvent(dm({ guid: "msg-sent", is_from_me: true }), selfChat, isEcho), null);
  assert.equal(classifyIMessageEvent(dm({ guid: "msg-sent" }), selfChat, { isEcho }), null);
});

test("reactions, edits and unsends are separated from turns", () => {
  const open = cfg({ dmPolicy: "open" });
  const reaction = dm({ is_reaction: true, reaction_type: "love", reaction_emoji: "❤️", is_reaction_add: true, reacted_to_guid: "msg-1", text: "Loved “hi”" });
  assert.equal(routeIMessageEvent(reaction, open), null);
  const signalOnly = classifyIMessageEvent(reaction, open);
  assert.equal(signalOnly?.kind, "reaction");
  assert.equal(signalOnly?.kind === "reaction" && signalOnly.route, undefined);
  const dispatched = classifyIMessageEvent(reaction, cfg({ dmPolicy: "open", dispatchReactions: true }));
  assert.ok(dispatched?.kind === "reaction" && dispatched.route);
  assert.match(dispatched.route.prompt, /\+15551234567 added ❤️ \(love\) on message msg-1/);
  assert.equal(dispatched.route.replyToMode, "off");
  assert.equal(classifyIMessageEvent(reaction, cfg()), null, "reactions honor the same allowlist");

  assert.equal(classifyIMessageEvent(dm({ text: "fixed typo" }), open, { type: "edited" })?.kind, "edited");
  assert.equal(classifyIMessageEvent(dm({ type: "unsent" }), open)?.kind, "unsent");
  assert.equal(classifyIMessageEvent(dm({ text: "" }), open), null, "empty messages without attachments are ignored");
  assert.equal(classifyIMessageEvent(dm({ text: "", attachments: [{ original_path: "/tmp/a.png" }] }), open)?.kind, "turn");
});

test("reply mode precedence: chat rule, wildcard, chat type, global", () => {
  const route = (raw: Record<string, unknown>, msg = dm()) => routeIMessageEvent(msg, cfg({ dmPolicy: "open", groupPolicy: "open", requireMention: false, ...raw }))!;
  assert.equal(route({}).replyToMode, "first");
  assert.equal(route({ replyToMode: "all" }).replyToMode, "all");
  assert.equal(route({ replyToMode: "all", replyToModeByChatType: { direct: "off" } }).replyToMode, "off");
  assert.equal(route({ replyToModeByChatType: { direct: "off" }, chats: { "*": { replyToMode: "all" } } }).replyToMode, "all");
  assert.equal(route({ chats: { "*": { replyToMode: "all" }, [DM_CHANNEL]: { replyToMode: "off" } } }).replyToMode, "off");
  assert.equal(route({ initialHistoryLimit: 5, chats: { "chat_id:7": { initialHistoryLimit: 9 } } }, group()).initialHistoryLimit, 9);
});

test("ambient observation is opt-in, group-only, and never covers mentions or DMs", () => {
  const enabled = { observeAmbient: { enabled: true }, mentionPatterns: ["@vera"] };
  assert.equal(ambientIMessageEvent(group({ text: "lunch?" }), cfg()), null, "disabled by default");
  const ambient = classifyIMessageEvent(group({ text: "lunch?" }), cfg(enabled));
  assert.equal(ambient?.kind, "ambient");
  assert.equal(ambient?.origin.senderId, "friend@example.com");
  assert.equal(ambientIMessageEvent(group({ text: "@vera lunch?" }), cfg(enabled)), null);
  assert.equal(ambientIMessageEvent(dm(), cfg(enabled)), null);
  assert.equal(ambientIMessageEvent(group({ is_from_me: true }), cfg(enabled)), null);
  assert.equal(ambientIMessageEvent(group(), cfg({ ...enabled, observeAmbient: { enabled: true, chats: ["chat_id:99"] } })), null);
  assert.ok(ambientIMessageEvent(group(), cfg({ ...enabled, observeAmbient: { enabled: true, chats: ["chat:7"] } })));
  assert.equal(ambientIMessageEvent(group(), cfg({ ...enabled, groupPolicy: "disabled" })), null);
  assert.equal(ambientIMessageEvent(group(), cfg({ ...enabled, chats: { "chat:7": { enabled: false } } })), null);
});

test("ambient observation can opt into DMs and your own messages; inboundServices filters spoofable services", () => {
  const optIn = cfg({ observeAmbient: { enabled: true, chatTypes: ["direct", "group"], includeFromMe: true } });
  const direct = classifyIMessageEvent(dm({ sender: "stranger@example.com" }), optIn);
  assert.equal(direct?.kind, "ambient");
  assert.equal(direct?.origin.chatType, "direct");
  const mine = classifyIMessageEvent(group({ is_from_me: true, sender: "" }), optIn);
  assert.equal(mine?.kind === "ambient" && mine.origin.senderId, "me");
  assert.equal(ambientIMessageEvent(dm(), cfg({ observeAmbient: { enabled: true, chatTypes: ["group"] } })), null);
  assert.equal(ambientIMessageEvent(dm(), cfg({ dmPolicy: "disabled", observeAmbient: { enabled: true, chatTypes: ["direct"] } })), null);

  const imessageOnly = cfg({ dmPolicy: "open", inboundServices: ["iMessage"] });
  assert.ok(routeIMessageEvent(dm({ service: "iMessage" }), imessageOnly));
  assert.equal(routeIMessageEvent(dm({ service: "SMS" }), imessageOnly), null);
  assert.equal(routeIMessageEvent(dm({ service: undefined }), imessageOnly), null, "unknown service is not admitted by a filter");
  assert.ok(routeIMessageEvent(dm({ service: "SMS" }), cfg({ dmPolicy: "open" })), "empty list admits every service");
});
