import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type {
  DispatchAcceptedTurnInput, IngestMessageInput, OodaHostContext, PendingIngressDispatch, RunnerTurnResult,
  SignalInput, ToolCallContext,
} from "@unblocklabs/ooda-sdk";
import { IMessageAdapter, type IMsgMessage } from "@unblocklabs/ooda-imsg";

export const FAKE_IMSG = fileURLToPath(new URL("./fixtures/fake-imsg.mjs", import.meta.url));
chmodSync(FAKE_IMSG, 0o755);

export type Call = { pid: number; method: string; params: Record<string, unknown> };

const owners = new Set<() => Promise<void>>();
/** Registers a client/adapter stop that must finish before the fake's scratch dir is removed. */
export function own(stop: () => Promise<void>): void {
  owners.add(stop);
}

/** A scratch dir for one fake imsg. Tests in a file run serially, so the env var is safe to swap. */
export function fakeImsg(t: TestContext, initial: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "fake-imsg-"));
  const previous = process.env.FAKE_IMSG_DIR;
  process.env.FAKE_IMSG_DIR = dir;
  t.after(async () => {
    // Stop every imsg child first: a live child (or reconnect timer) would write here and keep the runner alive.
    for (const stop of [...owners].reverse()) await stop();
    owners.clear();
    process.env.FAKE_IMSG_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  let current = { ...initial };
  const save = () => writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(current));
  save();
  const read = <T>(file: string): T[] => {
    try {
      return readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
    } catch {
      return [];
    }
  };
  return {
    dir,
    scenario(update: Record<string, unknown>) {
      current = { ...current, ...update };
      save();
    },
    calls: (method?: string) => read<Call>("calls.ndjson").filter((call) => !method || call.method === method),
    spawns: () => read<{ pid: number; argv: string[] }>("spawns.ndjson"),
  };
}
export type FakeImsg = ReturnType<typeof fakeImsg>;

export async function until(condition: () => unknown, message = "condition", timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${message}`);
    await delay(5);
  }
}

let rowid = 100;
export function dm(overrides: Partial<IMsgMessage> = {}): IMsgMessage {
  const id = ++rowid;
  return {
    id, guid: `msg-${id}`, chat_id: 1, chat_guid: "iMessage;-;+15551234567", chat_identifier: "+15551234567",
    is_group: false, sender: "+15551234567", is_from_me: false, text: "hello", created_at: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
}

export function group(overrides: Partial<IMsgMessage> = {}): IMsgMessage {
  return dm({
    chat_id: 7, chat_guid: "iMessage;+;chat777", chat_identifier: "chat777", is_group: true,
    sender: "friend@example.com", sender_name: "Friend", ...overrides,
  });
}

export const DM_CHANNEL = "iMessage;-;+15551234567";
export const GROUP_CHANNEL = "iMessage;+;chat777";

export function hostFixture(pluginConfig: Record<string, unknown>, stateDir = tmpdir()) {
  const committed = new Map<string, IngestMessageInput & { sessionId: string }>();
  const dispatches: DispatchAcceptedTurnInput[] = [];
  const intents: Parameters<OodaHostContext["recordOutboundIntent"]>[0][] = [];
  const signals: SignalInput[] = [];
  const warnings: string[] = [];
  const pendingIngress: PendingIngressDispatch[] = [];
  const capabilities = new Map<string, unknown>();
  const controls = {
    dispatch: async (input: DispatchAcceptedTurnInput): Promise<Partial<RunnerTurnResult>> => ({ text: `echo: ${input.prompt}` }),
    signals: true,
  };
  const noop = () => {};
  const missing = () => { throw new Error("Unexpected host call"); };
  const sessionFor = (key: string) => [...committed.values()].some((item) => item.sessionKey === key)
    ? {
        sessionId: `session:${key}`, sessionKey: key, conversationId: "conversation", lane: "user" as const,
        parentSessionId: null, activeLeafEventId: null, rewriteGeneration: "0", status: "active" as const,
        title: null, createdAt: 0, updatedAt: 0,
      }
    : null;
  const host: OodaHostContext = {
    agentId: "agent", agent: "agent", agentName: "Agent", configPath: "", workspace: tmpdir(), stateDir,
    timezone: "UTC", sdkApiVersion: 1, sdkMinorVersion: 13,
    defaults: { thinkingLevel: "off", autoApproveRunnerPrompts: false, claudeIdleTimeoutSec: 0 },
    pluginConfig,
    logger: { debug: noop, info: noop, warn: (text) => warnings.push(text), error: (text) => warnings.push(text) },
    transcripts: {
      agentId: "agent", dbPath: "", readerModuleUrl: "",
      listSessions: missing, getSession: missing, getSessionByKey: sessionFor, getConversation: () => null,
      readActiveBranch: missing, readVisibleDelta: missing, eventsSince: missing, onCommitted: missing,
      listOutboundIntents: ({ operationId } = {}) => [...new Map(intents.map((intent) => [intent.operationId, intent])).values()]
        .filter((intent) => !operationId || intent.operationId === operationId)
        .map((intent) => ({
          intentId: intent.operationId, runId: intent.runId ?? "", sessionId: intent.sessionId, medium: intent.medium,
          target: intent.target.channelId, status: intent.status, externalId: (intent.platformReceipt?.externalId ?? intent.platformReceipt?.messageId) as string | undefined,
          createdAt: 0, updatedAt: 0,
        })),
    },
    children: { onEvent: () => noop, setCardMessageId: noop },
    registerCapability: (name, impl) => { capabilities.set(name, impl); },
    capability: missing, registerRpc: missing,
    commitIngress(input) {
      const sessionId = `session:${input.sessionKey}`;
      const accepted = !committed.has(input.eventKey);
      if (accepted) committed.set(input.eventKey, { ...input, sessionId });
      return { accepted, sessionId, conversationId: "conversation", eventId: `event:${input.eventKey}` };
    },
    async dispatchTurn(input) {
      dispatches.push(input);
      const result = await controls.dispatch(input);
      return { sessionId: input.sessionId, runId: `run-${dispatches.length}`, runner: "fixture", model: "fixture", durationMs: 0, text: "", ...result };
    },
    isSessionRunning: () => false, steerSession: missing, abortSession: missing, executeTool: missing, listTools: missing,
    recordOutboundIntent: (intent) => {
      const prior = intents.findLast(({ operationId }) => operationId === intent.operationId);
      if (prior && (prior.sessionId !== intent.sessionId || (prior.runId && intent.runId && prior.runId !== intent.runId))) {
        throw new Error(`conflicting session or run: ${intent.operationId}`); // As ooda-core does.
      }
      intents.push(intent);
    },
    listPendingIngress: (medium, opts) => pendingIngress.filter((item) => medium === "imessage" && item.principal.accountId === opts?.accountId),
    get signals() {
      return controls.signals ? {
        emit: async (input: SignalInput) => { signals.push(input); return { record: {} as never, deduplicated: false }; },
        since: missing, ack: missing, onCommitted: () => noop, state: missing, listState: missing,
      } : undefined;
    },
  };
  return { host, committed, dispatches, intents, signals, warnings, pendingIngress, capabilities, controls };
}

export const BASE_CONFIG = {
  cliPath: FAKE_IMSG, dmPolicy: "open", groupPolicy: "open", requireMention: false, allowSilentReply: false,
  typingRefreshMs: 0, reconnectMinMs: 10, reconnectMaxMs: 50, shutdownTimeoutMs: 1_000,
};

export async function adapterFixture(t: TestContext, settings: Record<string, unknown> = {}, scenario: Record<string, unknown> = {},
  setup?: (fixture: ReturnType<typeof hostFixture>) => void) {
  const fake = fakeImsg(t, scenario);
  const fixture = hostFixture({ ...BASE_CONFIG, ...settings }, fake.dir); // Watch cursors persist per test.
  setup?.(fixture);
  const adapter = new IMessageAdapter(fixture.host);
  own(() => adapter.stop());
  await adapter.start();
  const notify = (message: IMsgMessage, type?: string) =>
    adapter.rpc.request("fake.notify", { method: "message", params: { message, ...(type && { type }) } });
  return { ...fixture, fake, adapter, notify };
}

export function toolContext(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    agentId: "agent", sessionId: `session:imessage:dm:${DM_CHANNEL}`, sessionKey: `imessage:dm:${DM_CHANNEL}`,
    conversationId: "conversation", runId: "run-tool", lane: "user", workspace: tmpdir(),
    principal: { medium: "imessage", accountId: "default", channelId: DM_CHANNEL, messageId: "msg-inbound", chatType: "direct" },
    ...overrides,
  };
}

/** Sends/mutations seen by the fake, excluding handshake, watch, typing and control traffic. */
export function writes(fake: FakeImsg): Call[] {
  return fake.calls().filter((call) => /^(send|send\.rich|send\.attachment)$/.test(call.method));
}
