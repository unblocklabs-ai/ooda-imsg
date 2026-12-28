import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { MediumDeliveryOptions, OodaHostContext } from "@unblocklabs/ooda-sdk";
import { IMessageAdapter, IMessagePostUncertainError } from "@unblocklabs/ooda-imsg";
import { BASE_CONFIG, DM_CHANNEL, adapterFixture, dm, fakeImsg, hostFixture, own, until, writes } from "./helpers.ts";

type Fixture = ReturnType<typeof hostFixture>;
const NOT_STARTED = { code: -32002, message: "bridge not ready", data: { disposition: "not_started", retry_safe: true } };
const REJECT_FIRST = { errors: { send: [NOT_STARTED] } };
const UNCERTAIN = { code: -32001, message: "send unconfirmed", data: { disposition: "may_have_completed", retry_safe: false } };
const target = { channelId: DM_CHANNEL, accountId: "default" };
const operationId = "turn:event-1:final";
const THREE_CHUNKS = "part one. part two. part six.";

/** Makes the fixture an SDK 1.15 host; returns the medium IDs it was told are ready. */
function sdk15({ host }: Fixture): string[] {
  const ready: string[] = [];
  Object.assign(host, { sdkMinorVersion: 15, notifyMediumReady: (id: string) => { ready.push(id); } });
  return ready;
}

/** An outbox fixture: the host has recorded the envelope intent, as it does before calling `deliver`. */
async function outbox(t: TestContext, scenario: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  const fixture = await adapterFixture(t, { maxMessageChars: 10, ...settings }, scenario, sdk15);
  const record = (id: string, status: "in_flight" | "committed" | "failed" | "unknown", messageId?: string, runId = "run-first") =>
    fixture.host.recordOutboundIntent({
      operationId: id, sessionId: "session-envelope", runId, medium: "imessage", target, status, platformReceipt: { action: "send", messageId },
    });
  record(operationId, "in_flight");
  const deliver = (opts: MediumDeliveryOptions = {}, text = THREE_CHUNKS) => fixture.adapter.deliver(target, text, { operationId, ...opts });
  const texts = () => writes(fixture.fake).map(({ params }) => params.text);
  return { ...fixture, record, deliver, texts };
}

async function restart(host: OodaHostContext, adapter: IMessageAdapter, pluginConfig = host.pluginConfig) {
  await adapter.stop();
  const restarted = new IMessageAdapter(Object.assign(host, { pluginConfig }));
  own(() => restarted.stop());
  await restarted.start();
  return restarted;
}

const failure = (promise: Promise<unknown>) => promise.then(
  () => assert.fail("expected a rejection"),
  (error: Error & { outcomeUnknown?: boolean; definiteNotDelivered?: boolean }) => error,
);

test("#17: a persisted committed chunk is skipped and the rest are sent under the envelope's session", async (t) => {
  const { record, deliver, texts, intents, adapter } = await outbox(t, REJECT_FIRST);
  assert.equal(adapter.supportsIdempotentDelivery, true);
  await failure(deliver()); // Records the chunk plan.
  record(`${operationId}:0`, "committed", "guid-from-last-boot");
  const before = intents.length;
  assert.deepEqual(await deliver({ runId: "run-retry" }), { messageId: "guid-from-last-boot" });
  assert.deepEqual(texts().slice(1), ["part two.", "part six."]);
  assert.deepEqual(intents.slice(before).map((intent) => [intent.operationId, intent.sessionId, intent.status]), [
    [`${operationId}:1`, "session-envelope", "in_flight"], [`${operationId}:1`, "session-envelope", "committed"],
    [`${operationId}:2`, "session-envelope", "in_flight"], [`${operationId}:2`, "session-envelope", "committed"],
  ]);
});

for (const status of ["unknown", "in_flight"] as const) {
  test(`#17: a persisted ${status} chunk throws outcomeUnknown and is never reposted`, async (t) => {
    const { record, deliver, texts } = await outbox(t, REJECT_FIRST);
    await failure(deliver());
    record(`${operationId}:0`, "committed", "guid-0");
    record(`${operationId}:1`, status);
    const error = await failure(deliver());
    assert.ok(error instanceof IMessagePostUncertainError);
    assert.equal(error.outcomeUnknown, true);
    assert.match(error.message, new RegExp(`already ${status}`));
    assert.deepEqual(texts().slice(1), []);
  });
}

for (const [name, overrides] of [["medium", { medium: "slack" }], ["chat", { target: { channelId: "C-other" } }]] as const) {
  test(`another ${name}'s operation named like a chunk is never mistaken for it`, async (t) => {
    const { host, adapter, deliver, texts, intents } = await outbox(t);
    host.recordOutboundIntent({ operationId: `${operationId}:0`, sessionId: "session-operator", medium: "imessage", target, status: "committed", ...overrides });
    await deliver();
    assert.deepEqual(texts(), ["part one.", "part two.", "part six."]);
    assert.equal(intents.filter((intent) => intent.operationId === `${operationId}:0`).length, 1, "the other operation's record is untouched");
    const restarted = await restart(host, adapter);
    await restarted.deliver(target, THREE_CHUNKS, { operationId });
    assert.equal(texts().length, 3, "our own chunk is still recognized after a restart");
  });
}

test("a same-chat chunk without a recorded plan is outcomeUnknown, not skipped", async (t) => {
  const { record, deliver, texts } = await outbox(t);
  record(`${operationId}:0`, "committed", "guid-operator");
  assert.equal((await failure(deliver())).outcomeUnknown, true);
  assert.deepEqual(texts(), []);
});

for (const restarts of [false, true]) {
  test(`changing maxMessageChars after a partial delivery is outcomeUnknown (${restarts ? "persisted" : "in memory"})`, async (t) => {
    const { host, adapter, deliver, texts } = await outbox(t, { errors: { send: [null, NOT_STARTED] } });
    await failure(deliver());
    await adapter.onConfigReload({ ...BASE_CONFIG, maxMessageChars: 20 });
    const live = restarts ? await restart(host, adapter, { ...BASE_CONFIG, maxMessageChars: 20 }) : adapter;
    const error = await failure(live.deliver(target, THREE_CHUNKS, { operationId }));
    assert.ok(error instanceof IMessagePostUncertainError);
    assert.match(error.message, /chunk plan/);
    assert.deepEqual(texts(), ["part one.", "part two."], "nothing omitted silently or sent twice");
  });
}

test("changing maxMessageChars before anything was posted just uses the new split", async (t) => {
  const { adapter, deliver, texts } = await outbox(t, REJECT_FIRST);
  await failure(deliver());
  await adapter.onConfigReload({ ...BASE_CONFIG, maxMessageChars: 20 });
  await deliver();
  assert.deepEqual(texts().slice(1), ["part one. part two.", "part six."]);
});

test("overlapping deliveries of one operation post once; other operations are not held up", async (t) => {
  const { deliver, texts, record } = await outbox(t, { delays: { send: 150 } });
  record("other", "in_flight");
  const first = deliver({}, "hello");
  const second = deliver({}, "hello");
  const controller = new AbortController();
  const aborted = failure(deliver({ signal: controller.signal }, "hello"));
  const other = deliver({ operationId: "other" }, "other");
  await until(() => texts().length === 2, "both operations in flight together");
  controller.abort();
  assert.equal((await aborted).name, "AbortError");
  assert.deepEqual(await first, await second);
  await other;
  assert.deepEqual(texts().toSorted(), ["hello", "other"]);
});

test("an overlapping delivery never reposts after an uncertain send, even with no session to record it", async (t) => {
  const { adapter, fake } = await adapterFixture(t, {}, { delays: { send: 50 }, errors: { send: [UNCERTAIN] } });
  const attempts = await Promise.all([1, 2].map(() => failure(adapter.deliver(target, "hello", { operationId: "no-session" }))));
  assert.deepEqual(attempts.map((error) => error.outcomeUnknown), [true, true]);
  assert.equal(writes(fake).length, 1);
});

test("hosts that ignore the operationId filter are read once per delivery", async (t) => {
  const { host, deliver, texts } = await outbox(t);
  const list = host.transcripts.listOutboundIntents;
  let reads = 0;
  Object.assign(host.transcripts, { listOutboundIntents: () => { reads++; return list(); } });
  host.recordOutboundIntent({ operationId: "unrelated", sessionId: "s", medium: "slack", target, status: "committed" });
  await deliver();
  assert.equal(reads, 1);
  assert.equal(texts().length, 3);
});

for (const change of [{ dbPath: "/other/chat.db" }, { accountId: "other" }]) {
  test(`a host-owned reply is refused after a ${Object.keys(change)[0]} switch and sent once switched back`, async (t) => {
    const { notify, controls, dispatches, adapter, texts } = await outbox(t);
    controls.dispatch = async () => ({ delivery: { operationId, state: "pending" } });
    await notify(dm());
    await until(() => dispatches.length === 1);
    const { native } = dispatches[0].reply!;
    const queued = { channelId: DM_CHANNEL };
    await adapter.onConfigReload({ ...BASE_CONFIG, ...change });
    assert.match((await failure(adapter.deliver(queued, "private", { operationId, native }))).message, /account or database changed/);
    assert.deepEqual(texts(), []);
    await adapter.onConfigReload({ ...BASE_CONFIG });
    await adapter.deliver(queued, "private", { operationId, native });
    assert.deepEqual(texts(), ["private"]);
  });
}

test("#17: a persisted failed chunk is resent, even when the retry has another runId", async (t) => {
  const { record, deliver, texts } = await outbox(t);
  record(`${operationId}:0`, "failed");
  await deliver({ runId: "run-retry" });
  assert.deepEqual(texts(), ["part one.", "part two.", "part six."]);
});

test("#17: a restarted adapter finishes a partial delivery from persisted intents alone", async (t) => {
  const { host, adapter, deliver, texts } = await outbox(t, { errors: { send: [null, NOT_STARTED] } });
  const partial = await failure(deliver());
  assert.equal(partial.definiteNotDelivered, undefined, "chunk 0 is already out, so the delivery as a whole was not rejected");
  assert.equal(partial.outcomeUnknown, undefined, "the host may retry it");
  const restarted = await restart(host, adapter); // The fake's error sequence restarts with its process: its second send is rejected again.
  await failure(restarted.deliver(target, THREE_CHUNKS, { operationId }));
  await restarted.deliver(target, THREE_CHUNKS, { operationId });
  assert.deepEqual(texts(), ["part one.", "part two.", "part two.", "part six.", "part six."], "only rejected chunks are sent again");
});

test("#19: a proven pre-dispatch rejection is definiteNotDelivered and the retry sends", async (t) => {
  const { deliver, texts, intents } = await outbox(t, { errors: { send: [NOT_STARTED] } });
  const error = await failure(deliver({}, "hello"));
  assert.equal(error.definiteNotDelivered, true);
  assert.equal(error.outcomeUnknown, undefined);
  assert.equal(intents.at(-1)!.status, "failed");
  assert.match(String((await deliver({}, "hello")).messageId), /^fake-guid-/);
  assert.deepEqual(texts(), ["hello", "hello"]);
});

test("#19: imsg exiting mid-send is outcomeUnknown and is never reposted", async (t) => {
  const { adapter, deliver, texts, intents } = await outbox(t, { delays: { send: 60_000 } });
  const attempt = failure(deliver({}, "hello"));
  await until(() => texts().length === 1, "send dispatched");
  await adapter.rpc.request("fake.crash").catch(() => {});
  const error = await attempt;
  assert.ok(error instanceof IMessagePostUncertainError);
  assert.equal(error.outcomeUnknown, true);
  assert.equal("definiteNotDelivered" in error, false);
  assert.equal(intents.at(-1)!.status, "unknown");
  await until(() => adapter.readiness() === "ready", "reconnected");
  assert.equal((await failure(deliver({}, "hello"))).outcomeUnknown, true);
  assert.deepEqual(texts(), ["hello"]);
});

for (const [replyToMode, replyToEveryChunk] of [["first", false], ["all", true]] as const) {
  test(`host-owned reply (${replyToMode}): the turn sends nothing and deliver() threads the outbox's native options`, async (t) => {
    const { fake, notify, controls, dispatches, adapter, texts, deliver } = await outbox(t, {}, { replyToMode });
    controls.dispatch = async () => ({ text: "not sent by the plugin", delivery: { operationId, state: "pending" } });
    const message = dm();
    await notify(message);
    await until(() => dispatches.length === 1 && adapter.pendingReplies() === 0, "turn settled");
    const { scope, ...native } = dispatches[0].reply!.native!;
    assert.equal(dispatches[0].reply!.owner, "host");
    assert.deepEqual(native, { replyTo: message.guid, replyToEveryChunk });
    assert.match(String(scope), /^[0-9a-f]{16}$/);
    assert.deepEqual(texts(), []);
    await deliver({ native: dispatches[0].reply!.native });
    assert.deepEqual(writes(fake).map(({ params }) => params.reply_to), [0, 1, 2].map((index) => index === 0 || replyToEveryChunk ? message.guid : undefined));
  });
}

test("an interrupted turn sends nothing; a cancelled or failed turn without a delivery still posts its notice", async (t) => {
  const { notify, controls, dispatches, adapter, texts } = await outbox(t, {}, { maxMessageChars: 0 });
  const settled = (count: number) => until(() => dispatches.length === count && adapter.pendingReplies() === 0, `turn ${count} settled`);
  controls.dispatch = async () => ({ interrupted: true, aborted: true, text: "" });
  await notify(dm());
  await settled(1);
  assert.deepEqual(texts(), []);
  controls.dispatch = async () => ({ aborted: true, text: "" });
  await notify(dm());
  await settled(2);
  controls.dispatch = async () => { throw new Error("runner exploded"); };
  await notify(dm());
  await settled(3);
  assert.deepEqual(texts(), ["Turn cancelled.", "Could not complete this turn."]);
});

test("retract is a no-op", async (t) => {
  const { deliver, texts, intents } = await outbox(t);
  assert.deepEqual(await deliver({ retract: true }, ""), {});
  assert.deepEqual(texts(), []);
  assert.equal(intents.length, 1, "only the host's envelope");
});

test("hosts below SDK 1.15 keep plugin-owned replies and get no readiness calls", async (t) => {
  let notified = 0;
  const { fake, notify, dispatches } = await adapterFixture(t, {}, {}, ({ host }) => {
    Object.assign(host, { sdkMinorVersion: 14, notifyMediumReady: () => { notified++; } } satisfies Partial<OodaHostContext>);
  });
  await notify(dm({ text: "hi" }));
  await until(() => writes(fake).length === 1);
  assert.equal("reply" in dispatches[0], false);
  assert.equal(writes(fake)[0].params.text, "echo: hi");
  assert.equal(notified, 0);
});

test("pendingReplies counts running and queued turns until their reply is sent", async (t) => {
  const { fake, notify, controls, adapter, committed } = await adapterFixture(t, { replyToMode: "off" }, { delays: { send: 100 } });
  const release = Promise.withResolvers<void>();
  controls.dispatch = async () => { await release.promise; return { text: "done" }; };
  assert.equal(adapter.pendingReplies(), 0);
  await notify(dm());
  await notify(dm());
  await until(() => committed.size === 2);
  assert.equal(adapter.pendingReplies(), 2);
  release.resolve();
  await until(() => writes(fake).length === 1);
  assert.equal(adapter.pendingReplies(), 2, "a reply still sending is not settled");
  await until(() => adapter.pendingReplies() === 0);
  assert.equal(writes(fake).length, 2);
});

test("readiness follows the RPC connection and the host is notified on connect and reconnect", async (t) => {
  const fake = fakeImsg(t);
  const fixture = hostFixture({ ...BASE_CONFIG, reconnectMinMs: 100, reconnectMaxMs: 100 }, fake.dir);
  const ready = sdk15(fixture);
  const adapter = new IMessageAdapter(fixture.host);
  own(() => adapter.stop());
  assert.equal(adapter.readiness(), "connecting");
  const readinessWhenNotified: string[] = [];
  fixture.host.notifyMediumReady = (id) => { ready.push(id); readinessWhenNotified.push(adapter.readiness()); };
  await adapter.start();
  assert.equal(adapter.readiness(), "ready");
  assert.deepEqual(ready, ["imessage"]);
  await adapter.rpc.request("fake.crash").catch(() => {});
  assert.equal(adapter.readiness(), "degraded");
  await until(() => ready.length === 2, "reconnect notification");
  assert.deepEqual(readinessWhenNotified, ["ready", "ready"]);
  await adapter.stop();
  assert.equal(adapter.readiness(), "connecting");
});

test("a failed start is degraded until the next attempt begins", async (t) => {
  const fake = fakeImsg(t, { errors: { initialize: { code: -32000, message: "outage" } } });
  const adapter = new IMessageAdapter(hostFixture({ ...BASE_CONFIG }, fake.dir).host);
  own(() => adapter.stop());
  assert.match((await failure(adapter.start())).message, /outage/);
  assert.equal(adapter.readiness(), "degraded");
  fake.scenario({ errors: {}, delays: { initialize: 100 } });
  const retry = adapter.start();
  await until(() => fake.calls("initialize").length === 2, "second attempt");
  assert.equal(adapter.readiness(), "connecting");
  await retry;
  assert.equal(adapter.readiness(), "ready");
});

test("a throwing notifyMediumReady is logged and breaks neither start nor reconnect", async (t) => {
  const { adapter, fake, warnings } = await adapterFixture(t, {}, {}, ({ host }) => {
    Object.assign(host, { sdkMinorVersion: 15, notifyMediumReady: () => { throw new Error("host is busy"); } });
  });
  await adapter.rpc.request("fake.crash").catch(() => {});
  await until(() => warnings.filter((text) => /readiness notification failed/.test(text)).length === 2, "both failures logged");
  assert.equal(adapter.readiness(), "ready");
  assert.equal(fake.spawns().length, 2);
});

test("stop() promptly cancels a start whose handshake never answers, without leaking imsg", async (t) => {
  const fake = fakeImsg(t, { delays: { initialize: 60_000 }, hangOnEof: true, ignoreSigterm: true });
  // No timeouts at all: only cancellation can end this start.
  const fixture = hostFixture({ ...BASE_CONFIG, rpcTimeoutMs: 0, shutdownTimeoutMs: 0 }, fake.dir);
  const ready = sdk15(fixture);
  const adapter = new IMessageAdapter(fixture.host);
  own(() => adapter.stop());
  const start = failure(adapter.start());
  await until(() => fake.calls("initialize").length === 1, "handshake stalled");
  assert.equal(adapter.readiness(), "connecting");
  const queued = failure(adapter.start());
  const began = Date.now();
  await adapter.stop();
  assert.ok(Date.now() - began < 1_000, "stop did not wait for the handshake");
  assert.match((await start).message, /cancelled by stop/);
  assert.match((await queued).message, /cancelled by stop/);
  const [{ pid }] = fake.spawns();
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "imsg exited");
  await delay(50);
  assert.equal(fake.spawns().length, 1, "no reconnect");
  assert.deepEqual(ready, []);

  fake.scenario({ delays: {}, hangOnEof: false, ignoreSigterm: false });
  await adapter.start();
  assert.equal(adapter.readiness(), "ready", "a cancelled adapter can start again");
});
