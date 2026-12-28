import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, isIngressDeniedError, isRecord, isSilentReply, KeyedQueue, raceAbort, startTimer } from "@unblocklabs/ooda-sdk";
import type {
  DispatchAcceptedTurnInput, InboundAttachment, InboundImage, MediumDeliveryOptions, MediumDeliveryTarget,
  OodaHostContext, OodaMedium, SignalInput,
} from "@unblocklabs/ooda-sdk";
import {
  classifyIMessageEvent, imessageChannelId, imessageEventKind, imessageSessionKey,
  type IMessageOrigin, type IMessageRoute,
} from "./classify.js";
import { expandHome, needsReconnect, normalizeIMessageConfig, type IMessageConfig, type ReplyToMode } from "./config.js";
import { sendIMessage, type DeliverySource, type EchoExpectation, type OutboundMessage, type PostedChunk } from "./outbound.js";
import { runIMessagePreflight, type IMessagePreflightReport } from "./preflight.js";
import { IMsgRpcClient, resolveImsgBinary, type IMsgLifecycle, type SpawnImpl } from "./rpc.js";
import { buildChatSelectorParams, parseIMessageTarget, targetChannelId, type IMessageService, type IMessageTarget } from "./targets.js";
import type { IMsgMessage, IMsgSendResult } from "./types.js";

const SOURCE = "ooda-imsg";
const LEGACY_SILENT_REPLY_HINT = "[iMessage: You were not mentioned directly. Reply NO_REPLY unless you have something genuinely useful to add.]";
type Addressing = { mentioned: boolean; selfMention?: string; allowSilentReply: boolean };
const REPLY_MODES: readonly ReplyToMode[] = ["all", "first", "off"];
const SERVICES: readonly IMessageService[] = ["auto", "imessage", "sms"];

/** Insertion-ordered map that evicts its oldest entries beyond `max` (0 = unbounded). */
class Recent<V> extends Map<string, V> {
  max = 0;

  override set(key: string, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (!this.max) return this;
    for (const old of this.keys()) {
      if (this.size <= this.max) break;
      this.delete(old);
    }
    return this;
  }
}

const normalizeText = (text: string) => text.replace(/\uFFFC/g, "").replace(/\s+/g, " ").trim();

/** Fingerprints an inbound row could match: edit target, tapback target, text, attachment names. */
function echoFingerprints(msg: IMsgMessage): string[] {
  const text = normalizeText(msg.text ?? "");
  return [
    msg.edited_at && msg.guid && `edit:${msg.guid}`,
    msg.reacted_to_guid && `react:${msg.reacted_to_guid}`,
    text && `text:${text}`,
    ...(msg.attachments ?? []).map((attachment) => {
      const name = attachment.transfer_name || (attachment.filename && basename(attachment.filename));
      return name && `file:${name}`;
    }),
  ].filter((key): key is string => Boolean(key));
}

/**
 * Our own sends, so they never start a turn: returned GUIDs, plus one-shot fingerprints armed before dispatch
 * (target-independent) for echoes that arrive before imsg answers or when it returns no GUID.
 */
class SentEchoes {
  readonly guids = new Recent<true>();
  private readonly expected = new Map<string, Set<{ expires: number }>>();
  ttlMs = 0;

  expect(key: string): EchoExpectation {
    const now = Date.now();
    for (const [other, entries] of this.expected) {
      for (const entry of entries) if (entry.expires && entry.expires <= now) entries.delete(entry);
      if (!entries.size) this.expected.delete(other);
    }
    const entry = { expires: this.ttlMs ? now + this.ttlMs : 0 };
    this.expected.set(key, (this.expected.get(key) ?? new Set()).add(entry));
    const drop = () => this.expected.get(key)?.delete(entry);
    return {
      sent: (guid) => {
        if (!guid) return; // Keep the fingerprint: it is the only way to recognize this echo.
        this.guids.set(guid, true);
        drop();
      },
      rejected: drop,
    };
  }

  private take(key: string): boolean {
    const entries = this.expected.get(key);
    const now = Date.now();
    for (const entry of entries ?? []) {
      entries!.delete(entry);
      if (!entry.expires || entry.expires > now) return true;
    }
    return false;
  }

  readonly isEcho = (msg: IMsgMessage): boolean => {
    if (msg.guid && this.guids.has(msg.guid)) return true;
    return msg.is_from_me === true && echoFingerprints(msg).some((key) => this.take(key));
  };
}

type Dispatch = DispatchAcceptedTurnInput & { cleanUserText: string };

function connectionScope(cfg: IMessageConfig): string {
  return `${cfg.accountId}\0${resolve(cfg.dbPath ?? join(homedir(), "Library/Messages/chat.db"))}`;
}

/** Short stable ID of a connection scope, safe to persist. */
function scopeHash(scope: string): string {
  return createHash("sha256").update(scope).digest("hex").slice(0, 16);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function parseService(value: unknown): IMessageService | undefined {
  if (value === undefined) return undefined;
  const service = SERVICES.find((candidate) => candidate === value);
  if (!service) throw new Error(`service must be one of ${SERVICES.join(", ")}`);
  return service;
}

export class IMessageAdapter implements OodaMedium {
  readonly id = "imessage";
  /** Chunks are deduped against the host's persisted intents, so a repeated operation never posts twice. */
  readonly supportsIdempotentDelivery = true;
  readonly host: OodaHostContext;
  private cfg: IMessageConfig;
  private client?: IMsgRpcClient;
  private running = false;
  /** The latest start failed; cleared when another begins. */
  private startFailed = false;
  /** Durable watch cursor: never past an in-flight or failed ingress. */
  private cursor?: number;
  private cursorPath?: string;
  private cursorEpoch = 0;
  private seenRow?: number;
  private readonly rows = new Set<number>();
  private saving = Promise.resolve();
  private readonly spawnImpl?: SpawnImpl;
  private readonly lifecycle = new KeyedQueue();
  /** Starts queued or connecting, so `stop()` can cancel them instead of waiting behind them. */
  private readonly starting = new Set<AbortController>();
  private readonly ingress = new KeyedQueue();
  private readonly turns = new KeyedQueue();
  /** Ingress events queued or running in `turns`, so recovery never runs one twice. */
  private readonly queuedTurns = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  private readonly echoes = new SentEchoes();
  private readonly posted = new Recent<PostedChunk>();
  private readonly activeDeliveries = new Map<string, Promise<void>>();
  /** Set while a reconnecting reload may still roll `cfg` back; scope checks wait it out. */
  private reloading: Promise<void> | null = null;
  /** Connection scope each in-flight turn was accepted on, so its tool calls never cross accounts. */
  private readonly activeTurnScopes = new Map<string, string>();

  constructor(host: OodaHostContext, deps: { spawnImpl?: SpawnImpl } = {}) {
    this.host = host;
    this.cfg = normalizeIMessageConfig(host.pluginConfig);
    this.spawnImpl = deps.spawnImpl;
  }

  get config(): IMessageConfig { return this.cfg; }

  /** The live RPC client. */
  get rpc(): IMsgRpcClient {
    if (!this.client) throw new Error(this.running ? "iMessage RPC client unavailable" : "iMessage adapter is not started");
    return this.client;
  }

  /** SDK 1.15: the host's durable outbox can own turn replies. */
  private get hostOwnsReplies(): boolean { return (this.host.sdkMinorVersion ?? 0) >= 15; }

  readiness(): "ready" | "connecting" | "degraded" {
    if (this.client?.connected) return "ready";
    return this.running || this.startFailed ? "degraded" : "connecting";
  }

  /** Accepted turns, queued or running, whose reply has not settled. */
  pendingReplies(): number { return this.queuedTurns.size; }

  /** Rejects if `stop()` is called before imsg is connected. */
  start(): Promise<void> {
    const controller = new AbortController();
    this.starting.add(controller);
    return this.lifecycle.enqueue(this.id, async () => {
      controller.signal.throwIfAborted();
      if (this.client) return;
      this.startFailed = false;
      try {
        await this.connect(this.cfg, controller.signal);
      } catch (error) {
        this.startFailed = !controller.signal.aborted;
        throw error;
      }
      this.running = true;
      this.recoverIngress(this.cfg);
    }).finally(() => this.starting.delete(controller));
  }

  /** Cancels a pending start; otherwise unsubscribes first so no new turns enter, lets in-flight turns reply, then closes imsg. */
  stop(): Promise<void> {
    for (const controller of this.starting) controller.abort(new Error("iMessage start was cancelled by stop"));
    return this.lifecycle.enqueue(this.id, async () => {
      await this.client?.unwatch();
      await this.drain(this.cfg.stopDrainTimeoutMs);
      this.running = false;
      this.startFailed = false;
      await this.disconnect();
      await this.saving;
    });
  }

  onConfigReload(raw: Record<string, unknown>): Promise<void> {
    return this.lifecycle.enqueue(this.id, async () => {
      const next = normalizeIMessageConfig(raw);
      const previous = this.cfg;
      this.cfg = next;
      const client = this.client;
      if (!this.running) return;
      const reconnectRequired = needsReconnect(previous, next);
      if (client && !reconnectRequired) {
        client.configure({
          timeoutMs: next.rpcTimeoutMs, shutdownTimeoutMs: next.shutdownTimeoutMs,
          reconnect: { minMs: next.reconnectMinMs, maxMs: next.reconnectMaxMs },
        });
        return;
      }
      // In-flight turns keep running; their sends wait for the reload, then up to reconnectWaitMs for the new client.
      const switching = (async () => {
        await this.disconnect();
        try {
          await this.connect(next);
        } catch (error) {
          if (!client && !reconnectRequired) throw error;
          this.cfg = previous;
          await this.connect(previous).catch((restoreError: unknown) =>
            this.host.logger.error("iMessage connection could not be restored after config reload", { error: errorMessage(restoreError) }));
          throw error;
        }
      })();
      this.reloading = switching.catch(() => {});
      try {
        await switching;
      } finally {
        this.reloading = null;
      }
      // Turns skipped while another scope was live or while disconnected stay pending; replay them now.
      if (!client || connectionScope(previous) !== connectionScope(next)) this.recoverIngress(next);
    });
  }

  private async connect(cfg: IMessageConfig, signal?: AbortSignal): Promise<void> {
    await this.useCursorFor(cfg);
    const scope = connectionScope(cfg);
    const client = new IMsgRpcClient({
      cliPath: resolveImsgBinary(cfg.cliPath) ?? cfg.cliPath,
      dbPath: cfg.dbPath,
      timeoutMs: cfg.rpcTimeoutMs,
      reconnect: { minMs: cfg.reconnectMinMs, maxMs: cfg.reconnectMaxMs },
      shutdownTimeoutMs: cfg.shutdownTimeoutMs,
      watch: {
        attachments: cfg.includeAttachments, include_reactions: cfg.includeReactions,
        debounce_ms: cfg.debounceMs, buffer_limit: cfg.watchBufferLimit,
        ...(cfg.convertAttachments && { convert_attachments: true }),
      },
      sinceRowid: this.cursor,
      resumeLimit: () => this.pendingLimit(),
      seedCursorFromTail: this.cursor === undefined,
      spawnImpl: this.spawnImpl,
      logger: this.host.logger,
      onMessage: (message, notification) => {
        // Read the config at arrival so a reload applies to the next message, but rows draining from a child whose
        // account or database was swapped out keep that connection's identity.
        const live = this.cfg;
        void this.track(this.ingest(connectionScope(live) === scope ? live : cfg, message, notification.type), "iMessage ingress handling failed");
      },
      onLifecycle: (event, detail) => {
        this.lifecycleSignal(event, detail);
        if (event === "disconnected" || !this.hostOwnsReplies) return;
        try {
          this.host.notifyMediumReady?.(this.id);
        } catch (error) {
          this.host.logger.warn("iMessage readiness notification failed", { error: errorMessage(error) });
        }
      },
    });
    this.client = client;
    try {
      await client.start(signal);
    } catch (error) {
      this.client = undefined;
      await client.stop().catch(() => {});
      throw error;
    }
    this.seenRow ??= client.sinceRowid; // Persist a seeded tail so a crash before the first message still resumes.
    this.advanceCursor();
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.stop();
  }

  /** Waits for in-flight ingress and turns; `timeoutMs` 0 = indefinitely. */
  private async drain(timeoutMs: number): Promise<void> {
    const settled = (async () => { while (this.pending.size) await Promise.all(this.pending); })();
    if (!timeoutMs) return settled;
    let cancel: (() => void) | undefined;
    const drained = await Promise.race([
      settled.then(() => true),
      new Promise<boolean>((resolve) => { cancel = startTimer(timeoutMs, () => resolve(false)); }),
    ]).finally(() => cancel?.());
    if (!drained) this.host.logger.warn("iMessage stop stopped waiting for in-flight turns", { pending: this.pending.size, stopDrainTimeoutMs: timeoutMs });
  }

  private currentScope(): string {
    return connectionScope(this.cfg);
  }

  /** The scope once any in-flight reload has switched or rolled back, never a provisional one. */
  private async settledScope(signal?: AbortSignal): Promise<string> {
    while (this.reloading) await raceAbort(this.reloading, signal);
    return this.currentScope();
  }

  /** The live client for `expectedScope`, after any reload settles and up to `reconnectWaitMs` (0 = not at all) of reconnect. */
  private async liveClient(expectedScope: string, signal?: AbortSignal): Promise<IMsgRpcClient> {
    if (await this.settledScope(signal) !== expectedScope) throw new Error("iMessage account or database changed");
    const deadline = Date.now() + this.cfg.reconnectWaitMs;
    while (this.running && this.client && !this.client.connected && Date.now() < deadline && !signal?.aborted) await delay(25);
    if (await this.settledScope(signal) !== expectedScope) throw new Error("iMessage account or database changed");
    return this.rpc;
  }

  /** The client for a tool call: bound to the scope of the session's in-flight turn when there is one. */
  async clientFor(sessionId?: string, signal?: AbortSignal): Promise<IMsgRpcClient> {
    const scope = sessionId === undefined ? undefined : this.activeTurnScopes.get(sessionId);
    return scope === undefined ? this.rpc : this.liveClient(scope, signal);
  }

  /** One cursor file per account and database, under the host state dir. */
  private async useCursorFor(cfg: IMessageConfig): Promise<void> {
    const path = join(this.host.stateDir, `imessage-cursor-${scopeHash(connectionScope(cfg))}.json`);
    if (path === this.cursorPath) return;
    await this.saving;
    this.cursorPath = path;
    this.cursorEpoch++;
    this.rows.clear();
    this.seenRow = undefined;
    this.cursor = undefined;
    try {
      const { sinceRowid } = JSON.parse(await readFile(path, "utf8")) as { sinceRowid?: unknown };
      if (typeof sinceRowid === "number" && Number.isSafeInteger(sinceRowid)) this.cursor = sinceRowid;
    } catch {
      // No cursor yet: the client seeds one from the newest stored message.
    }
  }

  /** Edits and unsends never move the cursor; a new row moves it only once handled (committed or dropped). */
  private async ingest(cfg: IMessageConfig, msg: IMsgMessage, type?: string): Promise<void> {
    const kind = type ?? msg.type;
    if (kind === "edited" || kind === "unsent" || typeof msg.id !== "number") return this.receive(cfg, msg, type);
    const row = msg.id;
    const epoch = this.cursorEpoch;
    this.rows.add(row);
    this.seenRow = Math.max(this.seenRow ?? row, row);
    try {
      await this.receive(cfg, msg, type);
    } catch (error) {
      // The host rejects denied principals before writing a receipt. That is a terminal policy drop.
      if (!isIngressDeniedError(error)) {
        // Keep this row pending until replay succeeds, even when the initial tail couldn't be seeded.
        if (epoch === this.cursorEpoch) this.advanceCursor();
        throw error;
      }
    }
    if (epoch !== this.cursorEpoch) return;
    this.rows.delete(row);
    this.advanceCursor();
  }

  private pendingLimit(): number | undefined {
    return this.rows.size ? Math.min(...this.rows) - 1 : undefined;
  }

  private advanceCursor(): void {
    const safe = this.pendingLimit() ?? this.seenRow;
    const path = this.cursorPath;
    if (safe === undefined || !path || (this.cursor !== undefined && safe <= this.cursor)) return;
    this.cursor = safe;
    const accountId = this.cfg.accountId;
    this.saving = this.saving.then(async () => {
      const tmp = `${path}.${process.pid}.tmp`;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(tmp, JSON.stringify({ accountId, sinceRowid: safe }));
      await rename(tmp, path);
    }).catch((error: unknown) => this.host.logger.warn("iMessage watch cursor could not be saved", { error: errorMessage(error) }));
  }

  private recoverIngress(cfg: IMessageConfig): void {
    const scope = connectionScope(cfg);
    const pending = this.host.listPendingIngress?.(this.id, { accountId: cfg.accountId }) ?? [];
    for (const item of pending.toSorted((a, b) => a.seq - b.seq)) {
      const meta = item.recoveryMeta ?? {};
      const replyToMode = REPLY_MODES.find((mode) => mode === meta.replyToMode) ?? "off";
      this.queueTurn({
        sessionId: item.sessionId, ingressEventId: item.eventId, sessionKey: item.sessionKey, prompt: item.prompt,
        principal: item.principal, cleanUserText: typeof meta.cleanUserText === "string" ? meta.cleanUserText : item.prompt,
      }, replyToMode, scope, "iMessage pending ingress recovery failed");
    }
  }

  private queueTurn(request: Dispatch, replyToMode: ReplyToMode, scope: string, description: string): void {
    const key = request.ingressEventId;
    if (key !== undefined) {
      if (this.queuedTurns.has(key)) return;
      this.queuedTurns.add(key);
    }
    const run = this.turns.enqueue(request.sessionId, () => this.runReply(request, replyToMode, scope));
    void this.track(run.finally(() => key !== undefined && this.queuedTurns.delete(key)), description);
  }

  private track(task: Promise<void>, description: string): Promise<void> {
    const handled = task.catch((error: unknown) => this.host.logger.warn(description, { error: errorMessage(error) }));
    this.pending.add(handled);
    void handled.then(() => this.pending.delete(handled));
    return handled;
  }

  private async receive(cfg: IMessageConfig, msg: IMsgMessage, type?: string): Promise<void> {
    const classified = classifyIMessageEvent(msg, cfg, { type, isEcho: this.echoes.isEcho });
    if (!classified) return;
    const route = classified.kind === "turn" || classified.kind === "reaction" ? classified.route : undefined;
    // Turn routes enqueue synchronously so commits keep arrival order per session.
    const committed = route && this.ingress.enqueue(route.sessionKey, () => this.commit(cfg, msg, route));
    const signal = classified.kind === "turn" ? undefined : this.messageSignal(cfg, classified.kind, classified.origin, msg);
    await Promise.all([committed, signal]); // Await together so a failed commit is never an unhandled rejection.
  }

  private async commit(cfg: IMessageConfig, msg: IMsgMessage, route: IMessageRoute): Promise<void> {
    const fresh = route.initialHistoryLimit > 0 && !this.host.transcripts.getSessionByKey(route.sessionKey);
    const [{ images, attachments, notes }, history] = await Promise.all([
      this.enrich(cfg, msg),
      fresh ? this.history(cfg, msg, route.initialHistoryLimit) : undefined,
    ]);
    const cleanUserText = [route.prompt, ...notes].filter(Boolean).join("\n");
    const name = route.principal.userName;
    const labeled = cfg.labelSenders && route.chatType === "group"
      ? `From: ${name ? `${name} (${route.senderId})` : route.senderId}\n${cleanUserText}`
      : cleanUserText;
    const hostHandlesAddressing = (this.host.sdkMinorVersion ?? 0) >= 13;
    const prompt = [history, labeled, !hostHandlesAddressing && route.allowSilentReply ? LEGACY_SILENT_REPLY_HINT : undefined].filter(Boolean).join("\n\n");
    const addressing: Addressing = { mentioned: route.mentioned, allowSilentReply: route.allowSilentReply };
    const occurredAt = Date.parse(msg.created_at ?? "");
    const { principal, sessionKey, channelId, replyToMode } = route;
    const receipt = this.host.commitIngress({
      eventKey: `imessage:${encodeURIComponent(cfg.accountId)}:${msg.guid || `rowid:${msg.id}`}`,
      sessionKey, prompt, displayText: cleanUserText, images, attachments, principal,
      occurredAt: Number.isFinite(occurredAt) ? occurredAt : undefined,
      addressing,
      recoveryMeta: { cleanUserText, replyToMode, accountId: cfg.accountId, channelId, messageId: principal.messageId, chatType: route.chatType },
    } as Parameters<OodaHostContext["commitIngress"]>[0] & { addressing: Addressing });
    if (!receipt.accepted) return;
    const scope = connectionScope(cfg);
    if (cfg.sendReadReceipts) void this.bestEffort("read", channelId, scope);
    const { sessionId, eventId } = receipt;
    this.queueTurn({
      sessionId, ingressEventId: eventId, sessionKey, prompt, cleanUserText, principal, images,
    }, replyToMode, scope, "iMessage turn handling failed");
  }

  private async enrich(cfg: IMessageConfig, msg: IMsgMessage) {
    const images: InboundImage[] = [];
    const attachments: InboundAttachment[] = [];
    const notes: string[] = [];
    for (const attachment of msg.attachments ?? []) {
      const name = attachment.transfer_name || attachment.filename || undefined;
      const raw = attachment.converted_path || attachment.original_path;
      if (attachment.missing || !raw) {
        notes.push(`[iMessage attachment unavailable: ${name ?? "unnamed"}]`);
        continue;
      }
      const localPath = expandHome(raw);
      const mimeType = (attachment.converted_path && attachment.converted_mime_type) || attachment.mime_type || undefined;
      attachments.push({ localPath, name, mimeType });
      const label = [name, mimeType].filter(Boolean).join(", ");
      notes.push(`[Attached file: ${localPath}${label ? ` (${label})` : ""}]`);
      if (!mimeType?.startsWith("image/")) continue;
      const inline = cfg.inlineImageMimeTypes;
      if (!inline.includes("*") && !inline.includes(mimeType.toLowerCase())) continue; // e.g. HEIC, which model APIs reject.
      try {
        const { size } = await stat(localPath);
        if (cfg.maxImageBytes && size > cfg.maxImageBytes) {
          notes.push(`[Image not inlined: ${size} bytes exceeds maxImageBytes ${cfg.maxImageBytes}]`);
        } else {
          images.push({ data: (await readFile(localPath)).toString("base64"), mimeType });
        }
      } catch (error) {
        this.host.logger.debug("iMessage image could not be read", { error: errorMessage(error) });
      }
    }
    return { images: images.length ? images : undefined, attachments: attachments.length ? attachments : undefined, notes };
  }

  private async history(cfg: IMessageConfig, msg: IMsgMessage, limit: number): Promise<string | undefined> {
    const channelId = imessageChannelId(msg);
    if (!this.client || !channelId) return;
    const selector = typeof msg.chat_id === "number" ? { chat_id: msg.chat_id } : buildChatSelectorParams(parseIMessageTarget(channelId, cfg.region));
    try {
      const result = await this.client.request<{ messages?: IMsgMessage[] }>("messages.history", { ...selector, limit: limit + 1 }, { timeoutMs: cfg.rpcTimeoutMs });
      const before = (other: IMsgMessage) => typeof msg.id !== "number" || typeof other.id !== "number" || other.id < msg.id;
      const lines = (result?.messages ?? [])
        .filter((other) => other.guid !== msg.guid && before(other) && other.text?.trim() && imessageEventKind(other) === "message")
        .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
        .slice(-limit)
        .map((other) => {
          const text = other.text!.trim();
          if (!cfg.labelSenders) return text;
          return `${other.is_from_me ? "me" : other.sender_name?.trim() || other.sender || "unknown"}: ${text}`;
        });
      if (!lines.length) return;
      return `<imessage_history>\n${lines.join("\n").replace(/<(\/?imessage_history)>/g, "&lt;$1&gt;")}\n</imessage_history>`;
    } catch (error) {
      this.host.logger.debug("iMessage history hydration failed", { error: errorMessage(error) });
    }
  }

  private async bestEffort(method: "read" | "typing", channelId: string, expectedScope: string, extra: Record<string, unknown> = {}): Promise<void> {
    const client = this.client;
    const cfg = this.cfg;
    if (!client?.supports(method) || connectionScope(cfg) !== expectedScope) return;
    try {
      const selector = buildChatSelectorParams(parseIMessageTarget(channelId, cfg.region));
      await client.request(method, { ...selector, ...extra }, { timeoutMs: cfg.rpcTimeoutMs });
    } catch (error) {
      this.host.logger.debug(`iMessage ${method} failed`, { error: errorMessage(error) });
    }
  }

  /** Best-effort typing bubble for the turn; the returned stop is idempotent and never throws. */
  private startTyping(channelId: string, expectedScope: string): () => void {
    const cfg = this.cfg;
    if (!cfg.typingIndicators || !this.client?.supports("typing")) return () => {};
    let cancel: (() => void) | undefined;
    let stopped = false;
    const refresh = () => {
      void this.bestEffort("typing", channelId, expectedScope, { typing: true });
      if (cfg.typingRefreshMs) cancel = startTimer(cfg.typingRefreshMs, refresh);
    };
    refresh();
    return () => {
      if (stopped) return;
      stopped = true;
      cancel?.();
      void this.track(this.bestEffort("typing", channelId, expectedScope, { typing: false }), "iMessage typing stop failed");
    };
  }

  private async runReply(request: Dispatch, replyToMode: ReplyToMode, expectedScope: string): Promise<void> {
    const { principal, sessionId } = request;
    const channelId = principal.channelId;
    if (!channelId) throw new Error("iMessage turn is missing its chat");
    const reply = { replyTo: replyToMode === "off" ? undefined : principal.messageId, replyToEveryChunk: replyToMode === "all" };
    // A queued turn whose account/database changed or whose connection was lost stays pending for recovery.
    if (await this.settledScope() !== expectedScope || !this.client) {
      this.host.logger.warn("iMessage queued turn skipped: account, database, or connection unavailable; it stays pending for recovery",
        { sessionId, eventId: request.ingressEventId });
      return;
    }
    const stopTyping = this.startTyping(channelId, expectedScope);
    this.activeTurnScopes.set(sessionId, expectedScope);
    try {
      let result;
      try {
        // The scope lets deliver() refuse a queued reply after an account or database switch.
        result = await this.host.dispatchTurn(this.hostOwnsReplies
          ? { ...request, reply: { owner: "host", native: { ...reply, scope: scopeHash(expectedScope) } } }
          : request);
      } catch (error) {
        stopTyping();
        await this.sendScoped(channelId, { ...reply, text: "Could not complete this turn." }, { sessionId }, undefined, expectedScope).catch((sendError: unknown) =>
          this.host.logger.warn("iMessage failure reply could not be delivered", { error: errorMessage(sendError) }));
        throw error;
      } finally {
        this.activeTurnScopes.delete(sessionId);
      }
      stopTyping();
      // Boot recovery owns an interrupted turn, and the host's outbox owns a reply it committed.
      if (result.interrupted || result.delivery) return;
      const text = result.text || (result.aborted ? "Turn cancelled." : "");
      if (result.noReply || isSilentReply(text, request.lane) || !text.trim()) return;
      await this.sendScoped(channelId, { ...reply, text }, { sessionId, runId: result.runId }, undefined, expectedScope);
    } finally {
      stopTyping();
    }
  }

  /** Sends text and/or a file; records intents when `source` names a session. */
  async send(target: string | IMessageTarget, message: OutboundMessage, source?: DeliverySource, signal?: AbortSignal): Promise<IMsgSendResult[]> {
    const bound = source?.sessionId === undefined ? undefined : this.activeTurnScopes.get(source.sessionId);
    return this.sendScoped(target, message, source, signal, bound ?? await this.settledScope(signal));
  }

  private async sendScoped(target: string | IMessageTarget, message: OutboundMessage, source: DeliverySource | undefined,
    signal: AbortSignal | undefined, expectedScope: string): Promise<IMsgSendResult[]> {
    // Don't build delivery intents from a provisional config that may roll back, or for another scope.
    if (await this.settledScope(signal) !== expectedScope) throw new Error("iMessage account or database changed");
    const cfg = this.cfg;
    const parsed = typeof target === "string" ? parseIMessageTarget(target, cfg.region) : target;
    const channelId = targetChannelId(parsed);
    this.posted.max = cfg.sentGuidCacheSize;
    return sendIMessage({
      host: this.host, cfg, signal, posted: this.posted, active: this.activeDeliveries,
      client: () => this.liveClient(expectedScope, signal),
      echo: ({ text, file }) => this.expectEcho(file ? `file:${basename(file)}` : `text:${normalizeText(text ?? "")}`),
    }, parsed, { channelId, accountId: cfg.accountId }, message, source);
  }

  /**
   * Arms a one-shot echo fingerprint (`text:…`, `file:<basename>`, `react:<guid>`, `edit:<guid>`) before a mutation,
   * so its watch echo never starts a turn even with `ignoreFromMe: false`.
   */
  expectEcho(fingerprint: string): EchoExpectation {
    this.echoes.guids.max = this.cfg.sentGuidCacheSize;
    this.echoes.ttlMs = this.cfg.echoTtlMs;
    return this.echoes.expect(fingerprint);
  }

  preflight(): Promise<IMessagePreflightReport> {
    return runIMessagePreflight(this.cfg, { client: this.client, spawnImpl: this.spawnImpl });
  }

  async previewDelivery(target: MediumDeliveryTarget): Promise<MediumDeliveryTarget> {
    const cfg = this.cfg;
    if (target.accountId && target.accountId !== cfg.accountId) throw new Error("iMessage target belongs to a different account");
    return { channelId: targetChannelId(parseIMessageTarget(target.channelId, cfg.region)), accountId: cfg.accountId };
  }

  async deliver(target: MediumDeliveryTarget, text: string, opts: MediumDeliveryOptions = {}): Promise<{ messageId?: string }> {
    if (opts.retract) return {}; // iMessage has no drafts to remove.
    const scope = await this.settledScope(opts.signal);
    const native = isRecord(opts.native) ? opts.native : {};
    if (native.scope !== undefined && native.scope !== scopeHash(scope)) throw new Error("iMessage account or database changed");
    const { channelId } = await this.previewDelivery(target);
    const session = (["direct", "group"] as const)
      .map((chatType) => this.host.transcripts.getSessionByKey(imessageSessionKey(chatType, channelId)))
      .find(Boolean);
    const source = { sessionId: session?.sessionId, runId: opts.runId, operationId: opts.operationId };
    const results = await this.sendScoped(channelId, {
      text, file: optionalString(native.file), replyTo: optionalString(native.replyTo),
      replyToEveryChunk: native.replyToEveryChunk === true,
      effect: optionalString(native.effect), subject: optionalString(native.subject), service: parseService(native.service),
      audio: native.audio === true,
    }, source, opts.signal, scope);
    return { messageId: results.find((result) => result.guid)?.guid };
  }

  private async emit(input: Omit<SignalInput, "source">): Promise<void> {
    const signals = this.host.signals;
    if (!signals) return;
    try {
      await signals.emit({ source: SOURCE, ...input });
    } catch (error) {
      this.host.logger.warn("iMessage signal could not be emitted", { kind: input.kind, error: errorMessage(error) });
    }
  }

  private lifecycleSignal(event: IMsgLifecycle, detail: Record<string, unknown>): void {
    const { accountId } = this.cfg;
    void this.track(this.emit({
      kind: `imessage.${event}`, key: `imessage:${accountId}`, payload: { accountId, ...detail },
      summary: `iMessage ${event}`, gate: "skip", selfCaused: false,
    }), "iMessage lifecycle signal failed");
  }

  private messageSignal(cfg: IMessageConfig, kind: "reaction" | "edited" | "unsent" | "ambient", origin: IMessageOrigin, msg: IMsgMessage) {
    const { channelId, chatType, senderId } = origin;
    const dedupe = kind === "edited" ? `${msg.guid}:${msg.edited_at ?? ""}` : msg.guid || `rowid:${msg.id}`;
    const ts = Date.parse(msg.created_at ?? "");
    return this.emit({
      kind: kind === "ambient" ? "message.ambient" : `message.${kind}`,
      key: `imessage:${channelId}`,
      dedupeKey: `imessage:${encodeURIComponent(cfg.accountId)}:${kind}:${dedupe}`,
      actor: senderId,
      ...(Number.isFinite(ts) && { ts }),
      audience: { scope: "channel", medium: "imessage", accountId: cfg.accountId, channelId },
      pointer: { medium: "imessage", channelId, messageId: (kind === "reaction" ? msg.reacted_to_guid : msg.guid) ?? msg.guid },
      payload: {
        channelId, chatType, sender: senderId, messageGuid: msg.guid,
        ...(kind === "reaction" && {
          reactedToGuid: msg.reacted_to_guid, reactionType: msg.reaction_type, emoji: msg.reaction_emoji,
          added: msg.is_reaction_add !== false,
        }),
        ...(kind === "ambient" && { hasAttachments: Boolean(msg.attachments?.length), ...(cfg.observeAmbient.storeText && { text: msg.text ?? "" }) }),
      },
      summary: { reaction: "iMessage reaction", edited: "iMessage message edited", unsent: "iMessage message unsent", ambient: "Ambient iMessage" }[kind],
      selfCaused: false,
    });
  }
}
