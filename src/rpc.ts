import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { errorMessage, isRecord, startTimer, type OodaLogger } from "@unblocklabs/ooda-sdk";
import { expandHome } from "./config.js";
import type { IMsgCapabilities, IMsgDisposition, IMsgMessage, IMsgRpcErrorData, IMsgStatus, IMsgWatchNotification } from "./types.js";

/** Methods that need the IMCore bridge (`imsg launch`) to be ready. */
export const BRIDGE_METHODS: ReadonlySet<string> = new Set([
  "send.rich", "send.attachment", "tapback", "message.edit", "message.unsend", "typing", "read",
]);
/** Assumed present on builds that predate the advertised method list. */
const FOUNDATIONAL_METHODS: ReadonlySet<string> = new Set([
  "chats.list", "messages.history", "watch.subscribe", "watch.unsubscribe", "send",
]);
// Rejected before dispatch: safe to retry or route elsewhere.
const PRE_DISPATCH_CODES: ReadonlySet<number> = new Set([-32700, -32600, -32601, -32602, -32002]);
export const HOMEBREW_IMSG_PATHS = ["/opt/homebrew/bin/imsg", "/usr/local/bin/imsg"] as const;

export class IMsgRpcError extends Error {
  /** JSON-RPC code; undefined for local transport failures (timeout, exit, abort, not connected). */
  readonly code: number | undefined;
  readonly method: string;
  readonly data: IMsgRpcErrorData | undefined;

  /** `data.detail` (imsg's diagnostic, e.g. which param was invalid) is appended so logs see why imsg refused. */
  constructor(method: string, code: number | undefined, message: string, data?: IMsgRpcErrorData) {
    const detail = typeof data?.detail === "string" ? data.detail.trim() : "";
    super(`imsg ${method}: ${message}${detail && !message.includes(detail) ? `: ${detail}` : ""}`);
    this.name = "IMsgRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }

  get disposition(): IMsgDisposition | undefined {
    const declared = this.data?.disposition;
    if (declared) return declared;
    if (this.code === undefined) return undefined;
    if (PRE_DISPATCH_CODES.has(this.code)) return "not_started";
    if (this.code === -32001) return "may_have_completed";
    if (this.code === -32004) return "still_in_flight";
    return undefined;
  }

  get retrySafe(): boolean {
    return this.data?.retry_safe ?? this.disposition === "not_started";
  }

  /** A send is still running in imsg's mutation lane; later mutations queue behind it. */
  get isMutationLanePoisoned(): boolean {
    return this.code === -32004 || this.disposition === "still_in_flight";
  }
}

function transportError(method: string, message: string, disposition: IMsgDisposition, transport: string): IMsgRpcError {
  return new IMsgRpcError(method, undefined, message, { disposition, retry_safe: disposition === "not_started", transport });
}

export function toCapabilities(status: IMsgStatus): IMsgCapabilities {
  return {
    version: status.version ?? "",
    databaseReady: status.database?.ready !== false,
    databasePath: status.database?.path,
    databaseError: status.database?.error,
    databaseFeatures: status.database?.features,
    bridgeReady: status.bridge?.ready ?? status.advanced_features === true,
    bridgeVersion: status.bridge?.version,
    bridgeError: status.bridge?.error,
    methods: status.methods ?? status.supported_methods ?? status.rpc_methods ?? [],
    selectors: status.bridge?.selectors ?? status.selectors ?? {},
    raw: status,
  };
}

export function supportsMethod(caps: IMsgCapabilities | undefined, method: string): boolean {
  if (!caps) return false;
  const listed = caps.methods.length ? caps.methods.includes(method) : FOUNDATIONAL_METHODS.has(method);
  return listed && (!BRIDGE_METHODS.has(method) || caps.bridgeReady);
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Explicit paths are checked as-is; a bare name searches PATH, then the Homebrew prefixes. */
export function resolveImsgBinary(cliPath: string, env: NodeJS.ProcessEnv = process.env,
  fallbacks: readonly string[] = HOMEBREW_IMSG_PATHS): string | null {
  const command = expandHome(cliPath.trim() || "imsg");
  if (command.includes("/")) return executable(command) ? command : null;
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const found = dirs.map((dir) => join(dir, command)).find(executable);
  if (found) return found;
  return command === "imsg" ? fallbacks.find(executable) ?? null : null;
}

export type SpawnImpl = (command: string, args: string[], options: { stdio: ["pipe", "pipe", "pipe"]; env?: NodeJS.ProcessEnv }) =>
  ChildProcessWithoutNullStreams;
export type IMsgLifecycle = "connected" | "disconnected" | "reconnected";

export interface WatchParams {
  attachments?: boolean;
  include_reactions?: boolean;
  convert_attachments?: boolean;
  debounce_ms?: number;
  buffer_limit?: number;
}

export interface IMsgRpcClientOptions {
  cliPath: string;
  dbPath?: string;
  /** Default per-request timeout; 0 = none. */
  timeoutMs?: number;
  /** Exponential backoff with jitter after an unexpected exit; `maxMs` 0 = uncapped. Omit to disable. */
  reconnect?: { minMs: number; maxMs: number };
  /** Per-step wait for unsubscribe, EOF drain and SIGTERM before escalating; 0 = wait indefinitely. */
  shutdownTimeoutMs?: number;
  /** Subscribe (and resubscribe after reconnect/overflow) with these params. */
  watch?: WatchParams;
  sinceRowid?: number;
  /** Don't resubscribe past an undelivered row, even if the transport saw later messages. */
  resumeLimit?(): number | undefined;
  /** Without `sinceRowid`, seed the cursor once from the newest stored message before the first subscribe. */
  seedCursorFromTail?: boolean;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
  logger?: Pick<OodaLogger, "debug" | "warn">;
  onMessage?(message: IMsgMessage, notification: IMsgWatchNotification): void;
  onLifecycle?(event: IMsgLifecycle, detail: Record<string, unknown>): void;
}

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

type Pending = { method: string; resolve(value: unknown): void; reject(error: Error): void; cleanup(): void };

/** One persistent `imsg rpc` child speaking NDJSON JSON-RPC 2.0. Responses may arrive out of order. */
export class IMsgRpcClient {
  private opts: IMsgRpcClientOptions;
  private child?: ChildProcessWithoutNullStreams;
  private exited?: Promise<void>;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private caps?: IMsgCapabilities;
  private subscription?: number;
  private cursor?: number;
  private live = false;
  private opening = false;
  private stopping = false;
  private attempt = 0;
  private cancelReconnect?: () => void;
  private cancelStable?: () => void;
  private resubscribing?: Promise<void>;

  constructor(opts: IMsgRpcClientOptions) {
    this.opts = { ...opts };
    this.cursor = opts.sinceRowid;
  }

  /** Live-tunable settings; the child and subscription are unaffected. */
  configure(update: Pick<IMsgRpcClientOptions, "timeoutMs" | "shutdownTimeoutMs" | "reconnect">): void {
    Object.assign(this.opts, update);
  }

  get capabilities(): IMsgCapabilities | undefined { return this.caps; }
  /** Highest new-row ROWID seen; replayed from on resubscribe. Edits and unsends never move it. */
  get sinceRowid(): number | undefined { return this.cursor; }
  get connected(): boolean { return Boolean(this.child) && !this.opening; }

  supports(method: string): boolean {
    return this.connected && supportsMethod(this.caps, method);
  }

  /** Aborting `signal` kills a child that is still starting and rejects with the abort reason. */
  async start(signal?: AbortSignal): Promise<IMsgCapabilities> {
    if (this.live) return this.caps!;
    signal?.throwIfAborted();
    this.stopping = false;
    const abort = () => {
      const child = this.child;
      if (!child) return;
      child.kill("SIGKILL");
      this.onExit(child, new Error("imsg rpc start was cancelled")); // Don't wait for the pipes to close.
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.open();
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    signal?.throwIfAborted();
    this.live = true;
    this.opts.onLifecycle?.("connected", this.describe());
    return this.caps!;
  }

  async refreshCapabilities(opts?: RequestOptions): Promise<IMsgCapabilities> {
    await this.request("initialize", {}, opts).catch((error: unknown) => {
      if (!(error instanceof IMsgRpcError && error.code === -32601)) throw error;
    });
    return this.caps = toCapabilities(await this.request<IMsgStatus>("status", {}, opts) ?? {});
  }

  request<T = unknown>(method: string, params: Record<string, unknown> = {}, opts: RequestOptions = {}): Promise<T> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(transportError(method, "imsg rpc is not connected", "not_started", "rpc"));
    if (opts.signal?.aborted) return Promise.reject(transportError(method, "aborted before dispatch", "not_started", "abort"));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? this.opts.timeoutMs ?? 0;
    return new Promise<T>((resolve, reject) => {
      let cancelTimer: (() => void) | undefined;
      const fail = (error: Error) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(error);
      };
      const onAbort = () => fail(transportError(method, "aborted after dispatch", "may_have_completed", "abort"));
      this.pending.set(id, {
        method, reject, resolve: (value) => resolve(value as T),
        cleanup: () => {
          cancelTimer?.();
          opts.signal?.removeEventListener("abort", onAbort);
        },
      });
      if (timeoutMs) {
        cancelTimer = startTimer(timeoutMs, () =>
          fail(transportError(method, `timed out after ${timeoutMs}ms`, "may_have_completed", "timeout")));
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  /** Ends watch delivery (including resubscribes after a reconnect) while the child stays up for in-flight sends. */
  async unwatch(): Promise<void> {
    this.opts.watch = undefined;
    const subscription = this.subscription;
    this.subscription = undefined;
    if (subscription === undefined) return;
    await this.request("watch.unsubscribe", { subscription }, { timeoutMs: this.opts.shutdownTimeoutMs ?? 0 }).catch(() => {});
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.live = false;
    this.cancelReconnect?.();
    this.cancelReconnect = undefined;
    this.cancelStable?.();
    this.cancelStable = undefined;
    const child = this.child;
    const exited = this.exited;
    if (!child || !exited) return;
    const wait = this.opts.shutdownTimeoutMs ?? 0;
    if (this.subscription !== undefined) {
      await this.request("watch.unsubscribe", { subscription: this.subscription }, { timeoutMs: wait }).catch(() => {});
      this.subscription = undefined;
    }
    child.stdin.end();
    if (await this.waitFor(exited, wait)) return;
    child.kill("SIGTERM");
    if (await this.waitFor(exited, wait)) return;
    this.opts.logger?.warn("imsg rpc ignored SIGTERM; sending SIGKILL");
    child.kill("SIGKILL");
    await exited;
  }

  private waitFor(exited: Promise<void>, ms: number): Promise<boolean> {
    if (!ms) return exited.then(() => true);
    let cancel: (() => void) | undefined;
    return Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => { cancel = startTimer(ms, () => resolve(false)); }),
    ]).finally(() => cancel?.());
  }

  private describe(): Record<string, unknown> {
    return { version: this.caps?.version, bridgeReady: this.caps?.bridgeReady, sinceRowid: this.cursor };
  }

  private async open(): Promise<void> {
    this.opening = true;
    const child = this.spawnChild();
    try {
      await this.refreshCapabilities();
      if (this.opts.watch) await this.subscribe();
    } catch (error) {
      if (this.child === child) this.child = undefined; // The caller owns the retry; don't reconnect twice.
      child.kill("SIGKILL");
      throw error;
    } finally {
      this.opening = false;
    }
  }

  private spawnChild(): ChildProcessWithoutNullStreams {
    const args = ["rpc", ...(this.opts.dbPath ? ["--db", this.opts.dbPath] : [])];
    const child = (this.opts.spawnImpl ?? spawn)(this.opts.cliPath, args, { stdio: ["pipe", "pipe", "pipe"], env: this.opts.env });
    this.child = child;
    let lastStderr = "";
    this.exited = new Promise<void>((resolve) => {
      const done = (error: Error) => {
        this.onExit(child, error);
        resolve();
      };
      child.once("error", (error) => done(error));
      child.once("close", (code, signal) =>
        done(new Error(`imsg rpc exited (${signal ?? `code ${code}`})${lastStderr ? `: ${lastStderr}` : ""}`)));
    });
    child.stdin.on("error", () => {}); // EPIPE surfaces as the close event.
    this.lines(child.stdout, (line) => this.onLine(line));
    this.lines(child.stderr, (line) => {
      lastStderr = line;
      this.opts.logger?.debug("imsg rpc stderr", { line });
    });
    return child;
  }

  private lines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    stream.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) onLine(line);
      }
    });
    stream.on("end", () => {
      const line = (buffer + decoder.end()).trim();
      buffer = "";
      if (line) onLine(line);
    });
  }

  private onLine(line: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      this.opts.logger?.warn("imsg rpc wrote a non-JSON line to stdout", { line });
      return;
    }
    if (!isRecord(frame)) return;
    if (typeof frame.id === "number" && ("result" in frame || "error" in frame)) {
      const entry = this.pending.get(frame.id);
      if (!entry) return;
      this.pending.delete(frame.id);
      entry.cleanup();
      if (!isRecord(frame.error)) return entry.resolve(frame.result);
      const { code, message, data } = frame.error;
      const error = new IMsgRpcError(entry.method, typeof code === "number" ? code : undefined,
        typeof message === "string" ? message : "request failed",
        typeof data === "string" ? { detail: data } : isRecord(data) ? data : undefined);
      if (error.isMutationLanePoisoned) {
        this.opts.logger?.warn("imsg mutation lane is busy with an unfinished send; do not resend. Later sends queue until it settles or imsg restarts.", {
          method: entry.method,
        });
      }
      entry.reject(error);
    } else if (typeof frame.method === "string") {
      this.onNotification(frame.method, frame.params);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return;
    if (method === "message" && isRecord(params.message)) {
      const notification = params as unknown as IMsgWatchNotification;
      const { message } = notification;
      const kind = notification.type ?? message.type;
      if (kind !== "edited" && kind !== "unsent" && typeof message.id === "number" && message.id > (this.cursor ?? -Infinity)) {
        this.cursor = message.id;
      }
      this.opts.onMessage?.(message, notification);
    } else if (method === "watch.overflow") {
      if (params.subscription !== undefined && params.subscription !== this.subscription) return;
      // Terminal for the subscription: resume exactly where imsg says delivery stopped (dedupe absorbs replays).
      if (typeof params.resume_after_rowid === "number") this.cursor = params.resume_after_rowid;
      this.subscription = undefined;
      this.opts.logger?.warn("imsg watch overflowed; resubscribing", { resumeAfterRowid: this.cursor });
      this.resubscribing ??= this.subscribe().catch((error: unknown) => {
        this.opts.logger?.warn("imsg watch resubscribe failed; restarting imsg rpc", { error: errorMessage(error) });
        this.child?.kill("SIGTERM");
      }).finally(() => { this.resubscribing = undefined; });
    }
  }

  /** Best-effort newest ROWID: the last message of the most recently active chat. */
  private async tailRowid(): Promise<number | undefined> {
    try {
      const { chats } = await this.request<{ chats?: Array<{ id?: unknown }> }>("chats.list", { limit: 1 }) ?? {};
      const chatId = chats?.[0]?.id;
      if (typeof chatId !== "number") return undefined;
      const { messages } = await this.request<{ messages?: IMsgMessage[] }>("messages.history", { chat_id: chatId, limit: 1 }) ?? {};
      const ids = (messages ?? []).map((message) => message.id).filter((id) => typeof id === "number");
      return ids.length ? Math.max(...ids) : undefined;
    } catch (error) {
      this.opts.logger?.debug("imsg watch cursor could not be seeded; starting at the live tail", { error: errorMessage(error) });
      return undefined;
    }
  }

  private async subscribe(): Promise<void> {
    if (this.cursor === undefined && this.opts.seedCursorFromTail) {
      this.opts.seedCursorFromTail = false;
      this.cursor = await this.tailRowid();
    }
    const params: Record<string, unknown> = { ...this.opts.watch };
    const limit = this.opts.resumeLimit?.();
    if (this.cursor !== undefined) params.since_rowid = Math.min(this.cursor, limit ?? this.cursor);
    const result = await this.request<{ subscription?: unknown }>("watch.subscribe", params);
    this.subscription = typeof result?.subscription === "number" ? result.subscription : undefined;
  }

  private onExit(child: ChildProcessWithoutNullStreams, error: Error): void {
    if (child !== this.child) return;
    this.child = undefined;
    this.cancelStable?.();
    this.cancelStable = undefined;
    this.subscription = undefined;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(transportError(entry.method, error.message, "may_have_completed", "exit"));
    }
    if (this.stopping || !this.live || this.opening) return;
    this.opts.onLifecycle?.("disconnected", { ...this.describe(), error: error.message });
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const policy = this.opts.reconnect;
    if (this.stopping || !policy) return;
    const base = Math.min(policy.minMs * 2 ** this.attempt++, Number.MAX_SAFE_INTEGER);
    const ceiling = policy.maxMs ? Math.min(base, policy.maxMs) : base;
    const delay = Math.round(ceiling / 2 + Math.random() * ceiling / 2);
    this.cancelReconnect = startTimer(delay, () => {
      this.cancelReconnect = undefined;
      void this.reconnect();
    });
  }

  private async reconnect(): Promise<void> {
    if (this.stopping) return;
    try {
      await this.open();
    } catch (error) {
      this.opts.logger?.warn("imsg rpc reconnect failed", { error: errorMessage(error), attempt: this.attempt });
      this.scheduleReconnect();
      return;
    }
    if (this.stopping) {
      this.child?.kill("SIGTERM");
      return;
    }
    // Reset backoff only once the child stays up, so a crash right after the handshake keeps backing off.
    this.cancelStable = startTimer(Math.max(this.opts.reconnect?.minMs ?? 0, 5_000), () => {
      this.cancelStable = undefined;
      this.attempt = 0;
    });
    this.opts.onLifecycle?.("reconnected", this.describe());
  }
}
