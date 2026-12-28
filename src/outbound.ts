import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { errorMessage, raceAbort, type MediumDeliveryTarget, type OodaHostContext, type OutboundIntentRecord } from "@unblocklabs/ooda-sdk";
import { expandHome, type IMessageConfig } from "./config.js";
import { IMsgRpcError, type IMsgRpcClient } from "./rpc.js";
import { buildChatSelectorParams, type IMessageService, type IMessageTarget } from "./targets.js";
import type { IMsgSendResult } from "./types.js";

/** Splits at a newline, then a sentence end, then a space, then a hard boundary; never inside a surrogate pair. */
export function splitMessageText(text: string, maxChars: number): string[] {
  if (!text.trim()) return [];
  if (!maxChars || text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const floor = Math.floor(maxChars / 2);
    const newline = window.lastIndexOf("\n") + 1;
    const sentence = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? ")) + 2;
    const space = window.lastIndexOf(" ") + 1;
    let end = [newline, sentence, space].find((index) => index >= floor && index > 1) ?? maxChars;
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end = end > 1 ? end - 1 : end + 1;
    const chunk = rest.slice(0, end).trimEnd();
    if (chunk) chunks.push(chunk);
    rest = rest.slice(end).replace(/^\s+/, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export class IMessagePostUncertainError extends Error {
  /** Tells the host's outbox to settle the delivery as unknown instead of retrying it. */
  readonly outcomeUnknown = true;

  constructor(cause: unknown) {
    super(`iMessage may already have been sent; do not resend (${errorMessage(cause)})`, { cause });
    this.name = "IMessagePostUncertainError";
  }
}

/** Only a proven pre-dispatch rejection is safe to retry or reroute. */
export function isNotStarted(error: unknown): error is IMsgRpcError {
  return error instanceof IMsgRpcError && error.disposition === "not_started" && error.retrySafe;
}

export type IMessageOutboundIntent = Parameters<OodaHostContext["recordOutboundIntent"]>[0];

/** Looks up persisted intents by operation ID. Hosts that ignore the filter return every intent, so those are read only once. */
function intentReader(host: OodaHostContext, operationId: string): (id: string) => OutboundIntentRecord | undefined {
  const read = (id: string) => host.transcripts.listOutboundIntents({ operationId: id, limit: 0 });
  const first = read(operationId);
  const complete = first.some(({ intentId }) => intentId !== operationId);
  return (id) => (complete || id === operationId ? first : read(id)).find(({ intentId }) => intentId === id);
}

export interface DeliverySource {
  /** Intents are recorded only when a session is known. */
  sessionId?: string;
  runId?: string;
  /** Stable logical delivery ID: chunks committed under it are never posted twice. */
  operationId?: string;
}

export interface OutboundMessage {
  text?: string;
  file?: string;
  replyTo?: string;
  /** Thread every chunk (`replyToMode: "all"`) instead of only the first write. */
  replyToEveryChunk?: boolean;
  effect?: string;
  subject?: string;
  service?: IMessageService;
  audio?: boolean;
}

/** Echo bookkeeping for one write: `sent` once it went out, `rejected` when it provably never started. */
export interface EchoExpectation {
  sent(guid?: string): void;
  rejected(): void;
}

type Client = Pick<IMsgRpcClient, "request" | "supports">;

export interface OutboundDeps {
  host: OodaHostContext;
  cfg: IMessageConfig;
  /** The live client, after waiting through a brief reconnect. */
  client(): Promise<Client>;
  signal?: AbortSignal;
  echo?(content: { text?: string; file?: string }): EchoExpectation;
  /** What this process did with each chunk (`<operationId>:<index>`), so a repeated delivery never reposts. */
  posted: Pick<Map<string, PostedChunk>, "get" | "set">;
  /** Settles when the running delivery of an operation does, so overlapping calls take turns. */
  active: Map<string, Promise<void>>;
}

/** `plan` identifies the delivery's chunks; no `result` means the outcome is unknown. */
export type PostedChunk = { plan: string; result?: IMsgSendResult };
/** One chunk of an operation: already `done`, or to be sent under `operationId`. */
type Slot = { operationId: string; source: DeliverySource; done?: IMsgSendResult };
type Call = { method: string; params: Record<string, unknown> };
type Content = { text?: string; file?: string };

function recordReceipt(host: OodaHostContext, intent: IMessageOutboundIntent): void {
  try {
    host.recordOutboundIntent(intent);
  } catch {
    // Never resend a possibly delivered message because its receipt failed to record.
    host.logger.warn("iMessage outbound receipt could not be recorded", { operationId: intent.operationId, status: intent.status });
  }
}

async function write(deps: OutboundDeps, client: Client, source: DeliverySource | undefined, address: MediumDeliveryTarget,
  operationId: string, call: Call, content: Content): Promise<IMsgSendResult> {
  const intent = source?.sessionId ? { sessionId: source.sessionId, runId: source.runId, operationId, medium: "imessage", target: address } : undefined;
  if (intent) deps.host.recordOutboundIntent({ ...intent, status: "in_flight", platformReceipt: { action: call.method } });
  // Armed before dispatch: the watch can report the echo before imsg answers.
  const echo = deps.echo?.(content);
  let result: IMsgSendResult;
  try {
    result = await client.request<IMsgSendResult>(call.method, call.params, { timeoutMs: deps.cfg.sendTimeoutMs, signal: deps.signal }) ?? {};
  } catch (error) {
    const rejected = isNotStarted(error);
    if (rejected) echo?.rejected();
    if (intent) recordReceipt(deps.host, { ...intent, status: rejected ? "failed" : "unknown", platformReceipt: { action: call.method, error: errorMessage(error) } });
    throw rejected ? error : new IMessagePostUncertainError(error);
  }
  if (intent) recordReceipt(deps.host, { ...intent, status: "committed", platformReceipt: { action: call.method, messageId: result.guid } });
  echo?.sent(result.guid);
  return result;
}

/** Bridge first; plain `send` only when the bridge is absent or proved it never started. */
async function bridgeFirst(deps: OutboundDeps, source: DeliverySource | undefined, address: MediumDeliveryTarget,
  operationId: string, rich: Call | undefined, plain: Call, content: Content): Promise<IMsgSendResult> {
  const client = await deps.client();
  if (rich && client.supports(rich.method)) {
    try {
      return await write(deps, client, source, address, operationId, rich, content);
    } catch (error) {
      if (!isNotStarted(error)) throw error;
      deps.host.logger.warn(`iMessage ${rich.method} was not started; falling back to plain send`, { error: error.message });
    }
  } else if (rich) {
    deps.host.logger.debug(`iMessage ${rich.method} unavailable (IMCore bridge off); sending without reply/effect`);
  }
  return write(deps, client, source, address, operationId, plain, content);
}

export function effectiveService(cfg: IMessageConfig, requested?: IMessageService): IMessageService {
  const service = requested ?? cfg.service;
  return service === "auto" && !cfg.allowSmsFallback ? "imessage" : service;
}

/**
 * Decides what is left to send of an operation from this process's and the host's records of earlier attempts.
 * Throws before anything is sent if a chunk's outcome is unknown or it was cut from a different split of the text.
 */
function resolveSlots(deps: OutboundDeps, address: MediumDeliveryTarget, plan: string, count: number,
  source: DeliverySource & { operationId: string }): Slot[] {
  const find = intentReader(deps.host, source.operationId);
  const planId = `${source.operationId}:imessage-plan`;
  const marker = find(planId);
  // The host's envelope intent names the owning session even when this chat has none of its own.
  const sessionId = find(source.operationId)?.sessionId ?? marker?.sessionId ?? source.sessionId;
  const uncertain = (id: string, reason: string) => new IMessagePostUncertainError(new Error(`${id} ${reason}`));
  const changed = "was posted from a different or unrecorded chunk plan";
  const slots = Array.from({ length: count }, (_, index): Slot => {
    let operationId = `${source.operationId}:${index}`;
    const known = deps.posted.get(operationId);
    if (known) {
      if (known.plan !== plan) throw uncertain(operationId, changed);
      if (!known.result) throw uncertain(operationId, "has an unknown outcome");
      return { operationId, source, done: known.result };
    }
    let prior = find(operationId);
    // Someone else's operation can be named like our chunk. A matching plan covers the chat, so ours never differs on it;
    // under a changed plan a different chat proves nothing.
    const otherChat = prior?.target !== address.channelId && (!marker || marker.externalId === plan);
    if (prior && (prior.medium !== "imessage" || otherChat)) {
      operationId += ":imessage";
      prior = find(operationId);
    }
    if (prior && prior.status !== "failed") {
      if (marker?.externalId !== plan) throw uncertain(operationId, changed);
      if (prior.status !== "committed") throw uncertain(operationId, `is already ${prior.status}`);
      return { operationId, source, done: { guid: prior.externalId } };
    }
    // The host rejects an intent re-recorded under another session or run, so a retry keeps the first attempt's.
    return { operationId, source: { ...source, sessionId: prior?.sessionId ?? sessionId, runId: prior?.runId || source.runId } };
  });
  // Intent readers don't expose chunk receipts, so the plan gets its own intent: `failed`, because it posts nothing.
  if (sessionId && marker?.externalId !== plan) {
    deps.host.recordOutboundIntent({
      operationId: planId, sessionId: marker?.sessionId ?? sessionId, medium: "imessage", target: address, status: "failed", platformReceipt: { action: "plan", externalId: plan },
    });
  }
  return slots;
}

/** Sends every chunk not already sent under `source.operationId`. Calls for the same operation run one at a time. */
export async function sendIMessage(deps: OutboundDeps, target: IMessageTarget, address: MediumDeliveryTarget,
  message: OutboundMessage, source?: DeliverySource): Promise<IMsgSendResult[]> {
  const operationId = source?.operationId;
  if (!operationId) return sendChunks(deps, target, address, message, source);
  for (let running; (running = deps.active.get(operationId));) await raceAbort(running, deps.signal);
  const sending = sendChunks(deps, target, address, message, source);
  const release = () => { deps.active.delete(operationId); };
  deps.active.set(operationId, sending.then(release, release));
  return sending;
}

async function sendChunks(deps: OutboundDeps, target: IMessageTarget, address: MediumDeliveryTarget,
  message: OutboundMessage, source?: DeliverySource): Promise<IMsgSendResult[]> {
  const chunks = splitMessageText(message.text ?? "", deps.cfg.maxMessageChars);
  if (!chunks.length && !message.file) throw new Error("iMessage text or file is required");
  const selector = buildChatSelectorParams(target);
  const plain = target.kind === "handle"
    ? { ...buildChatSelectorParams(target, effectiveService(deps.cfg, message.service)), region: deps.cfg.region }
    : selector;
  // SMS/RCS have no threads, effects or subjects: never route them through the iMessage bridge.
  const richCapable = plain.service !== "sms" && !(target.kind === "chat_guid" && /^(sms|rcs);/i.test(target.chatGuid));
  const file = message.file && resolve(expandHome(message.file));
  const plan = createHash("sha256").update(JSON.stringify([address.channelId, address.accountId, chunks, file])).digest("hex").slice(0, 16);
  const slots = source?.operationId
    ? resolveSlots(deps, address, plan, chunks.length + (file ? 1 : 0), { ...source, operationId: source.operationId })
    : undefined;
  const step = async (index: number, rich: Call | undefined, plainCall: Call, content: Content) => {
    const slot = slots?.[index];
    if (slot?.done) return slot.done;
    const key = `${source?.operationId}:${index}`;
    try {
      const result = await bridgeFirst(deps, slot?.source ?? source, address, slot?.operationId ?? randomUUID(), rich, plainCall, content);
      if (slot) deps.posted.set(key, { plan, result });
      return result;
    } catch (error) {
      if (slot && error instanceof IMessagePostUncertainError) deps.posted.set(key, { plan });
      // The SDK reserves this flag for deliveries that posted nothing, so a later chunk's rejection never carries it.
      if (index === 0 && isNotStarted(error)) Object.assign(error, { definiteNotDelivered: true });
      throw error;
    }
  };
  const results: IMsgSendResult[] = [];
  let replyTo = message.replyTo;
  for (const [index, text] of chunks.entries()) {
    const first = index === 0;
    const extras = {
      ...(replyTo && { reply_to: replyTo }),
      ...(first && message.effect && { effect: message.effect }),
      ...(first && message.subject && { subject: message.subject }),
    };
    const rich = richCapable && Object.keys(extras).length ? { method: "send.rich", params: { ...selector, text, ...extras } } : undefined;
    results.push(await step(index, rich, { method: "send", params: { ...plain, text } }, { text }));
    if (!message.replyToEveryChunk) replyTo = undefined;
  }
  if (file) {
    const rich = richCapable && (replyTo || message.audio)
      ? { method: "send.attachment", params: { ...selector, file, ...(replyTo && { reply_to: replyTo }), ...(message.audio && { audio: true }) } }
      : undefined;
    results.push(await step(chunks.length, rich, { method: "send", params: { ...plain, file } }, { file }));
  }
  return results;
}
