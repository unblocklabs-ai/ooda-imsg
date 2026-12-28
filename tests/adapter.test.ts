import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { OodaMedium, OodaTool } from "@unblocklabs/ooda-sdk";
import plugin, { IMessageAdapter, IMessagePostUncertainError, createIMessageTools } from "@unblocklabs/ooda-imsg";
import {
  BASE_CONFIG, DM_CHANNEL, GROUP_CHANNEL, adapterFixture, dm, fakeImsg, group, hostFixture, own, toolContext, until, writes,
} from "./helpers.ts";

const RICH_UNCERTAIN = { code: -32001, message: "bridge send unconfirmed", data: { disposition: "may_have_completed", retry_safe: false } };
const RICH_NOT_STARTED = { code: -32002, message: "bridge not ready", data: { disposition: "not_started", retry_safe: true } };

test("inbound DM commits durable ingress, dispatches once, and replies through send.rich", async (t) => {
  const { fake, notify, committed, dispatches, intents } = await adapterFixture(t);
  const message = dm({ text: "what's up?" });
  await notify(message);
  await notify(message); // Replay after a reconnect or overflow.
  await until(() => writes(fake).length === 1, "reply");
  await delay(30);
  assert.equal(dispatches.length, 1);
  const [ingress] = committed.values();
  assert.equal(ingress.eventKey, `imessage:default:${message.guid}`);
  assert.equal(ingress.sessionKey, `imessage:dm:${DM_CHANNEL}`);
  assert.equal(ingress.displayText, "what's up?");
  assert.equal(ingress.occurredAt, Date.parse(message.created_at!));
  assert.deepEqual(ingress.recoveryMeta, {
    cleanUserText: "what's up?", replyToMode: "first", accountId: "default", channelId: DM_CHANNEL, messageId: message.guid, chatType: "direct",
  });
  assert.deepEqual(writes(fake)[0], { ...writes(fake)[0], method: "send.rich", params: { chat_guid: DM_CHANNEL, text: "echo: what's up?", reply_to: message.guid } });
  assert.deepEqual(intents.map((intent) => [intent.status, intent.sessionId, intent.runId]), [
    ["in_flight", ingress.sessionId, "run-1"], ["committed", ingress.sessionId, "run-1"],
  ]);
  assert.equal(intents[0].operationId, intents[1].operationId);
  assert.match(String(intents[1].platformReceipt?.messageId), /^fake-guid-/);
});

test("ingress without a GUID keys on the ROWID and account", async (t) => {
  const { notify, committed } = await adapterFixture(t, { accountId: "vera mini" });
  await notify(dm({ guid: undefined, id: 4242 }));
  await until(() => committed.size === 1);
  assert.equal([...committed.keys()][0], "imessage:vera%20mini:rowid:4242");
});

test("group turns label senders, pass addressing facts, and stay silent on NO_REPLY", async (t) => {
  const { fake, notify, dispatches, committed, controls } = await adapterFixture(t, { allowSilentReply: true });
  controls.dispatch = async () => ({ text: "NO_REPLY" });
  await notify(group({ text: "anyone up for lunch?" }));
  await until(() => dispatches.length === 1);
  assert.equal(dispatches[0].prompt, "From: Friend (friend@example.com)\nanyone up for lunch?");
  assert.deepEqual(([...committed.values()][0] as { addressing?: unknown })?.addressing, { mentioned: false, allowSilentReply: true });
  assert.equal(dispatches[0].principal.chatType, "group");
  await delay(50);
  assert.deepEqual(writes(fake), []);
});

test("bridge off: replies degrade to plain send without reply_to", async (t) => {
  const { fake, notify } = await adapterFixture(t, {}, { bridge: false });
  await notify(dm({ text: "hi" }));
  await until(() => writes(fake).length === 1);
  assert.deepEqual(writes(fake).map((call) => [call.method, call.params]), [["send", { chat_guid: DM_CHANNEL, text: "echo: hi" }]]);
  assert.deepEqual(fake.calls("typing"), [], "no typing without the bridge");
});

test("send.rich not_started falls back to plain send under the same operation", async (t) => {
  const { fake, notify, intents, warnings } = await adapterFixture(t, {}, { errors: { "send.rich": RICH_NOT_STARTED } });
  await notify(dm({ text: "hi" }));
  await until(() => writes(fake).length === 2);
  assert.deepEqual(writes(fake).map((call) => call.method), ["send.rich", "send"]);
  assert.equal(writes(fake)[1].params.reply_to, undefined);
  await until(() => intents.length === 4);
  assert.deepEqual(intents.map((intent) => intent.status), ["in_flight", "failed", "in_flight", "committed"]);
  assert.equal(new Set(intents.map((intent) => intent.operationId)).size, 1);
  assert.ok(warnings.some((text) => /not started; falling back/.test(text)));
});

test("uncertain bridge delivery is never retried or downgraded", async (t) => {
  const { fake, notify, intents, adapter } = await adapterFixture(t, {}, { errors: { "send.rich": RICH_UNCERTAIN } });
  await notify(dm({ text: "hi" }));
  await until(() => intents.length === 2);
  await delay(50);
  assert.deepEqual(writes(fake).map((call) => call.method), ["send.rich"]);
  assert.deepEqual(intents.map((intent) => intent.status), ["in_flight", "unknown"]);

  const error = await adapter.send(DM_CHANNEL, { text: "direct", replyTo: "msg-x" }).catch((cause: unknown) => cause);
  assert.ok(error instanceof IMessagePostUncertainError);
  assert.match(String((error.cause as Error).message), /bridge send unconfirmed/);
  fake.scenario({ errors: { send: { code: -32004, message: "lane busy", data: { disposition: "still_in_flight" } } } });
  await assert.rejects(adapter.send(DM_CHANNEL, { text: "plain" }), IMessagePostUncertainError);
  assert.equal(writes(fake).length, 3, "each uncertain write was attempted exactly once");
});

test("long replies chunk at maxMessageChars and replyToMode controls threading", async (t) => {
  const { fake, notify, controls, adapter } = await adapterFixture(t, { maxMessageChars: 12 });
  controls.dispatch = async () => ({ text: "first line\nsecond line\nthird" });
  await notify(dm());
  await until(() => writes(fake).length === 3);
  assert.deepEqual(writes(fake).map((call) => [call.method, call.params.text, call.params.reply_to]), [
    ["send.rich", "first line", writes(fake)[0].params.reply_to], ["send", "second line", undefined], ["send", "third", undefined],
  ]);
  assert.ok(writes(fake)[0].params.reply_to);

  await adapter.onConfigReload({ ...BASE_CONFIG, maxMessageChars: 12, replyToMode: "all" });
  await notify(dm());
  await until(() => writes(fake).length === 6);
  assert.deepEqual(writes(fake).slice(3).map((call) => call.method), ["send.rich", "send.rich", "send.rich"]);

  await adapter.onConfigReload({ ...BASE_CONFIG, maxMessageChars: 0, replyToMode: "off" });
  controls.dispatch = async () => ({ text: "y".repeat(20_000) });
  await notify(dm());
  await until(() => writes(fake).length === 7);
  assert.deepEqual([writes(fake)[6].method, String(writes(fake)[6].params.text).length], ["send", 20_000]);
});

test("typing starts, refreshes and stops around the turn; read receipts are opt-in", async (t) => {
  const { fake, notify, controls } = await adapterFixture(t, { typingRefreshMs: 15, sendReadReceipts: true });
  const release = Promise.withResolvers<void>();
  controls.dispatch = async () => { await release.promise; return { text: "done" }; };
  await notify(dm());
  await until(() => fake.calls("typing").length >= 3, "typing refresh");
  release.resolve();
  await until(() => writes(fake).length === 1);
  await until(() => fake.calls("typing").at(-1)?.params.typing === false);
  const typing = fake.calls("typing");
  assert.ok(typing.slice(0, -1).every((call) => call.params.typing === true && call.params.chat_guid === DM_CHANNEL));
  const stopIndex = fake.calls().findIndex((call) => call.method === "typing" && call.params.typing === false);
  const sendIndex = fake.calls().findIndex((call) => call.method === "send.rich");
  assert.ok(stopIndex < sendIndex, "typing stops before the reply is sent");
  assert.deepEqual(fake.calls("read").map((call) => call.params), [{ chat_guid: DM_CHANNEL }]);
});

test("stalled typing stops do not block replies or the next turn in the same chat", async (t) => {
  const { fake, notify } = await adapterFixture(t, {}, { delays: { typing: 2_000 } });
  await notify(dm({ text: "first" }));
  await notify(dm({ text: "second" }));
  await until(() => writes(fake).length === 2, "both replies before typing acknowledgements", 1_000);
  assert.deepEqual(fake.calls().filter(({ method }) => method === "typing" || method === "send.rich")
    .map(({ params }) => params.typing ?? params.text), [true, false, "echo: first", true, false, "echo: second"]);
});

test("typing failures never break a turn, and typingIndicators: false disables it", async (t) => {
  const { fake, notify, adapter } = await adapterFixture(t, {}, { errors: { typing: { code: -32000, message: "typing broke" } } });
  await notify(dm());
  await until(() => writes(fake).length === 1);
  await adapter.onConfigReload({ ...BASE_CONFIG, typingIndicators: false });
  const before = fake.calls("typing").length;
  await notify(dm());
  await until(() => writes(fake).length === 2);
  assert.equal(fake.calls("typing").length, before);
  assert.deepEqual(fake.calls("read"), [], "read receipts are off by default");
});

test("own sends are never re-ingested, even with ignoreFromMe: false", async (t) => {
  const { fake, notify, dispatches } = await adapterFixture(t, { ignoreFromMe: false });
  await notify(dm({ text: "ping" }));
  await until(() => writes(fake).length === 1);
  const echoGuid = `fake-guid-${fake.spawns()[0].pid}-1`;
  await notify(dm({ guid: echoGuid, is_from_me: true, sender: "", text: "echo: ping" }));
  fake.scenario({ sendNoGuid: true });
  await notify(dm({ text: "pong" }));
  await until(() => writes(fake).length === 2);
  await notify(dm({ is_from_me: true, sender: "", text: "echo: pong" })); // No GUID came back: match by text once.
  await delay(80);
  assert.deepEqual(dispatches.map((input) => input.prompt), ["ping", "pong"]);
  await notify(dm({ is_from_me: true, sender: "", text: "typed on my phone" }));
  await until(() => dispatches.length === 3, "self-chat still works for genuinely new messages");
});

test("attachments become InboundAttachment and base64 images within maxImageBytes", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "imsg-attach-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const image = path.join(dir, "photo.jpg");
  const big = path.join(dir, "big.png");
  const doc = path.join(dir, "notes.pdf");
  writeFileSync(image, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  writeFileSync(big, Buffer.alloc(64));
  writeFileSync(doc, "pdf");
  const { notify, dispatches, committed } = await adapterFixture(t, { maxImageBytes: 32 });
  await notify(dm({
    text: "",
    attachments: [
      { original_path: "/x/IMG_1.HEIC", converted_path: image, mime_type: "image/heic", converted_mime_type: "image/jpeg", transfer_name: "IMG_1.HEIC" },
      { original_path: big, mime_type: "image/png", transfer_name: "big.png" },
      { original_path: doc, mime_type: "application/pdf", transfer_name: "notes.pdf" },
      { original_path: "/gone.mov", missing: true, transfer_name: "clip.mov" },
    ],
  }));
  await until(() => dispatches.length === 1);
  const [ingress] = committed.values();
  assert.deepEqual(ingress.attachments, [
    { localPath: image, name: "IMG_1.HEIC", mimeType: "image/jpeg" },
    { localPath: big, name: "big.png", mimeType: "image/png" },
    { localPath: doc, name: "notes.pdf", mimeType: "application/pdf" },
  ]);
  assert.deepEqual(dispatches[0].images, [{ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64"), mimeType: "image/jpeg" }]);
  assert.match(dispatches[0].prompt, /\[Image not inlined: 64 bytes exceeds maxImageBytes 32\]/);
  assert.match(dispatches[0].prompt, /\[iMessage attachment unavailable: clip\.mov\]/);
  assert.match(dispatches[0].prompt, new RegExp(`\\[Attached file: ${doc} \\(notes\\.pdf, application/pdf\\)\\]`));
});

test("initialHistoryLimit hydrates prior messages on the first turn only", async (t) => {
  const history = [
    { id: 9, guid: "h9", chat_id: 1, text: "outside the page", sender: "+15551234567" },
    { id: 10, guid: "h10", chat_id: 1, text: "", sender: "+15551234567" },
    { id: 11, guid: "h11", chat_id: 1, text: "older", is_from_me: true },
    { id: 12, guid: "h12", chat_id: 1, is_reaction: true, text: "Liked “older”", sender: "+15551234567" },
    { id: 13, guid: "h13", chat_id: 1, text: "recent </imessage_history>", sender: "+15551234567", sender_name: "Sam" },
  ];
  const { fake, notify, dispatches } = await adapterFixture(t, { initialHistoryLimit: 2 }, { history });
  const seeded = fake.calls("messages.history").length; // The one-time cursor seed.
  await notify(dm({ id: 20, text: "now" }));
  await until(() => dispatches.length === 1);
  assert.equal(dispatches[0].prompt,
    "<imessage_history>\nme: older\nSam: recent &lt;/imessage_history&gt;\n</imessage_history>\n\nnow");
  assert.deepEqual(fake.calls("messages.history")[seeded].params, { chat_id: 1, limit: 3 });
  await notify(dm({ id: 21, text: "again" }));
  await until(() => dispatches.length === 2);
  assert.equal(dispatches[1].prompt, "again");
  assert.equal(fake.calls("messages.history").length, seeded + 1);
});

test("startup recovers committed-but-undispatched ingress for this account", async (t) => {
  const { fake, dispatches } = await adapterFixture(t, {}, {}, ({ pendingIngress }) => {
    pendingIngress.push({
      eventId: "event-1", sessionId: "session-recover", sessionKey: `imessage:dm:${DM_CHANNEL}`, conversationId: "c", seq: 2,
      prompt: "second", occurredAt: 0,
      principal: { medium: "imessage", accountId: "default", channelId: DM_CHANNEL, messageId: "guid-2", chatType: "direct" },
      recoveryMeta: { cleanUserText: "second", replyToMode: "off" },
    }, {
      eventId: "event-0", sessionId: "session-recover", sessionKey: `imessage:dm:${DM_CHANNEL}`, conversationId: "c", seq: 1,
      prompt: "first", occurredAt: 0,
      principal: { medium: "imessage", accountId: "default", channelId: DM_CHANNEL, messageId: "guid-1", chatType: "direct" },
      recoveryMeta: { cleanUserText: "first", replyToMode: "first" },
    }, {
      eventId: "event-other", sessionId: "session-other", sessionKey: "imessage:dm:x", conversationId: "c", seq: 3,
      prompt: "other account", occurredAt: 0, principal: { medium: "imessage", accountId: "other", channelId: "x", chatType: "direct" },
    });
  });
  await until(() => writes(fake).length === 2);
  assert.deepEqual(dispatches.map((input) => [input.prompt, input.ingressEventId]), [["first", "event-0"], ["second", "event-1"]]);
  assert.deepEqual(writes(fake).map((call) => [call.method, call.params.reply_to]), [["send.rich", "guid-1"], ["send", undefined]]);
});

test("a failed turn sends a short failure notice", async (t) => {
  const { fake, notify, controls, warnings } = await adapterFixture(t, { replyToMode: "off" });
  controls.dispatch = async () => { throw new Error("runner exploded"); };
  await notify(dm());
  await until(() => writes(fake).length === 1);
  assert.equal(writes(fake)[0].params.text, "Could not complete this turn.");
  await until(() => warnings.some((text) => /turn handling failed/.test(text)));
});

test("Signal Bus: reactions, edits, unsends, ambient and lifecycle", async (t) => {
  const { fake, notify, signals, dispatches, adapter } = await adapterFixture(t, {
    groupPolicy: "open", requireMention: true, mentionPatterns: ["@vera"], observeAmbient: { enabled: true, storeText: true },
  });
  await until(() => signals.some((signal) => signal.kind === "imessage.connected"));
  const reaction = dm({ is_reaction: true, reaction_type: "love", reaction_emoji: "❤️", is_reaction_add: true, reacted_to_guid: "msg-orig" });
  await notify(reaction);
  await notify(dm({ guid: "msg-orig", text: "new text", edited_at: "2026-12-11T10:05:00Z" }), "edited");
  await notify(dm({ guid: "msg-orig", type: "unsent" }));
  await notify(group({ text: "lunch?" }));
  await until(() => signals.length >= 5);
  const byKind = Object.fromEntries(signals.map((signal) => [signal.kind, signal]));
  assert.deepEqual(byKind["message.reaction"].payload, {
    channelId: DM_CHANNEL, chatType: "direct", sender: "+15551234567", messageGuid: reaction.guid,
    reactedToGuid: "msg-orig", reactionType: "love", emoji: "❤️", added: true,
  });
  assert.deepEqual(byKind["message.reaction"].pointer, { medium: "imessage", channelId: DM_CHANNEL, messageId: "msg-orig" });
  assert.equal(byKind["message.reaction"].dedupeKey, `imessage:default:reaction:${reaction.guid}`);
  assert.equal(byKind["message.edited"].dedupeKey, "imessage:default:edited:msg-orig:2026-12-11T10:05:00Z");
  assert.equal(byKind["message.edited"].payload?.text, undefined, "pointer-first: edits carry no text");
  assert.equal(byKind["message.unsent"].payload?.messageGuid, "msg-orig");
  assert.deepEqual(byKind["message.ambient"].audience, { scope: "channel", medium: "imessage", accountId: "default", channelId: GROUP_CHANNEL });
  assert.equal(byKind["message.ambient"].payload?.text, "lunch?");
  assert.equal(dispatches.length, 0, "reactions, edits, unsends and ambient chatter never dispatch by default");

  await adapter.rpc.request("fake.crash", { code: 9 }).catch(() => {});
  await until(() => signals.some((signal) => signal.kind === "imessage.reconnected"), "reconnected signal");
  const disconnected = signals.find((signal) => signal.kind === "imessage.disconnected")!;
  assert.equal(disconnected.gate, "skip");
  assert.match(String(disconnected.payload?.error), /exited/);
  assert.equal(fake.spawns().length, 2);
});

test("dispatchReactions turns tapbacks into turns; hosts without signals still work", async (t) => {
  const { notify, dispatches, controls } = await adapterFixture(t, { dispatchReactions: true }, {}, (fixture) => { fixture.controls.signals = false; });
  assert.equal(controls.signals, false);
  await notify(dm({ is_reaction: true, reaction_type: "like", is_reaction_add: false, reacted_to_guid: "m1" }));
  await until(() => dispatches.length === 1);
  assert.match(dispatches[0].prompt, /removed \(like\) on message m1/);
});

test("hot reload applies policy live and reconnects (cursor kept) only for watch/process changes", async (t) => {
  const { fake, notify, dispatches, adapter } = await adapterFixture(t, { dmPolicy: "allowlist", allowFrom: [] });
  await notify(dm({ id: 500 }));
  await delay(50);
  assert.equal(dispatches.length, 0);
  await adapter.onConfigReload({ ...BASE_CONFIG, dmPolicy: "allowlist", allowFrom: ["+15551234567"], rpcTimeoutMs: 0 });
  assert.equal(fake.spawns().length, 1, "policy changes never restart imsg");
  await notify(dm({ id: 501 }));
  await until(() => dispatches.length === 1);

  await adapter.onConfigReload({ ...BASE_CONFIG, watchBufferLimit: 1024, includeReactions: false });
  assert.equal(fake.spawns().length, 2);
  assert.deepEqual(fake.calls("watch.subscribe").at(-1)!.params, {
    attachments: true, include_reactions: false, debounce_ms: 500, buffer_limit: 1024, since_rowid: 501,
  });
  assert.ok(fake.calls("watch.unsubscribe").length >= 1, "old subscription closed gracefully");

  await assert.rejects(adapter.onConfigReload({ ...BASE_CONFIG, cliPath: "/nonexistent/imsg" }));
  assert.equal(adapter.config.cliPath, BASE_CONFIG.cliPath, "config rolled back");
  assert.equal(adapter.config.watchBufferLimit, 1024);
  assert.ok(adapter.rpc.connected, "previous connection restored");
  assert.equal(fake.calls("watch.subscribe").at(-1)!.params.since_rowid, 501);
  await assert.rejects(adapter.onConfigReload({ ...BASE_CONFIG, watchBufferLimit: 5000 }), /between 1 and 4096/);
  assert.equal(adapter.config.watchBufferLimit, 1024);
});

for (const change of [{ accountId: "other" }, { dbPath: "/other/chat.db" }]) {
  test(`changing ${Object.keys(change)[0]} blocks in-flight and queued replies`, async (t) => {
    const { fake, notify, controls, adapter, committed, dispatches } = await adapterFixture(t);
    const release = Promise.withResolvers<void>();
    controls.dispatch = async () => { await release.promise; return { text: "private" }; };
    await notify(dm());
    await notify(dm());
    await until(() => committed.size === 2 && fake.calls("typing").length === 1);
    await adapter.onConfigReload({ ...BASE_CONFIG, ...change });
    release.resolve();
    await adapter.stop();
    assert.deepEqual(writes(fake), []);
    assert.equal(fake.calls("typing").length, 1, "no typing on the replacement connection");
    assert.equal(dispatches.length, 1, "the queued turn is skipped before dispatch, leaving its ingress pending");
  });
}

test("rows draining from the old child during an account switch keep its account", async (t) => {
  const { fake, adapter, committed, dispatches } = await adapterFixture(t, {}, { delays: { "fake.notify": 150 } });
  const old = adapter.rpc;
  const message = dm({ text: "late row" });
  const drained = old.request("fake.notify", { method: "message", params: { message } }).catch(() => {});
  const reload = adapter.onConfigReload({ ...BASE_CONFIG, accountId: "other" });
  await until(() => adapter.config.accountId === "other");
  await reload;
  await drained;
  await until(() => committed.size === 1, "drained row committed");
  await adapter.stop();
  const [ingress] = committed.values();
  assert.equal(ingress.eventKey, `imessage:default:${message.guid}`);
  assert.equal(ingress.recoveryMeta?.accountId, "default");
  assert.equal(dispatches.length, 0, "never dispatched on the replacement account");
  assert.deepEqual(writes(fake), []);
});

test("an in-flight turn's tool sends and bridge calls never cross to the replacement account", async (t) => {
  const { fake, notify, controls, adapter } = await adapterFixture(t);
  const tools = new Map(createIMessageTools(adapter).map((tool) => [tool.name, tool]));
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const outcomes: string[] = [];
  const attempt = (name: string, params: Record<string, unknown>, sessionId: string) =>
    tools.get(name)!.execute(params, toolContext({ sessionId })).then(() => `${name}: ok`, (error: Error) => `${name}: ${error.message}`);
  controls.dispatch = async (input) => {
    started.resolve();
    await release.promise;
    outcomes.push(await attempt("imsg_send", { text: "leak" }, input.sessionId));
    outcomes.push(await attempt("imsg_react", { kind: "love" }, input.sessionId));
    outcomes.push(await attempt("imsg_read", {}, input.sessionId));
    return { noReply: true };
  };
  await notify(dm());
  await started.promise;
  await adapter.onConfigReload({ ...BASE_CONFIG, accountId: "other" });
  release.resolve();
  await adapter.stop();
  assert.deepEqual(outcomes, [
    "imsg_send: iMessage account or database changed",
    "imsg_react: iMessage account or database changed",
    "imsg_read: iMessage account or database changed",
  ]);
  assert.deepEqual(writes(fake), []);
  assert.deepEqual([...fake.calls("tapback"), ...fake.calls("read")], []);
});

for (const reconnectWaitMs of [undefined, 0]) test(`a reply waits for a failed account switch to roll back (reconnectWaitMs ${reconnectWaitMs ?? "default"})`, async (t) => {
  const { fake, notify, controls, adapter, dispatches, intents } = await adapterFixture(t, { reconnectWaitMs });
  const release = Promise.withResolvers<void>();
  controls.dispatch = async () => { await release.promise; return { text: "restored" }; };
  await notify(dm());
  await until(() => dispatches.length === 1);
  fake.scenario({ delays: { "watch.unsubscribe": 200 } }); // Hold the reload in flight while the reply is released.
  // The rejected config's reconnectWaitMs must not cut the wait short.
  const reload = assert.rejects(adapter.onConfigReload({ ...BASE_CONFIG, reconnectWaitMs, accountId: "other", cliPath: "/nonexistent/imsg" }));
  await until(() => adapter.config.accountId === "other", "reload begins");
  release.resolve();
  await reload;
  await adapter.stop();
  assert.deepEqual(writes(fake).map(({ params }) => params.text), ["restored"]);
  assert.equal(intents[0].target.accountId, "default");
});

test("after reload and rollback both fail, sends fail promptly and reloading the previous config restores replies", async (t) => {
  const config = { ...BASE_CONFIG, reconnectWaitMs: 5_000 };
  const { fake, adapter, notify, controls } = await adapterFixture(t, config);
  fake.scenario({ errors: { initialize: { code: -32000, message: "outage" } } });
  await assert.rejects(adapter.onConfigReload({ ...config, accountId: "other" }), /outage/);
  assert.equal(adapter.config.accountId, "default");
  assert.equal(fake.calls("initialize").length, 3, "startup, reload and rollback");

  const started = Date.now();
  await assert.rejects(adapter.send(DM_CHANNEL, { text: "offline" }), /RPC client unavailable/);
  assert.ok(Date.now() - started < 500, "no client to wait for");

  fake.scenario({ errors: {} });
  await adapter.onConfigReload(config);
  controls.dispatch = async () => ({ text: "back online" });
  await notify(dm());
  await until(() => writes(fake).length === 1, "reply after recovery");
  assert.equal(writes(fake)[0].params.text, "back online");
});

test("aborted sends and deliveries stop waiting on a stuck account switch", async (t) => {
  const { fake, adapter } = await adapterFixture(t);
  fake.scenario({ delays: { initialize: 500 } });
  const reload = adapter.onConfigReload({ ...BASE_CONFIG, accountId: "other" });
  await until(() => fake.calls("initialize").length === 2, "replacement handshake stalls");
  const controller = new AbortController();
  const started = Date.now();
  const attempts = [
    adapter.deliver({ channelId: DM_CHANNEL }, "stuck", { signal: controller.signal }),
    adapter.send(DM_CHANNEL, { text: "stuck" }, undefined, controller.signal),
  ];
  controller.abort();
  for (const attempt of attempts) await assert.rejects(attempt, { name: "AbortError" });
  assert.ok(Date.now() - started < 300, "aborted before the reload settled");
  await reload;
  assert.deepEqual(writes(fake), []);
});

for (const returnWhileQueued of [false, true]) {
  test(`A->B->A ${returnWhileQueued ? "runs a still-queued turn once" : "replays a queued turn skipped on B"}`, async (t) => {
    const { fake, notify, controls, adapter, committed, dispatches, pendingIngress, warnings } = await adapterFixture(t);
    const release = Promise.withResolvers<void>();
    controls.dispatch = async (input) => {
      if (input.prompt === "first") await release.promise;
      return { text: `echo: ${input.prompt}` };
    };
    await notify(dm({ text: "first" }));
    await notify(dm({ text: "second" }));
    await until(() => committed.size === 2 && dispatches.length === 1);
    const second = [...committed.values()][1];
    pendingIngress.push({ // The host keeps the undispatched turn pending.
      eventId: `event:${second.eventKey}`, sessionId: second.sessionId, sessionKey: second.sessionKey, conversationId: "conversation",
      seq: 2, prompt: second.prompt, occurredAt: 0, principal: second.principal, recoveryMeta: second.recoveryMeta,
    });
    await adapter.onConfigReload({ ...BASE_CONFIG, accountId: "other" });
    if (!returnWhileQueued) {
      release.resolve();
      await until(() => warnings.some((text) => /queued turn skipped/.test(text)), "skip warning");
    }
    await adapter.onConfigReload({ ...BASE_CONFIG });
    release.resolve();
    await until(() => dispatches.length === 2 && writes(fake).some(({ params }) => params.text === "echo: second"));
    await delay(50);
    assert.deepEqual(dispatches.map((input) => input.prompt), ["first", "second"]);
    assert.equal(writes(fake).filter(({ params }) => params.text === "echo: second").length, 1);
  });
}

test("deliver and previewDelivery resolve aliases, honor native options and record intents for known sessions", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "imsg-deliver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "voice.m4a");
  writeFileSync(file, "audio");
  const { fake, adapter, intents, notify, committed } = await adapterFixture(t, { region: "US", allowSmsFallback: false });

  assert.deepEqual(await adapter.previewDelivery({ channelId: "chat_guid:iMessage;+;chat777" }), { channelId: GROUP_CHANNEL, accountId: "default" });
  assert.deepEqual(await adapter.previewDelivery({ channelId: "(555) 123-4567", accountId: "default" }), { channelId: "+15551234567", accountId: "default" });
  await assert.rejects(adapter.previewDelivery({ channelId: DM_CHANNEL, accountId: "other" }), /different account/);
  assert.deepEqual(fake.calls().filter((call) => call.method.startsWith("send")), [], "preview never sends");

  const handle = await adapter.deliver({ channelId: "555-123-4567" }, "to a handle");
  assert.match(String(handle.messageId), /^fake-guid-/);
  assert.deepEqual(writes(fake)[0].params, { to: "+15551234567", service: "imessage", region: "US", text: "to a handle" });
  assert.equal(intents.length, 0, "no session, no intent");

  await notify(dm());
  await until(() => committed.size === 1 && writes(fake).length === 2);
  intents.length = 0;
  await adapter.deliver({ channelId: DM_CHANNEL }, "celebrate", {
    runId: "run-9", operationId: "turn:abc:final", native: { effect: "confetti", subject: "Yay", file, replyTo: "msg-root" },
  });
  assert.deepEqual(writes(fake).slice(2).map((call) => [call.method, call.params]), [
    ["send.rich", { chat_guid: DM_CHANNEL, text: "celebrate", reply_to: "msg-root", effect: "confetti", subject: "Yay" }],
    ["send", { chat_guid: DM_CHANNEL, file }],
  ]);
  assert.deepEqual(intents.map((intent) => [intent.operationId, intent.status, intent.runId]), [
    ["turn:abc:final:imessage-plan", "failed", undefined],
    ["turn:abc:final:0", "in_flight", "run-9"], ["turn:abc:final:0", "committed", "run-9"],
    ["turn:abc:final:1", "in_flight", "run-9"], ["turn:abc:final:1", "committed", "run-9"],
  ]);
  await adapter.deliver({ channelId: DM_CHANNEL }, "", { native: { file, audio: true, replyTo: "m" } });
  assert.deepEqual(writes(fake).at(-1)!.params, { chat_guid: DM_CHANNEL, file, reply_to: "m", audio: true });
  assert.equal(writes(fake).at(-1)!.method, "send.attachment");
  await assert.rejects(adapter.deliver({ channelId: DM_CHANNEL }, "x", { native: { service: "fax" } }), /service must be one of/);
  await assert.rejects(adapter.deliver({ channelId: DM_CHANNEL }, "   "), /text or file is required/);
});

test("a chat_id target split into channelId and threadId is rejected before anything is sent", async (t) => {
  const { fake, adapter } = await adapterFixture(t);
  const split = { channelId: "chat_id", threadId: "2" };
  await assert.rejects(adapter.previewDelivery(split), /expected "chat_id:<id>"/);
  await assert.rejects(adapter.deliver(split, "hello"), /expected "chat_id:<id>"/);
  await assert.rejects(adapter.deliver({ channelId: "chat_guid:", threadId: "iMessage;+;chat777" }, "hello"), /expected "chat_guid:<guid>"/);
  await assert.rejects(adapter.deliver({ channelId: "imessage", threadId: "+15551234567" }, "hello"), /expected "imessage:<phone or email>"/);
  assert.deepEqual(writes(fake), [], "never sent to a handle named chat_id or imessage");
});

test("plugin registers the medium, nine tools and the imessage.preflight capability", async (t) => {
  fakeImsg(t);
  const fixture = hostFixture({ ...BASE_CONFIG });
  const media: OodaMedium[] = [];
  const tools: OodaTool[] = [];
  const missing = () => { throw new Error("unexpected"); };
  await plugin.register({
    host: fixture.host, registerMedium: (medium) => media.push(medium), registerTool: (tool) => tools.push(tool),
    registerRunner: missing, registerWakeContributor: missing, registerObservationSink: missing, registerService: missing,
  });
  assert.equal(plugin.manifest.id, "ooda-imsg");
  assert.equal(media[0].id, "imessage");
  assert.deepEqual(tools.map((tool) => tool.name), [
    "imsg_status", "imsg_chats", "imsg_history", "imsg_group", "imsg_send", "imsg_react", "imsg_read", "imsg_edit", "imsg_unsend",
  ]);
  assert.deepEqual(tools.filter((tool) => tool.readOnly).map((tool) => tool.name), ["imsg_status", "imsg_chats", "imsg_history", "imsg_group"]);
  const preflight = fixture.capabilities.get("imessage.preflight") as () => Promise<{ binaryPath: string; capabilities: { watch: boolean } }>;
  const report = await preflight();
  assert.equal(report.binaryPath, BASE_CONFIG.cliPath);
  assert.equal(report.capabilities.watch, true);
});

const savedCursor = (dir: string) => {
  const file = readdirSync(dir).find((name) => /^imessage-cursor-[0-9a-f]{16}\.json$/.test(name));
  return file && (JSON.parse(readFileSync(path.join(dir, file), "utf8")) as { sinceRowid: number }).sinceRowid;
};

test("watch cursor is seeded from the tail, persisted after commit, and resumed after a crash or restart", async (t) => {
  const history = [{ id: 40, guid: "h40", chat_id: 1, text: "before we started", sender: "+15551234567" }];
  const { fake, host, adapter, notify, committed } = await adapterFixture(t, {}, { history });
  assert.equal(fake.calls("watch.subscribe")[0].params.since_rowid, 40, "seeded before the first subscribe");
  await until(() => savedCursor(fake.dir) === 40, "seeded cursor persisted");

  const crashed = new IMessageAdapter(host); // A crash before any message: a fresh process resumes from the seed.
  own(() => crashed.stop());
  await crashed.start();
  assert.equal(fake.calls("watch.subscribe").at(-1)!.params.since_rowid, 40);
  assert.equal(fake.calls("chats.list").length, 1, "no reseed once a cursor exists");
  await crashed.stop();

  await notify(dm({ id: 600, text: "hello" }));
  await until(() => savedCursor(fake.dir) === 600, "cursor advanced after commit");
  await notify(dm({ id: 900, guid: "msg-600" }), "edited");
  await delay(50);
  assert.equal(savedCursor(fake.dir), 600, "edits never move the cursor");
  await adapter.stop();

  fake.scenario({ backlog: [dm({ id: 600 }), dm({ id: 601, text: "while we were down" })] });
  const restarted = new IMessageAdapter(host);
  own(() => restarted.stop());
  await restarted.start();
  assert.equal(fake.calls("watch.subscribe").at(-1)!.params.since_rowid, 600);
  await until(() => [...committed.values()].some((item) => item.prompt === "while we were down"), "missed row replayed");
  await until(() => savedCursor(fake.dir) === 601);
});

test("a failed ingress commit stays replayable across reconnect and restart despite a later commit", async (t) => {
  const { fake, host, adapter, notify, dispatches } = await adapterFixture(t);
  const missed = dm({ id: 600, text: "missed" });
  const later = dm({ id: 601, text: "later" });
  const commit = host.commitIngress;
  let failures = 0;
  host.commitIngress = (input) => {
    if (input.displayText === "typed denial") throw { code: "INGRESS_DENIED" };
    if (input.displayText === "denied") throw new Error("Turn denied by permissions.deny");
    if (input.displayText === "missed" && failures < 2) {
      failures++;
      throw new Error("database is locked");
    }
    return commit(input);
  };
  await notify(dm({ id: 598, text: "typed denial" }));
  await until(() => savedCursor(fake.dir) === 598, "a typed denial is a terminal drop");
  await notify(dm({ id: 599, text: "denied" }));
  await until(() => savedCursor(fake.dir) === 599, "a policy denial is a terminal drop");
  await notify(missed);
  await notify(later);
  await until(() => dispatches.length === 1);
  fake.scenario({ backlog: [missed, later] });
  await adapter.rpc.request("fake.crash").catch(() => {});
  await until(() => fake.calls("watch.subscribe").length === 2);
  assert.equal(fake.calls("watch.subscribe")[1].params.since_rowid, 599);
  await until(() => failures === 2, "retried after reconnect");
  await adapter.stop();
  assert.equal(savedCursor(fake.dir), 599);

  const restarted = new IMessageAdapter(host);
  own(() => restarted.stop());
  await restarted.start();
  await until(() => savedCursor(fake.dir) === 601);
  await restarted.stop();
  assert.deepEqual(dispatches.map(({ prompt }) => prompt), ["later", "missed"]);
});

test("stop() unsubscribes first, lets an in-flight turn reply, then closes imsg", async (t) => {
  const { fake, notify, controls, adapter, dispatches, warnings } = await adapterFixture(t);
  const release = Promise.withResolvers<void>();
  controls.dispatch = async () => { await release.promise; return { text: "finished" }; };
  await notify(dm({ text: "long job" }));
  await until(() => dispatches.length === 1);
  const stopped = adapter.stop();
  await until(() => fake.calls("watch.unsubscribe").length === 1, "unsubscribed before draining");
  await delay(30);
  release.resolve();
  await stopped;
  assert.deepEqual(writes(fake).map((call) => call.params.text), ["finished"]);
  assert.deepEqual(warnings, []);

  await adapter.onConfigReload({ ...BASE_CONFIG, stopDrainTimeoutMs: 30 });
  await adapter.start();
  const stuck = Promise.withResolvers<void>();
  controls.dispatch = async () => { await stuck.promise; return { text: "too late" }; };
  await notify(dm());
  await until(() => dispatches.length === 2);
  const started = Date.now();
  await adapter.stop();
  assert.ok(Date.now() - started < 1_000, "stopDrainTimeoutMs bounds the wait");
  assert.ok(warnings.some((text) => /stopped waiting for in-flight turns/.test(text)));
  stuck.resolve();
});

test("replies wait through a brief imsg reconnect (reconnectWaitMs) instead of failing", async (t) => {
  const { fake, notify, controls, adapter, dispatches } = await adapterFixture(t, { reconnectMinMs: 150, reconnectMaxMs: 150 });
  const release = Promise.withResolvers<void>();
  controls.dispatch = async () => { await release.promise; return { text: "after reconnect" }; };
  await notify(dm());
  await until(() => dispatches.length === 1);
  await adapter.rpc.request("fake.crash", { code: 9 }).catch(() => {});
  await until(() => !adapter.rpc.connected, "disconnected");
  release.resolve();
  await until(() => writes(fake).length === 1, "reply after reconnect");
  assert.equal(writes(fake)[0].params.text, "after reconnect");
  assert.equal(writes(fake)[0].pid, fake.spawns()[1].pid, "sent through the new child");
});

test("echo fingerprints suppress own handle-target and file sends with ignoreFromMe: false", async (t) => {
  const { fake, adapter, notify, dispatches } = await adapterFixture(t, { ignoreFromMe: false }, { sendNoGuid: true });
  await adapter.send("+15551234567", { text: "hi  there\n" });
  await adapter.send("(555) 123-4567", { file: "/tmp/report.pdf" });
  await notify(dm({ is_from_me: true, sender: "", text: "hi there" })); // Echo lands on the chat GUID, not the handle.
  await notify(dm({ is_from_me: true, sender: "", text: "\uFFFC", attachments: [{ original_path: "/x/report.pdf", transfer_name: "report.pdf" }] }));

  fake.scenario({ sendNoGuid: false, delays: { send: 150 } });
  const racing = adapter.send(DM_CHANNEL, { text: "racing" });
  await until(() => fake.calls("send").length === 3);
  await notify(dm({ is_from_me: true, sender: "", text: "racing" })); // Echo before imsg answers.
  await racing;
  await delay(80);
  assert.equal(dispatches.length, 0);
  await notify(dm({ is_from_me: true, sender: "", text: "hi there" }));
  await until(() => dispatches.length === 1, "fingerprints are one-shot: a later identical self-message still runs");
});

test("SMS and RCS chats never use the bridge, even with reply targets", async (t) => {
  const { fake, adapter, notify } = await adapterFixture(t);
  await adapter.send("SMS;-;+15551234567", { text: "sms", replyTo: "m1", effect: "slam" });
  await adapter.send("chat_guid:rcs;+;chat9", { text: "rcs", replyTo: "m1" });
  await adapter.send("RCS;-;+15551234567", { file: "/tmp/a.png", replyTo: "m1", audio: true });
  await notify(dm({ chat_guid: "SMS;-;+15551234567", service: "SMS", text: "via sms" }));
  await until(() => writes(fake).length === 4);
  assert.deepEqual(writes(fake).map((call) => [call.method, call.params]), [
    ["send", { chat_guid: "SMS;-;+15551234567", text: "sms" }],
    ["send", { chat_guid: "rcs;+;chat9", text: "rcs" }],
    ["send", { chat_guid: "RCS;-;+15551234567", file: "/tmp/a.png" }],
    ["send", { chat_guid: "SMS;-;+15551234567", text: "echo: via sms" }],
  ]);
});

test("HEIC stays an attachment but is not inlined; inlineImageMimeTypes widens or disables inlining", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "imsg-heic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heic = path.join(dir, "IMG_2.HEIC");
  const png = path.join(dir, "pic.png");
  writeFileSync(heic, "heic");
  writeFileSync(png, "png");
  const { notify, dispatches, committed, adapter } = await adapterFixture(t);
  await notify(dm({ text: "look", attachments: [{ original_path: heic, mime_type: "image/heic", transfer_name: "IMG_2.HEIC" }] }));
  await until(() => dispatches.length === 1);
  assert.deepEqual([...committed.values()][0].attachments, [{ localPath: heic, name: "IMG_2.HEIC", mimeType: "image/heic" }]);
  assert.equal(dispatches[0].images, undefined);
  assert.ok(dispatches[0].prompt.includes(`[Attached file: ${heic} (IMG_2.HEIC, image/heic)]`));

  await adapter.onConfigReload({ ...BASE_CONFIG, inlineImageMimeTypes: ["*"] });
  await notify(dm({ attachments: [{ original_path: heic, mime_type: "image/heic" }] }));
  await until(() => dispatches.length === 2);
  assert.equal(dispatches[1].images?.[0].mimeType, "image/heic");
  await adapter.onConfigReload({ ...BASE_CONFIG, inlineImageMimeTypes: [] });
  await notify(dm({ attachments: [{ original_path: png, mime_type: "image/png" }] }));
  await until(() => dispatches.length === 3);
  assert.equal(dispatches[2].images, undefined);
});

test("deliver dedupes committed chunks by operationId and never reposts them", async (t) => {
  const { fake, adapter } = await adapterFixture(t, { maxMessageChars: 10 }, { errors: { send: [null, RICH_NOT_STARTED] } });
  const target = { channelId: DM_CHANNEL };
  await assert.rejects(adapter.deliver(target, "part one. part two", { operationId: "op-1" }), /bridge not ready/);
  const result = await adapter.deliver(target, "part one. part two", { operationId: "op-1" });
  assert.deepEqual(writes(fake).map((call) => call.params.text), ["part one.", "part two", "part two"], "only the failed chunk is retried");
  assert.deepEqual(await adapter.deliver(target, "part one. part two", { operationId: "op-1" }), result);
  assert.equal(writes(fake).length, 3, "a repeated delivery posts nothing");
  await adapter.deliver(target, "no op id");
  assert.equal(writes(fake).length, 4);
});
