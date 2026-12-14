import assert from "node:assert/strict";
import test from "node:test";
import { MAX_TIMER_MS } from "@unblocklabs/ooda-sdk";
import {
  allowlistMatches, buildChatSelectorParams, normalizeHandle, normalizeIMessageConfig, parseIMessageTarget, splitMessageText,
} from "@unblocklabs/ooda-imsg";
import { targetChannelId } from "../dist/targets.js";

test("normalizeHandle canonicalizes phones, emails, service prefixes and chat selectors", () => {
  assert.equal(normalizeHandle("+1 (555) 123-4567"), "+15551234567");
  assert.equal(normalizeHandle("555.123.4567"), "+15551234567");
  assert.equal(normalizeHandle("15551234567"), "+15551234567");
  assert.equal(normalizeHandle("5551234567", "GB"), "5551234567", "US fallback applies only in region US");
  assert.equal(normalizeHandle("+44 20 7946 0958", "GB"), "+442079460958");
  assert.equal(normalizeHandle("  Vera@Example.COM "), "vera@example.com");
  assert.equal(normalizeHandle("imessage:+1 555 123 4567"), "+15551234567");
  assert.equal(normalizeHandle("SMS:5551234567"), "+15551234567");
  assert.equal(normalizeHandle("auto:Vera@Example.com"), "vera@example.com");
  assert.equal(normalizeHandle("chat:42"), "chat_id:42");
  assert.equal(normalizeHandle("CHAT_ID: 42"), "chat_id:42");
  assert.equal(normalizeHandle("chat_guid:iMessage;+;chat1"), "chat_guid:iMessage;+;chat1");
  assert.equal(normalizeHandle("iMessage;-;+15551234567"), "chat_guid:iMessage;-;+15551234567");
  assert.equal(normalizeHandle("chat_identifier:chat999"), "chat_identifier:chat999");
  assert.equal(normalizeHandle("*"), "*");
});

test("parseIMessageTarget yields exactly one selector kind", () => {
  assert.deepEqual(parseIMessageTarget("chat_id:7"), { kind: "chat_id", chatId: 7 });
  assert.deepEqual(parseIMessageTarget("chat:7"), { kind: "chat_id", chatId: 7 });
  assert.deepEqual(parseIMessageTarget("chat_guid:iMessage;+;chat777"), { kind: "chat_guid", chatGuid: "iMessage;+;chat777" });
  assert.deepEqual(parseIMessageTarget("iMessage;-;+15551234567"), { kind: "chat_guid", chatGuid: "iMessage;-;+15551234567" });
  assert.deepEqual(parseIMessageTarget("any;+;chat1"), { kind: "chat_guid", chatGuid: "any;+;chat1" });
  assert.deepEqual(parseIMessageTarget("chat_identifier:chat777"), { kind: "chat_identifier", chatIdentifier: "chat777" });
  assert.deepEqual(parseIMessageTarget("(555) 123-4567"), { kind: "handle", to: "+15551234567" });
  assert.deepEqual(parseIMessageTarget("sms:+15551234567"), { kind: "handle", to: "+15551234567", service: "sms" });
  assert.deepEqual(parseIMessageTarget("imessage:Vera@Example.com"), { kind: "handle", to: "vera@example.com", service: "imessage" });
  assert.throws(() => parseIMessageTarget(""), /required/);
  assert.throws(() => parseIMessageTarget("chat_id:abc"), /Invalid iMessage chat_id/);
  assert.throws(() => parseIMessageTarget("sms:chat_id:4"), /service prefix/);
});

test("parseIMessageTarget rejects a chat selector keyword without its value instead of treating it as a handle", () => {
  // `chat_id:2` split upstream into channelId "chat_id" + threadId "2" must not become `{ to: "chat_id" }`.
  for (const [raw, format] of [
    ["chat_id", "chat_id:<id>"], ["CHAT_ID ", "chat_id:<id>"], ["chat_id:", "chat_id:<id>"], ["chat: ", "chat_id:<id>"],
    ["chat_guid", "chat_guid:<guid>"], ["chat_guid:", "chat_guid:<guid>"],
    ["chat_identifier", "chat_identifier:<identifier>"], ["chat_identifier:  ", "chat_identifier:<identifier>"],
    ["imessage:chat_id", "chat_id:<id>"],
  ]) {
    assert.throws(() => parseIMessageTarget(raw), (error: Error) => error.message.includes(`expected "${format}"`), raw);
  }
  assert.deepEqual(parseIMessageTarget("chat_id:2"), { kind: "chat_id", chatId: 2 });
  for (const raw of ["imessage", "SMS", "auto:", " imessage: "]) {
    assert.throws(() => parseIMessageTarget(raw), /has no handle; expected "(imessage|sms|auto):<phone or email>"/, raw);
  }
  assert.deepEqual(parseIMessageTarget("imessage:+15551234567"), { kind: "handle", to: "+15551234567", service: "imessage" });
});

test("buildChatSelectorParams never emits mutually exclusive selectors", () => {
  assert.deepEqual(buildChatSelectorParams({ kind: "chat_id", chatId: 3 }), { chat_id: 3 });
  assert.deepEqual(buildChatSelectorParams({ kind: "chat_guid", chatGuid: "g" }), { chat_guid: "g" });
  assert.deepEqual(buildChatSelectorParams({ kind: "chat_identifier", chatIdentifier: "i" }), { chat_identifier: "i" });
  assert.deepEqual(buildChatSelectorParams({ kind: "handle", to: "+1" }), { to: "+1" });
  assert.deepEqual(buildChatSelectorParams({ kind: "handle", to: "+1" }, "auto"), { to: "+1", service: "auto" });
  assert.deepEqual(buildChatSelectorParams({ kind: "handle", to: "+1", service: "sms" }, "auto"), { to: "+1", service: "sms" });
  assert.deepEqual(buildChatSelectorParams({ kind: "handle", to: "+1", service: "sms" }), { to: "+1" }, "service is opt-in per method");
  assert.deepEqual(buildChatSelectorParams({ kind: "chat_id", chatId: 3 }, "sms"), { chat_id: 3 }, "service only applies to handles");
  for (const raw of ["chat_id:1", "chat_guid:x;-;y", "chat_identifier:z", "+15551234567"]) {
    const keys = Object.keys(buildChatSelectorParams(parseIMessageTarget(raw)));
    assert.equal(keys.filter((key) => ["to", "chat_id", "chat_guid", "chat_identifier"].includes(key)).length, 1);
  }
  assert.equal(targetChannelId(parseIMessageTarget("chat_guid:iMessage;+;chat777")), "iMessage;+;chat777");
  assert.equal(targetChannelId(parseIMessageTarget("sms:5551234567")), "sms:+15551234567");
});

test("allowlistMatches compares normalized handles and chat keys", () => {
  assert.equal(allowlistMatches(["+1 555 123 4567"], ["+15551234567"]), true);
  assert.equal(allowlistMatches(["VERA@example.com"], ["vera@example.com"]), true);
  assert.equal(allowlistMatches(["iMessage;+;chat777"], ["+15550000000", "chat_guid:iMessage;+;chat777"]), true);
  assert.equal(allowlistMatches(["chat_id:7"], ["chat_id:7"]), true);
  assert.equal(allowlistMatches(["*"], ["anyone"]), true);
  assert.equal(allowlistMatches([], ["anyone"]), false);
  assert.equal(allowlistMatches(["+15550000000"], ["+15551234567"]), false);
});

test("splitMessageText prefers newline, sentence, then space boundaries; 0 is unlimited", () => {
  assert.deepEqual(splitMessageText("short", 4000), ["short"]);
  assert.deepEqual(splitMessageText("x".repeat(9000), 0), ["x".repeat(9000)]);
  assert.deepEqual(splitMessageText("   ", 10), []);
  assert.deepEqual(splitMessageText("alpha beta\ngamma delta", 15), ["alpha beta", "gamma delta"]);
  assert.deepEqual(splitMessageText("One two. Three four five", 14), ["One two.", "Three four", "five"]);
  assert.deepEqual(splitMessageText("abcdefghij", 4), ["abcd", "efgh", "ij"]);
  const emoji = "😀".repeat(5); // 10 UTF-16 units
  const chunks = splitMessageText(emoji, 3);
  assert.equal(chunks.join(""), emoji);
  for (const chunk of chunks) assert.doesNotMatch(chunk, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/, "no split surrogate pairs");
  const long = Array.from({ length: 50 }, (_, index) => `word${index}`).join(" ");
  for (const chunk of splitMessageText(long, 40)) assert.ok(chunk.length <= 40);
  assert.equal(splitMessageText(long, 40).join(" "), long);
});

test("normalizeIMessageConfig applies safe defaults with configurable budgets", () => {
  const cfg = normalizeIMessageConfig({});
  assert.equal(cfg.cliPath, "imsg");
  assert.equal(cfg.accountId, "default");
  assert.equal(cfg.dmPolicy, "allowlist");
  assert.equal(cfg.groupPolicy, "allowlist");
  assert.equal(cfg.ignoreFromMe, true);
  assert.equal(cfg.requireMention, true);
  assert.equal(cfg.replyToMode, "first");
  assert.deepEqual(cfg.observeAmbient, { enabled: false, chats: [], storeText: false, chatTypes: ["group"], includeFromMe: false });
  assert.deepEqual(cfg.inlineImageMimeTypes, ["image/jpeg", "image/png", "image/gif", "image/webp"]);
  assert.deepEqual([cfg.inboundServices, cfg.toolScope, cfg.stopDrainTimeoutMs, cfg.reconnectWaitMs], [[], "all", 15_000, 5_000]);
  assert.equal(cfg.watchBufferLimit, 256);
  assert.equal(cfg.maxMessageChars, 4000);
  assert.equal(cfg.rpcTimeoutMs, 30_000);
  assert.equal(cfg.sendTimeoutMs, 180_000);
  assert.equal(cfg.maxImageBytes, 20 * 1024 * 1024);

  const open = normalizeIMessageConfig({
    dmPolicy: "open", groupPolicy: "disabled", ignoreFromMe: false, maxMessageChars: 0, rpcTimeoutMs: "0", sendTimeoutMs: 0,
    reconnectMaxMs: 0, maxImageBytes: 0, sentGuidCacheSize: 0, typingRefreshMs: 0, debounceMs: 0, region: "gb",
    dbPath: "~/chat.db", observeAmbient: { enabled: true, chats: ["iMessage;+;chat777"], storeText: true },
    chats: { "chat:7": { requireMention: false }, "*": { enabled: true } }, replyToModeByChatType: { dm: "off" },
  });
  assert.equal(open.dmPolicy, "open");
  assert.equal(open.groupPolicy, "disabled");
  assert.equal(open.ignoreFromMe, false);
  assert.equal(open.maxMessageChars, 0);
  assert.equal(open.rpcTimeoutMs, 0);
  assert.equal(open.region, "GB");
  assert.ok(open.dbPath?.endsWith("/chat.db") && !open.dbPath.startsWith("~"));
  assert.deepEqual(open.observeAmbient.chats, ["chat_guid:iMessage;+;chat777"]);
  assert.deepEqual(Object.keys(open.chats), ["chat_id:7", "*"]);
  assert.equal(open.replyToModeByChatType.direct, "off");

  assert.equal(normalizeIMessageConfig({ rpcTimeoutMs: MAX_TIMER_MS }).rpcTimeoutMs, MAX_TIMER_MS);
  assert.throws(() => normalizeIMessageConfig({ rpcTimeoutMs: MAX_TIMER_MS + 1 }), /rpcTimeoutMs/);
  assert.throws(() => normalizeIMessageConfig({ watchBufferLimit: 0 }), /between 1 and 4096/);
  assert.throws(() => normalizeIMessageConfig({ watchBufferLimit: 4097 }), /between 1 and 4096/);
  assert.throws(() => normalizeIMessageConfig({ maxMessageChars: -1 }), /maxMessageChars/);
  assert.throws(() => normalizeIMessageConfig({ dmPolicy: "disabeld" }), /dmPolicy must be one of/);
  assert.throws(() => normalizeIMessageConfig({ service: "rcs" }), /service/);
  assert.throws(() => normalizeIMessageConfig({ observeAmbient: { chatTypes: ["channel"] } }), /observeAmbient\.chatTypes/);
  assert.throws(() => normalizeIMessageConfig({ toolScope: "none" }), /toolScope/);
  assert.throws(() => normalizeIMessageConfig({ mentionPatterns: ["/[unclosed/"] }), /not a valid regex/);
});
