export type IMessageService = "auto" | "imessage" | "sms";

export type IMessageTarget =
  | { kind: "chat_id"; chatId: number }
  | { kind: "chat_guid"; chatGuid: string }
  | { kind: "chat_identifier"; chatIdentifier: string }
  | { kind: "handle"; to: string; service?: IMessageService };

const SERVICE_PREFIX = /^(imessage|sms|auto):\s*/i;
const CHAT_PREFIX = /^(chat_guid|chat_identifier|chat_id|chat):\s*/i;

function isChatGuid(value: string): boolean {
  return value.includes(";+;") || value.includes(";-;");
}

/**
 * Canonical allowlist/config form: E.164 phones, lowercase emails, `chat_guid:` / `chat_identifier:` / `chat_id:`.
 * A bare 10-digit number becomes `+1…` only when `region` is US.
 */
export function normalizeHandle(raw: string, region = "US"): string {
  const value = raw.trim().replace(SERVICE_PREFIX, "");
  if (value === "*") return value;
  const chat = CHAT_PREFIX.exec(value);
  if (chat) {
    const kind = chat[1].toLowerCase();
    return `${kind === "chat" ? "chat_id" : kind}:${value.slice(chat[0].length).trim()}`;
  }
  if (isChatGuid(value)) return `chat_guid:${value}`;
  if (value.includes("@")) return value.toLowerCase();
  const compact = value.replace(/[\s().-]/g, "");
  if (!/^\+?\d+$/.test(compact)) return value;
  if (compact.startsWith("+")) return compact;
  if (region.toUpperCase() === "US") {
    if (compact.length === 10) return `+1${compact}`;
    if (compact.length === 11 && compact.startsWith("1")) return `+${compact}`;
  }
  return compact;
}

/** Parses one address into exactly one imsg selector. */
export function parseIMessageTarget(raw: string, region = "US"): IMessageTarget {
  let value = raw.trim();
  if (!value) throw new Error("iMessage target is required");
  const service = SERVICE_PREFIX.exec(value)?.[1].toLowerCase() as IMessageService | undefined;
  if (service) value = value.slice(SERVICE_PREFIX.exec(value)![0].length).trim();
  const chat = CHAT_PREFIX.exec(value);
  if (chat && service) throw new Error("A service prefix applies only to a phone number or email handle");
  if (chat) {
    const kind = chat[1].toLowerCase();
    const rest = value.slice(chat[0].length).trim();
    if (!rest) throw new Error(`iMessage ${kind} target is empty`);
    if (kind === "chat_guid") return { kind: "chat_guid", chatGuid: rest };
    if (kind === "chat_identifier") return { kind: "chat_identifier", chatIdentifier: rest };
    if (!/^\d+$/.test(rest) || !Number.isSafeInteger(Number(rest))) throw new Error(`Invalid iMessage chat_id: ${rest}`);
    return { kind: "chat_id", chatId: Number(rest) };
  }
  if (!service && isChatGuid(value)) return { kind: "chat_guid", chatGuid: value };
  if (!value) throw new Error("iMessage handle is required");
  const to = normalizeHandle(value, region);
  return service ? { kind: "handle", to, service } : { kind: "handle", to };
}

/** The stable channel ID for a target: bare chat GUIDs match inbound session channel IDs. */
export function targetChannelId(target: IMessageTarget): string {
  switch (target.kind) {
    case "chat_guid": return target.chatGuid;
    case "chat_identifier": return `chat_identifier:${target.chatIdentifier}`;
    case "chat_id": return `chat_id:${target.chatId}`;
    case "handle": return target.service ? `${target.service}:${target.to}` : target.to;
  }
}

/**
 * Exactly one of `chat_id` / `chat_guid` / `chat_identifier` / `to`. Pass `service` only for methods that accept it
 * (`send`): handles then carry their own prefix service, falling back to that default.
 */
export function buildChatSelectorParams(target: IMessageTarget, service?: IMessageService): Record<string, string | number> {
  switch (target.kind) {
    case "chat_id": return { chat_id: target.chatId };
    case "chat_guid": return { chat_guid: target.chatGuid };
    case "chat_identifier": return { chat_identifier: target.chatIdentifier };
    case "handle": return service ? { to: target.to, service: target.service ?? service } : { to: target.to };
  }
}

export function allowlistMatches(entries: readonly string[], ids: readonly string[], region = "US"): boolean {
  if (!entries.length) return false;
  const normalized = new Set(ids.filter(Boolean).map((id) => normalizeHandle(id, region)));
  return entries.some((entry) => {
    const value = normalizeHandle(entry, region);
    return value === "*" || normalized.has(value);
  });
}
