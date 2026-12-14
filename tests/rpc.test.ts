import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { IMsgRpcClient, IMsgRpcError, resolveImsgBinary, type IMsgMessage } from "@unblocklabs/ooda-imsg";
import type { IMsgRpcClientOptions } from "../dist/rpc.js";
import { FAKE_IMSG, fakeImsg, own, until } from "./helpers.ts";

function client(t: TestContext, opts: Partial<IMsgRpcClientOptions> = {}) {
  const warnings: string[] = [];
  const instance = new IMsgRpcClient({
    cliPath: FAKE_IMSG, timeoutMs: 5_000, shutdownTimeoutMs: 1_000,
    logger: { debug: () => {}, warn: (text) => warnings.push(text) }, ...opts,
  });
  own(() => instance.stop());
  t.after(() => instance.stop()); // For spawnImpl clients with no fake dir; stop is idempotent.
  return { client: instance, warnings };
}

test("handshake reports capabilities and correlates out-of-order responses by id", async (t) => {
  const fake = fakeImsg(t, { delays: { "chats.list": 150 } });
  const { client: rpc } = client(t, { dbPath: "/tmp/test-chat.db" });
  const caps = await rpc.start();
  assert.equal(caps.version, "0.15.9");
  assert.equal(caps.databaseReady, true);
  assert.equal(caps.bridgeReady, true);
  assert.ok(rpc.supports("send.rich"));
  assert.deepEqual(fake.spawns()[0].argv, ["rpc", "--db", "/tmp/test-chat.db"]);
  assert.deepEqual(fake.calls().map((call) => call.method), ["initialize", "status"]);

  const order: string[] = [];
  const slow = rpc.request<{ chats: unknown[] }>("chats.list", { limit: 1 }).then((result) => { order.push("chats.list"); return result; });
  const fast = rpc.request<{ version: string }>("status").then((result) => { order.push("status"); return result; });
  const [chats, status] = await Promise.all([slow, fast]);
  assert.deepEqual(order, ["status", "chats.list"]);
  assert.equal(chats.chats.length, 1);
  assert.equal(status.version, "0.15.9");
});

test("bridge methods are unsupported when the IMCore bridge is down", async (t) => {
  fakeImsg(t, { bridge: false });
  const { client: rpc } = client(t);
  const caps = await rpc.start();
  assert.equal(caps.bridgeReady, false);
  assert.equal(rpc.supports("send"), true);
  for (const method of ["send.rich", "send.attachment", "tapback", "typing", "read", "message.edit", "message.unsend"]) {
    assert.equal(rpc.supports(method), false, method);
  }
});

test("protocol errors are typed with disposition, retry safety and lane poisoning", async (t) => {
  fakeImsg(t, {
    errors: {
      send: [
        { code: -32001, message: "delivery unconfirmed", data: { disposition: "may_have_completed", retry_safe: false, transport: "applescript" } },
        { code: -32004, message: "mutation lane busy", data: { disposition: "still_in_flight" } },
      ],
    },
  });
  const { client: rpc, warnings } = client(t);
  await rpc.start();

  const strict = await rpc.request("send", { to: "+15551234567", chat_id: 1, text: "x" }).catch((error: unknown) => error);
  assert.ok(strict instanceof IMsgRpcError);
  assert.equal(strict.code, -32602);
  assert.match(strict.message, /mutually exclusive selectors/);
  assert.equal(strict.disposition, "not_started");
  assert.equal(strict.retrySafe, true);

  const unknown = await rpc.request("chats.list", { limit: 1, bogus: true }).catch((error: unknown) => error);
  assert.ok(unknown instanceof IMsgRpcError && /unknown parameter: bogus/.test(unknown.message));
  const wrongType = await rpc.request("chats.list", { limit: "5" }).catch((error: unknown) => error);
  assert.ok(wrongType instanceof IMsgRpcError && wrongType.code === -32602);

  const uncertain = await rpc.request("send", { to: "+15551234567", text: "x" }).catch((error: unknown) => error);
  assert.ok(uncertain instanceof IMsgRpcError);
  assert.equal(uncertain.code, -32001);
  assert.equal(uncertain.disposition, "may_have_completed");
  assert.equal(uncertain.retrySafe, false);
  assert.equal(uncertain.data?.transport, "applescript");

  const poisoned = await rpc.request("send", { to: "+15551234567", text: "x" }).catch((error: unknown) => error);
  assert.ok(poisoned instanceof IMsgRpcError && poisoned.isMutationLanePoisoned && !poisoned.retrySafe);
  assert.ok(warnings.some((text) => /mutation lane/.test(text)));

  assert.equal(new IMsgRpcError("send.rich", -32002, "bridge down").disposition, "not_started");
  assert.equal(new IMsgRpcError("send", -32001, "x").disposition, "may_have_completed");
  assert.equal(new IMsgRpcError("send", -32004, "x").isMutationLanePoisoned, true);
});

test("imsg's error.data diagnostic survives into the surfaced error, string or structured", async (t) => {
  fakeImsg(t, {
    errors: {
      "messages.history": { code: -32602, message: "Invalid params", data: "chat_id must be an integer" },
      "messages.search": { code: -32602, message: "Invalid params", data: { detail: "query is required", disposition: "not_started" } },
    },
  });
  const { client: rpc } = client(t);
  await rpc.start();

  const history = await rpc.request("messages.history", { chat_id: 1 }).catch((error: unknown) => error);
  assert.ok(history instanceof IMsgRpcError);
  assert.equal(history.message, "imsg messages.history: Invalid params: chat_id must be an integer");
  assert.equal(history.data?.detail, "chat_id must be an integer");
  assert.equal(history.disposition, "not_started");

  const search = await rpc.request("messages.search", { query: "" }).catch((error: unknown) => error);
  assert.ok(search instanceof IMsgRpcError);
  assert.equal(search.message, "imsg messages.search: Invalid params: query is required");
  assert.deepEqual(search.data, { detail: "query is required", disposition: "not_started" });
});

test("timeouts and aborts distinguish not_started from may_have_completed; 0 disables the timeout", async (t) => {
  fakeImsg(t, { delays: { "chats.list": 200 } });
  const { client: rpc } = client(t);
  await assert.rejects(rpc.request("status"), (error: unknown) =>
    error instanceof IMsgRpcError && error.disposition === "not_started" && /not connected/.test(error.message));
  await rpc.start();

  rpc.configure({ timeoutMs: 20 });
  const timedOut = await rpc.request("chats.list", { limit: 1 }).catch((error: unknown) => error);
  assert.ok(timedOut instanceof IMsgRpcError);
  assert.equal(timedOut.code, undefined);
  assert.equal(timedOut.disposition, "may_have_completed");
  assert.equal(timedOut.data?.transport, "timeout");

  const unlimited = await rpc.request<{ chats: unknown[] }>("chats.list", { limit: 2 }, { timeoutMs: 0 });
  assert.equal(unlimited.chats.length, 2, "the late single-chat response belongs to the timed-out request");

  const before = new AbortController();
  before.abort();
  const notStarted = await rpc.request("status", {}, { signal: before.signal }).catch((error: unknown) => error);
  assert.ok(notStarted instanceof IMsgRpcError && notStarted.disposition === "not_started");

  const after = new AbortController();
  const pending = rpc.request("chats.list", {}, { signal: after.signal });
  after.abort();
  const aborted = await pending.catch((error: unknown) => error);
  assert.ok(aborted instanceof IMsgRpcError && aborted.disposition === "may_have_completed");
});

test("NDJSON framing survives split chunks, multibyte splits, blank and non-JSON lines", async (t) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => { child.emit("close", null, "SIGTERM"); return true; } });
  const frames: Array<{ id: number; method: string }> = [];
  let buffered = "";
  stdin.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split("\n");
    buffered = lines.pop()!;
    frames.push(...lines.map((line) => JSON.parse(line)));
  });
  const messages: IMsgMessage[] = [];
  const { client: rpc, warnings } = client(t, {
    spawnImpl: () => child as unknown as ChildProcessWithoutNullStreams,
    onMessage: (message) => messages.push(message),
  });
  const started = rpc.start();
  await until(() => frames.length === 1);
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frames[0].id, result: {} })}\n`);
  await until(() => frames.length === 2);
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frames[1].id, result: { version: "0.16.0" } })}\n`);
  await started;

  const reply = rpc.request<{ text: string }>("messages.history", { chat_id: 1 });
  await until(() => frames.length === 3);
  const bytes = Buffer.from(`\n  \nnot json\n${JSON.stringify({ jsonrpc: "2.0", id: frames[2].id, result: { text: "héllo 😀" } })}\n`);
  const split = bytes.indexOf(Buffer.from("😀")) + 2; // Mid code point.
  stdout.write(bytes.subarray(0, 10));
  stdout.write(bytes.subarray(10, split));
  stdout.write(bytes.subarray(split));
  assert.equal((await reply).text, "héllo 😀");
  assert.ok(warnings.some((text) => /non-JSON/.test(text)));
  stderr.write("progress noise on stderr\n");
  stdout.write(`{"jsonrpc":"2.0","method":"message","params":{"message":{"id":5,"text":"tail"}}}`);
  stdout.end();
  await until(() => messages.length === 1, "unterminated final frame flushed on end");
  assert.equal(rpc.sinceRowid, 5);
});

test("unexpected exit reconnects with backoff and resubscribes from the new-row cursor", async (t) => {
  const fake = fakeImsg(t);
  const events: string[] = [];
  const messages: IMsgMessage[] = [];
  const { client: rpc } = client(t, {
    reconnect: { minMs: 10, maxMs: 40 },
    watch: { attachments: true, include_reactions: true, debounce_ms: 0, buffer_limit: 64 },
    onMessage: (message) => messages.push(message),
    onLifecycle: (event) => events.push(event),
  });
  await rpc.start();
  assert.deepEqual(fake.calls("watch.subscribe")[0].params, { attachments: true, include_reactions: true, debounce_ms: 0, buffer_limit: 64 });
  const notify = (params: Record<string, unknown>) => rpc.request("fake.notify", { method: "message", params });
  await notify({ message: { id: 200, guid: "a", text: "one" } });
  await notify({ message: { id: 201, guid: "b", text: "two" } });
  await notify({ type: "edited", message: { id: 900, guid: "a", text: "one (edited)" } });
  await notify({ message: { id: 901, guid: "a", type: "unsent" } });
  await until(() => messages.length === 4);
  assert.equal(rpc.sinceRowid, 201, "edits and unsends never move the cursor");

  fake.scenario({ failSpawns: 3 }); // The next two restarts fail before the handshake.
  await rpc.request("fake.crash", { code: 3 }).catch(() => {});
  await until(() => events.includes("reconnected"), "reconnect");
  assert.deepEqual(events, ["connected", "disconnected", "reconnected"]);
  assert.equal(fake.spawns().length, 4);
  const subscribes = fake.calls("watch.subscribe");
  assert.equal(subscribes.at(-1)!.params.since_rowid, 201);
  assert.ok(rpc.connected);
  await rpc.request("status");
});

test("watch.overflow resubscribes from resume_after_rowid and replays the gap", async (t) => {
  const fake = fakeImsg(t, { backlog: [{ id: 150, guid: "gap-1", text: "missed" }, { id: 151, guid: "gap-2", text: "missed too" }] });
  const messages: IMsgMessage[] = [];
  const { client: rpc, warnings } = client(t, { sinceRowid: 100, watch: { include_reactions: true }, onMessage: (message) => messages.push(message) });
  await rpc.start();
  await until(() => messages.length === 2, "initial backlog");
  await rpc.request("fake.notify", { method: "watch.overflow", params: { subscription: 999_999, resume_after_rowid: 1 } });
  await rpc.request("fake.notify", { method: "watch.overflow", params: { resume_after_rowid: 149, dropped: 2 } });
  await until(() => fake.calls("watch.subscribe").length === 2, "resubscribe");
  assert.equal(fake.calls("watch.subscribe")[1].params.since_rowid, 149, "stale subscription overflow ignored");
  await until(() => messages.length === 4, "gap replay");
  assert.deepEqual(messages.slice(2).map((message) => message.guid), ["gap-1", "gap-2"]);
  assert.ok(warnings.some((text) => /overflow/.test(text)));
});

test("stop unsubscribes and drains over stdin EOF without signals", async (t) => {
  const fake = fakeImsg(t);
  const { client: rpc, warnings } = client(t, { watch: {} });
  await rpc.start();
  const subscription = fake.calls("watch.subscribe").length;
  assert.equal(subscription, 1);
  await rpc.stop();
  assert.deepEqual(fake.calls("watch.unsubscribe").map((call) => call.params), [{ subscription: 1 }]);
  assert.equal(rpc.connected, false);
  assert.deepEqual(warnings, []);
  await rpc.stop(); // Idempotent.
});

test("stop escalates to SIGKILL when imsg ignores EOF and SIGTERM", async (t) => {
  fakeImsg(t, { hangOnEof: true, ignoreSigterm: true });
  const { client: rpc, warnings } = client(t, { shutdownTimeoutMs: 50 });
  await rpc.start();
  const started = Date.now();
  await rpc.stop();
  assert.ok(Date.now() - started < 2_000);
  assert.ok(warnings.some((text) => /SIGKILL/.test(text)));
});

test("resolveImsgBinary checks explicit paths, PATH, then Homebrew prefixes", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "imsg-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "imsg");
  writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(dir, "not-exec"), "", { mode: 0o644 });
  assert.equal(resolveImsgBinary(bin), bin);
  assert.equal(resolveImsgBinary(path.join(dir, "not-exec")), null);
  assert.equal(resolveImsgBinary(path.join(dir, "missing")), null);
  assert.equal(resolveImsgBinary("imsg", { PATH: dir }), bin);
  assert.equal(resolveImsgBinary("imsg", { PATH: "/nonexistent" }, [path.join(dir, "missing"), bin]), bin);
  assert.equal(resolveImsgBinary("imsg", { PATH: "/nonexistent" }, []), null);
});

test("watch.subscribe without since_rowid starts at the live tail; seedCursorFromTail resumes from the newest row", async (t) => {
  const fake = fakeImsg(t, {
    backlog: [{ id: 150, guid: "old", text: "old" }, { id: 151, guid: "new", text: "new" }],
    history: [{ id: 150, chat_id: 1, text: "old" }],
  });
  const messages: IMsgMessage[] = [];
  const { client: tail } = client(t, { watch: {}, onMessage: (message) => messages.push(message) });
  await tail.start();
  await tail.request("status");
  assert.equal(messages.length, 0, "no history replay without a cursor");
  await tail.stop();

  const { client: seeded } = client(t, { watch: {}, seedCursorFromTail: true, onMessage: (message) => messages.push(message) });
  await seeded.start();
  assert.equal(fake.calls("watch.subscribe").at(-1)!.params.since_rowid, 150);
  await until(() => messages.length === 1);
  assert.equal(messages[0].guid, "new");
  assert.equal(seeded.sinceRowid, 151);
});
