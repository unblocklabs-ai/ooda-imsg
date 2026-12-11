import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { ConversationRecord, OodaTool, ToolExecutionResult } from "@unblocklabs/ooda-sdk";
import { createIMessageTools } from "@unblocklabs/ooda-imsg";
import { BASE_CONFIG, DM_CHANNEL, adapterFixture, dm, toolContext, writes } from "./helpers.ts";

async function toolsFixture(t: TestContext, settings: Record<string, unknown> = {}, scenario: Record<string, unknown> = {}) {
  const fixture = await adapterFixture(t, settings, scenario);
  const tools = new Map(createIMessageTools(fixture.adapter).map((tool) => [tool.name, tool]));
  const run = async (name: string, params: Record<string, unknown> = {}, ctx = toolContext()) => {
    const tool: OodaTool | undefined = tools.get(name);
    assert.ok(tool, name);
    const result: ToolExecutionResult = await tool.execute(params, ctx);
    assert.equal(result.content[0].type, "text");
    return result.details as Record<string, unknown>;
  };
  return { ...fixture, tools, run };
}

const last = (fixture: Awaited<ReturnType<typeof toolsFixture>>, method: string) => fixture.fake.calls(method).at(-1)?.params;

test("imsg_status reports readiness and capabilities", async (t) => {
  const { run } = await toolsFixture(t);
  const report = await run("imsg_status");
  assert.equal(report.version, "0.15.9");
  assert.deepEqual(report.database, {
    ready: true, path: "/Users/test/Library/Messages/chat.db", error: undefined, features: { edits: true, polls: true },
  });
  assert.equal((report.bridge as { ready: boolean }).ready, true);
  assert.deepEqual(report.capabilities, {
    watch: true, send: true, sendRich: true, sendAttachment: true, tapback: true, typing: true, read: true,
    edit: true, unsend: true, chatsGet: true, search: true, groupManage: false,
  });
});

test("imsg_chats lists chats with strict params", async (t) => {
  const fixture = await toolsFixture(t);
  const result = await fixture.run("imsg_chats", { limit: 1, unreadOnly: true });
  assert.equal((result.chats as unknown[]).length, 1);
  assert.deepEqual(last(fixture, "chats.list"), { limit: 1, unread_only: true });
  await fixture.run("imsg_chats");
  assert.deepEqual(last(fixture, "chats.list"), {});
  await assert.rejects(fixture.run("imsg_chats", { limit: 0 }), /limit must be an integer >= 1/);
});

test("imsg_history reads the current chat, an explicit chat, or searches", async (t) => {
  const history = [{ id: 1, chat_id: 1, text: "find the invoice" }, { id: 2, chat_id: 7, text: "lunch" }];
  const fixture = await toolsFixture(t, {}, { history });
  await fixture.run("imsg_history", { limit: 5, participants: ["+15551234567"], start: "2026-12-01T00:00:00Z", end: "2026-12-11T00:00:00Z", attachments: true });
  assert.deepEqual(last(fixture, "messages.history"), {
    chat_guid: DM_CHANNEL, limit: 5, participants: ["+15551234567"], start: "2026-12-01T00:00:00Z", end: "2026-12-11T00:00:00Z", attachments: true,
  });
  const explicit = await fixture.run("imsg_history", { chatId: "7" });
  assert.deepEqual(last(fixture, "messages.history"), { chat_id: 7 });
  assert.deepEqual(explicit.messages, [history[1]]);
  const found = await fixture.run("imsg_history", { query: "invoice", match: "contains", limit: 3 });
  assert.deepEqual(last(fixture, "messages.search"), { query: "invoice", match: "contains", limit: 3 }, "global search without a target");
  assert.deepEqual(found.messages, [history[0]]);
  await fixture.run("imsg_history", { query: "lunch", target: "chat_guid:iMessage;+;chat777" });
  assert.deepEqual(last(fixture, "messages.search"), { chat_guid: "iMessage;+;chat777", query: "lunch" });
  await assert.rejects(fixture.run("imsg_history", { target: "+15551234567", chatId: 1 }), /not both/);
  await assert.rejects(fixture.run("imsg_history", { participants: "nope" }), /participants must be an array/);
  await assert.rejects(fixture.run("imsg_history", {}, toolContext({ principal: { medium: "slack", chatType: "channel" } })), /target or chatId is required/);
});

test("imsg_group uses chats.get, then chats.list, then the imsg group CLI", async (t) => {
  const archived = { id: 99, guid: "iMessage;+;chat99", identifier: "chat99", name: "Old crew", participants: ["a@example.com"], is_group: true };
  const fixture = await toolsFixture(t, {}, { archivedChats: [archived] });
  const viaGet = await fixture.run("imsg_group", { chatId: 99 });
  assert.equal(viaGet.source, "chats.get");
  assert.deepEqual(viaGet.chat, archived);

  fixture.fake.scenario({ methods: ["initialize", "status", "chats.list", "messages.history", "watch.subscribe", "watch.unsubscribe", "send"] });
  await fixture.adapter.rpc.refreshCapabilities();
  const viaList = await fixture.run("imsg_group", { target: "chat_guid:iMessage;+;chat777" });
  assert.equal(viaList.source, "chats.list");
  assert.equal((viaList.chat as { name: string }).name, "Crew");
  const viaHandle = await fixture.run("imsg_group", { target: "555-123-4567" });
  assert.equal((viaHandle.chat as { id: number }).id, 1);
  const viaCli = await fixture.run("imsg_group", { chatId: 99 });
  assert.equal(viaCli.source, "imsg group");
  assert.deepEqual(viaCli.chat, archived);
  await assert.rejects(fixture.run("imsg_group", { target: "chat_identifier:nope" }), /Chat not found/);
});

test("imsg_send sends text and files with bridge extras and records intents", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "imsg-ws-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  writeFileSync(path.join(workspace, "report.pdf"), "pdf");
  const fixture = await toolsFixture(t);
  const ctx = toolContext({ workspace });
  const result = await fixture.run("imsg_send", {
    target: "imessage:555 123 4567", text: "see attached", file: "report.pdf", effect: "slam", subject: "Q4", replyTo: "msg-1",
  }, ctx);
  assert.equal((result.messageIds as unknown[]).length, 2);
  assert.deepEqual(writes(fixture.fake).map((call) => [call.method, call.params]), [
    ["send.rich", { to: "+15551234567", text: "see attached", reply_to: "msg-1", effect: "slam", subject: "Q4" }],
    ["send", { to: "+15551234567", service: "imessage", region: "US", file: path.join(workspace, "report.pdf") }],
  ]);
  await fixture.run("imsg_send", { target: "sms:5551234567", text: "sms has no effects", effect: "slam", replyTo: "msg-1" }, ctx);
  assert.deepEqual(writes(fixture.fake).at(-1)!.params, { to: "+15551234567", service: "sms", region: "US", text: "sms has no effects" });
  assert.equal(writes(fixture.fake).at(-1)!.method, "send", "SMS never goes through the iMessage bridge");
  assert.deepEqual(fixture.intents.map((intent) => [intent.sessionId, intent.runId, intent.status]).slice(0, 2), [
    [ctx.sessionId, "run-tool", "in_flight"], [ctx.sessionId, "run-tool", "committed"],
  ]);
  await fixture.run("imsg_send", { text: "current chat", service: "imessage" });
  assert.deepEqual(writes(fixture.fake).at(-1)!.params, { chat_guid: DM_CHANNEL, text: "current chat" });
  await fixture.run("imsg_send", { file: "/tmp/voice.m4a", audio: true });
  assert.deepEqual(writes(fixture.fake).at(-1)!, { ...writes(fixture.fake).at(-1)!, method: "send.attachment", params: { chat_guid: DM_CHANNEL, file: "/tmp/voice.m4a", audio: true } });
  await assert.rejects(fixture.run("imsg_send", { text: "x", service: "fax" }), /service must be one of/);
  await assert.rejects(fixture.run("imsg_send", {}), /text or file is required/);
});

test("imsg_send degrades bridge-only extras to a plain send when the bridge is off", async (t) => {
  const fixture = await toolsFixture(t, {}, { bridge: false });
  await fixture.run("imsg_send", { text: "boom", effect: "confetti", replyTo: "msg-1" });
  assert.deepEqual(writes(fixture.fake).map((call) => [call.method, call.params]), [["send", { chat_guid: DM_CHANNEL, text: "boom" }]]);
});

test("imsg_react sends GUID-targeted tapbacks and validates input", async (t) => {
  const fixture = await toolsFixture(t);
  await fixture.run("imsg_react", { kind: "love" });
  assert.deepEqual(last(fixture, "tapback"), { chat_guid: DM_CHANNEL, message_guid: "msg-inbound", kind: "love" }, "defaults to the inbound message");
  await fixture.run("imsg_react", { target: "chat:7", messageGuid: "m-7", emoji: "🔥", remove: true, partIndex: 1 });
  assert.deepEqual(last(fixture, "tapback"), { chat_id: 7, message_guid: "m-7", emoji: "🔥", remove: true, part_index: 1 });
  await assert.rejects(fixture.run("imsg_react", { target: "chat:7", kind: "like" }), /messageGuid is required/);
  await assert.rejects(fixture.run("imsg_react", { kind: "like", emoji: "👍" }), /exactly one of kind or emoji/);
  await assert.rejects(fixture.run("imsg_react", {}), /exactly one of kind or emoji/);
  await assert.rejects(fixture.run("imsg_react", { kind: "wow" }), /kind must be one of/);
  assert.equal(fixture.fake.calls("tapback").length, 2);
});

test("imsg_read, imsg_edit and imsg_unsend call the bridge with strict params", async (t) => {
  const fixture = await toolsFixture(t);
  assert.deepEqual(await fixture.run("imsg_read", { chatId: 7 }), { ok: true });
  assert.deepEqual(last(fixture, "read"), { chat_id: 7 });
  await fixture.run("imsg_edit", { messageGuid: "m-1", text: "fixed", partIndex: 0 });
  assert.deepEqual(last(fixture, "message.edit"), { chat_guid: DM_CHANNEL, message_guid: "m-1", text: "fixed", part_index: 0 });
  await fixture.run("imsg_unsend", { target: "chat_identifier:chat777", messageGuid: "m-2" });
  assert.deepEqual(last(fixture, "message.unsend"), { chat_identifier: "chat777", message_guid: "m-2" });
  await assert.rejects(fixture.run("imsg_edit", { messageGuid: "m-1" }), /text is required/);
  await assert.rejects(fixture.run("imsg_unsend", {}), /messageGuid is required/);
});

test("bridge-only tools fail clearly without calling imsg when the bridge is off", async (t) => {
  const fixture = await toolsFixture(t, {}, { bridge: false });
  for (const [name, params] of [
    ["imsg_react", { kind: "like" }], ["imsg_read", {}], ["imsg_edit", { messageGuid: "m", text: "x" }], ["imsg_unsend", { messageGuid: "m" }],
  ] as const) {
    await assert.rejects(fixture.run(name, params), /needs the imsg IMCore bridge .*imsg launch/, name);
  }
  assert.deepEqual(fixture.fake.calls().filter((call) => ["tapback", "read", "message.edit", "message.unsend"].includes(call.method)), []);
});

test("tools resolve the current chat from the conversation outside iMessage turns", async (t) => {
  const fixture = await toolsFixture(t);
  const conversation: ConversationRecord = {
    conversationId: "conversation", medium: "imessage", accountId: "default", chatType: "group", nativeChannelId: "iMessage;+;chat777",
    nativePeerId: null, threadId: null, label: null, createdAt: 0, updatedAt: 0,
  };
  fixture.host.transcripts.getConversation = () => conversation;
  await fixture.run("imsg_send", { text: "from cron" }, toolContext({ lane: "cron", principal: { medium: "internal", chatType: "internal" } }));
  assert.deepEqual(writes(fixture.fake).at(-1)!.params, { chat_guid: "iMessage;+;chat777", text: "from cron" });
  await assert.rejects(fixture.run("imsg_react", { kind: "like" }, toolContext({ principal: { medium: "internal", chatType: "internal" } })), /messageGuid is required/);
});

test('chatId "" falls back to the current chat, and toolScope "current" pins tools to it', async (t) => {
  const fixture = await toolsFixture(t);
  await fixture.run("imsg_send", { chatId: "", text: "here" });
  await fixture.run("imsg_history", { chatId: "  " });
  assert.deepEqual(writes(fixture.fake).at(-1)!.params, { chat_guid: DM_CHANNEL, text: "here" });
  assert.deepEqual(last(fixture, "messages.history"), { chat_guid: DM_CHANNEL });

  await fixture.adapter.onConfigReload({ ...BASE_CONFIG, toolScope: "current" });
  await fixture.run("imsg_send", { target: DM_CHANNEL, text: "same chat" });
  await assert.rejects(fixture.run("imsg_send", { target: "chat:7", text: "elsewhere" }), /restricts iMessage tools to the current chat/);
  await assert.rejects(fixture.run("imsg_react", { chatId: 7, messageGuid: "m", kind: "like" }), /current chat/);
  await fixture.run("imsg_history", { query: "invoice" });
  assert.deepEqual(last(fixture, "messages.search"), { chat_guid: DM_CHANNEL, query: "invoice" }, "search is scoped too");
  await assert.rejects(fixture.run("imsg_chats"), /does not allow listing/);
  await assert.rejects(fixture.run("imsg_send", { text: "x" }, toolContext({ principal: { medium: "internal", chatType: "internal" } })), /only work inside/);
  assert.deepEqual(writes(fixture.fake).map((call) => call.params.text), ["here", "same chat"]);
});

test("imsg_react and imsg_edit echoes never start turns with ignoreFromMe: false", async (t) => {
  const fixture = await toolsFixture(t, { ignoreFromMe: false, dispatchReactions: true });
  await fixture.run("imsg_react", { kind: "love" });
  await fixture.run("imsg_edit", { messageGuid: "m-9", text: "fixed" });
  await fixture.notify(dm({ is_from_me: true, sender: "", is_reaction: true, reaction_type: "love", reacted_to_guid: "msg-inbound" }));
  await fixture.notify(dm({ is_from_me: true, sender: "", guid: "m-9", text: "fixed", edited_at: "2026-12-11T10:05:00Z" }), "edited");
  await delay(80);
  assert.equal(fixture.dispatches.length, 0);
  assert.equal(fixture.signals.filter((signal) => /^message\./.test(signal.kind)).length, 0);
});
