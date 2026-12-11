import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { errorMessage, type MediumDeliveryTarget, type OodaHostContext } from "@unblocklabs/ooda-sdk";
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
  /** Results of committed sub-operations (`<operationId>:<index>`), so a repeated delivery never reposts. */
  committed?: Pick<Map<string, IMsgSendResult>, "get" | "set">;
}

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

export async function sendIMessage(deps: OutboundDeps, target: IMessageTarget, address: MediumDeliveryTarget,
  message: OutboundMessage, source?: DeliverySource): Promise<IMsgSendResult[]> {
  const chunks = splitMessageText(message.text ?? "", deps.cfg.maxMessageChars);
  if (!chunks.length && !message.file) throw new Error("iMessage text or file is required");
  const selector = buildChatSelectorParams(target);
  const plain = target.kind === "handle"
    ? { ...buildChatSelectorParams(target, effectiveService(deps.cfg, message.service)), region: deps.cfg.region }
    : selector;
  // SMS/RCS have no threads, effects or subjects: never route them through the iMessage bridge.
  const richCapable = plain.service !== "sms" && !(target.kind === "chat_guid" && /^(sms|rcs);/i.test(target.chatGuid));
  const step = async (index: number, rich: Call | undefined, plainCall: Call, content: Content) => {
    const operationId = source?.operationId ? `${source.operationId}:${index}` : randomUUID();
    const done = source?.operationId ? deps.committed?.get(operationId) : undefined;
    if (done) return done;
    const result = await bridgeFirst(deps, source, address, operationId, rich, plainCall, content);
    if (source?.operationId) deps.committed?.set(operationId, result);
    return result;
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
  if (message.file) {
    const file = resolve(expandHome(message.file));
    const rich = richCapable && (replyTo || message.audio)
      ? { method: "send.attachment", params: { ...selector, file, ...(replyTo && { reply_to: replyTo }), ...(message.audio && { audio: true }) } }
      : undefined;
    results.push(await step(chunks.length, rich, { method: "send", params: { ...plain, file } }, { file }));
  }
  return results;
}
