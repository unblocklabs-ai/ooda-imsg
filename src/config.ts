import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_TIMER_MS } from "@unblocklabs/ooda-sdk";
import { normalizeHandle, type IMessageService } from "./targets.js";

export type Policy = "open" | "allowlist" | "disabled";
export type ReplyToMode = "all" | "first" | "off";
export type IMessageChatType = "direct" | "group";
export type ToolScope = "all" | "current";

export interface ChatRule {
  enabled?: boolean;
  requireMention?: boolean;
  allowSilentReply?: boolean;
  allowFrom?: string[];
  replyToMode?: ReplyToMode;
  initialHistoryLimit?: number;
  ignoreFromMe?: boolean;
}

export interface IMessageConfig {
  cliPath: string;
  dbPath?: string;
  accountId: string;
  service: IMessageService;
  region: string;
  allowSmsFallback: boolean;
  dmPolicy: Policy;
  groupPolicy: Policy;
  allowFrom: string[];
  groupAllowFrom: string[];
  /** Keyed by canonical chat key (`chat_guid:…`, `chat_identifier:…`, `chat_id:…`, a handle) or `*`. */
  chats: Record<string, ChatRule>;
  requireMention: boolean;
  mentionPatterns: string[];
  allowSilentReply: boolean;
  ignoreFromMe: boolean;
  includeAttachments: boolean;
  convertAttachments: boolean;
  includeReactions: boolean;
  dispatchReactions: boolean;
  replyToMode: ReplyToMode;
  replyToModeByChatType: Partial<Record<IMessageChatType, ReplyToMode>>;
  typingIndicators: boolean;
  typingRefreshMs: number;
  sendReadReceipts: boolean;
  debounceMs: number;
  watchBufferLimit: number;
  maxMessageChars: number;
  rpcTimeoutMs: number;
  sendTimeoutMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  shutdownTimeoutMs: number;
  /** How long `stop()` waits for in-flight turns before closing imsg; 0 = wait indefinitely. */
  stopDrainTimeoutMs: number;
  /** How long a send waits for a reconnecting imsg before failing; 0 = don't wait. */
  reconnectWaitMs: number;
  maxImageBytes: number;
  /** Image MIME types inlined for the model; `["*"]` = every `image/*`, `[]` = never inline. */
  inlineImageMimeTypes: string[];
  /** Admit only these `service` values (case-insensitive, e.g. `["iMessage"]`); `[]` = every service. */
  inboundServices: string[];
  toolScope: ToolScope;
  labelSenders: boolean;
  initialHistoryLimit: number;
  sentGuidCacheSize: number;
  /** Lifetime of a text/file echo fingerprint for sends that returned no GUID yet; 0 = until matched or evicted. */
  echoTtlMs: number;
  observeAmbient: { enabled: boolean; chats: string[]; storeText: boolean; chatTypes: IMessageChatType[]; includeFromMe: boolean };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function list(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(string).filter((entry) => entry !== undefined) : undefined;
}

function choice<T extends string>(value: unknown, choices: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  const match = choices.find((candidate) => candidate === value);
  if (!match) throw new RangeError(`iMessage ${field} must be one of ${choices.join(", ")}`);
  return match;
}

function budget(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`iMessage ${field} must be a whole number between ${min} and ${max}`);
  }
  return value;
}

export function expandHome(value: string): string {
  return value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
}

/** `/pattern/flags` is a regex; anything else is a case-insensitive substring. */
export function compileMentionPattern(pattern: string): RegExp | string {
  const regex = /^\/(.+)\/([a-z]*)$/s.exec(pattern);
  return regex ? new RegExp(regex[1], regex[2]) : pattern.toLowerCase();
}

function chatKey(key: string, region: string): string {
  return key === "*" ? key : normalizeHandle(key, region);
}

const modes = ["all", "first", "off"] as const;
const policies = ["open", "allowlist", "disabled"] as const;
const services = ["auto", "imessage", "sms"] as const;
const chatTypeChoices = ["direct", "group"] as const;
const toolScopes = ["all", "current"] as const;

export function normalizeIMessageConfig(raw: Record<string, unknown>): IMessageConfig {
  const number = (field: string, fallback: number, min?: number, max?: number) => budget(raw[field] ?? fallback, field, min, max);
  const timer = (field: string, fallback: number) => number(field, fallback, 0, MAX_TIMER_MS);
  const region = string(raw.region)?.toUpperCase() ?? "US";
  const chatTypes = record(raw.replyToModeByChatType);
  const ambient = record(raw.observeAmbient);
  const mentionPatterns = list(raw.mentionPatterns) ?? [];
  for (const pattern of mentionPatterns) {
    try {
      compileMentionPattern(pattern);
    } catch (error) {
      throw new SyntaxError(`iMessage mentionPatterns entry ${pattern} is not a valid regex`, { cause: error });
    }
  }
  return {
    cliPath: expandHome(string(raw.cliPath) ?? "imsg"),
    dbPath: string(raw.dbPath) && expandHome(string(raw.dbPath)!),
    accountId: string(raw.accountId) ?? "default",
    service: choice(raw.service, services, "service") ?? "auto",
    region,
    allowSmsFallback: boolean(raw.allowSmsFallback) ?? true,
    dmPolicy: choice(raw.dmPolicy, policies, "dmPolicy") ?? "allowlist",
    groupPolicy: choice(raw.groupPolicy, policies, "groupPolicy") ?? "allowlist",
    allowFrom: list(raw.allowFrom) ?? [],
    groupAllowFrom: list(raw.groupAllowFrom) ?? [],
    chats: Object.fromEntries(Object.entries(record(raw.chats)).map(([key, value]) => {
      const rule = record(value);
      return [chatKey(key, region), {
        enabled: boolean(rule.enabled),
        requireMention: boolean(rule.requireMention),
        allowSilentReply: boolean(rule.allowSilentReply),
        allowFrom: list(rule.allowFrom),
        replyToMode: choice(rule.replyToMode, modes, `chats.${key}.replyToMode`),
        initialHistoryLimit: rule.initialHistoryLimit == null ? undefined
          : budget(rule.initialHistoryLimit, `chats.${key}.initialHistoryLimit`, 0, Number.MAX_SAFE_INTEGER - 1),
        ignoreFromMe: boolean(rule.ignoreFromMe),
      } satisfies ChatRule];
    })),
    requireMention: boolean(raw.requireMention) ?? true,
    mentionPatterns,
    allowSilentReply: boolean(raw.allowSilentReply) ?? true,
    ignoreFromMe: boolean(raw.ignoreFromMe) ?? true,
    includeAttachments: boolean(raw.includeAttachments) ?? true,
    convertAttachments: boolean(raw.convertAttachments) ?? false,
    includeReactions: boolean(raw.includeReactions) ?? true,
    dispatchReactions: boolean(raw.dispatchReactions) ?? false,
    replyToMode: choice(raw.replyToMode, modes, "replyToMode") ?? "first",
    replyToModeByChatType: {
      direct: choice(chatTypes.direct ?? chatTypes.dm, modes, "replyToModeByChatType.direct"),
      group: choice(chatTypes.group, modes, "replyToModeByChatType.group"),
    },
    typingIndicators: boolean(raw.typingIndicators) ?? true,
    typingRefreshMs: timer("typingRefreshMs", 8_000),
    sendReadReceipts: boolean(raw.sendReadReceipts) ?? false,
    debounceMs: timer("debounceMs", 500),
    // imsg rejects watch buffers outside 1..4096.
    watchBufferLimit: number("watchBufferLimit", 256, 1, 4096),
    maxMessageChars: number("maxMessageChars", 4000),
    rpcTimeoutMs: timer("rpcTimeoutMs", 30_000),
    sendTimeoutMs: timer("sendTimeoutMs", 180_000),
    reconnectMinMs: timer("reconnectMinMs", 1_000),
    reconnectMaxMs: timer("reconnectMaxMs", 30_000),
    shutdownTimeoutMs: timer("shutdownTimeoutMs", 2_000),
    stopDrainTimeoutMs: timer("stopDrainTimeoutMs", 15_000),
    reconnectWaitMs: timer("reconnectWaitMs", 5_000),
    maxImageBytes: number("maxImageBytes", 20 * 1024 * 1024),
    inlineImageMimeTypes: (list(raw.inlineImageMimeTypes) ?? ["image/jpeg", "image/png", "image/gif", "image/webp"]).map((type) => type.toLowerCase()),
    inboundServices: (list(raw.inboundServices) ?? []).map((service) => service.toLowerCase()),
    toolScope: choice(raw.toolScope, toolScopes, "toolScope") ?? "all",
    labelSenders: boolean(raw.labelSenders) ?? true,
    initialHistoryLimit: number("initialHistoryLimit", 0, 0, Number.MAX_SAFE_INTEGER - 1),
    sentGuidCacheSize: number("sentGuidCacheSize", 1_000),
    echoTtlMs: timer("echoTtlMs", 120_000),
    observeAmbient: {
      enabled: boolean(ambient.enabled) ?? false,
      chats: (list(ambient.chats) ?? []).map((key) => chatKey(key, region)),
      storeText: boolean(ambient.storeText) ?? false,
      chatTypes: (list(ambient.chatTypes) ?? ["group"]).map((type) => choice(type, chatTypeChoices, "observeAmbient.chatTypes")!),
      includeFromMe: boolean(ambient.includeFromMe) ?? false,
    },
  };
}

/** Changes that need a fresh `imsg rpc` child and watch subscription. */
export function needsReconnect(previous: IMessageConfig, next: IMessageConfig): boolean {
  return (["cliPath", "dbPath", "accountId", "includeAttachments", "convertAttachments", "includeReactions", "debounceMs", "watchBufferLimit"] as const)
    .some((key) => previous[key] !== next[key]);
}
