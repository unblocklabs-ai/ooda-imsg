#!/usr/bin/env node
// Fake `imsg` for tests. Speaks strict NDJSON JSON-RPC 2.0 like `imsg rpc` >= 0.15.9 and never touches Messages.
//
// FAKE_IMSG_DIR (required) holds:
//   scenario.json  — read on every request, so tests can change behavior mid-run:
//     { bridge, database, version, methods, failSpawns, hangOnEof, ignoreSigterm, sendNoGuid,
//       errors: { [method]: error | Array<error | null> }  (array = per-call sequence in this process),
//       delays: { [method]: ms }, chats: IMsgChat[], history: IMsgMessage[],
//       backlog: IMsgMessage[]  (replayed only to subscriptions with since_rowid, as rows after it),
//       archivedChats: IMsgChat[]  (outside the chats.list window; found by chats.get and `imsg group`) }
//   calls.ndjson   — every request received: { pid, method, params }
//   spawns.ndjson  — every process start: { pid, argv }
// Control methods (not advertised): fake.notify { method, params }, fake.crash { code }.
import fs from "node:fs";
import path from "node:path";

const dir = process.env.FAKE_IMSG_DIR;
if (!dir) {
  process.stderr.write("FAKE_IMSG_DIR is required\n");
  process.exit(78);
}
const scenario = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "scenario.json"), "utf8"));
  } catch {
    return {};
  }
};
const append = (file, value) => fs.appendFileSync(path.join(dir, file), `${JSON.stringify(value)}\n`);
const argv = process.argv.slice(2);
const DEFAULT_CHATS = [
  { id: 1, guid: "iMessage;-;+15551234567", identifier: "+15551234567", name: "", service: "iMessage", participants: ["+15551234567"], is_group: false },
  { id: 7, guid: "iMessage;+;chat777", identifier: "chat777", name: "Crew", service: "iMessage", participants: ["+15551234567", "friend@example.com"], is_group: true },
];

if (argv[0] === "group") {
  const id = Number(argv[argv.indexOf("--chat-id") + 1]);
  const s = scenario();
  const chat = [...(s.chats ?? DEFAULT_CHATS), ...(s.archivedChats ?? [])].find((candidate) => candidate.id === id);
  if (!chat || !argv.includes("--json")) {
    process.stderr.write("chat not found\n");
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(chat)}\n`);
  process.exit(0);
}
if (argv[0] !== "rpc") {
  process.stderr.write(`unsupported command: ${argv.join(" ")}\n`);
  process.exit(64);
}

let spawnIndex = 0;
try {
  spawnIndex = fs.readFileSync(path.join(dir, "spawns.ndjson"), "utf8").split("\n").filter(Boolean).length;
} catch {}
append("spawns.ndjson", { pid: process.pid, argv });
const initial = scenario();
if ((initial.failSpawns ?? 0) > spawnIndex) {
  process.stderr.write("simulated startup failure\n");
  process.exit(1);
}
if (initial.ignoreSigterm) process.on("SIGTERM", () => {});

const SELECTOR = { to: "string", chat_id: "integer", chat_guid: "string", chat_identifier: "string" };
const BRIDGE = { $bridge: true };
const METHODS = {
  initialize: {},
  status: {},
  "chats.list": { limit: "integer", unread_only: "boolean" },
  "chats.get": { ...SELECTOR, $selector: true },
  "messages.history": { ...SELECTOR, $selector: true, limit: "integer", participants: "string[]", start: "string", end: "string", attachments: "boolean" },
  "messages.search": { ...SELECTOR, query: "string", match: "string", limit: "integer", $required: ["query"] },
  "watch.subscribe": {
    since_rowid: "integer", attachments: "boolean", include_reactions: "boolean", convert_attachments: "boolean",
    debounce_ms: "integer", buffer_limit: "integer",
  },
  "watch.unsubscribe": { subscription: "integer", $required: ["subscription"] },
  send: { ...SELECTOR, $selector: true, text: "string", file: "string", service: "string", region: "string" },
  "send.rich": { ...SELECTOR, ...BRIDGE, $selector: true, text: "string", reply_to: "string", effect: "string", subject: "string", part_index: "integer", $required: ["text"] },
  "send.attachment": { ...SELECTOR, ...BRIDGE, $selector: true, file: "string", reply_to: "string", audio: "boolean", $required: ["file"] },
  tapback: { ...SELECTOR, ...BRIDGE, $selector: true, message_guid: "string", kind: "string", emoji: "string", remove: "boolean", part_index: "integer", $required: ["message_guid"] },
  "message.edit": { ...SELECTOR, ...BRIDGE, $selector: true, message_guid: "string", text: "string", part_index: "integer", $required: ["message_guid", "text"] },
  "message.unsend": { ...SELECTOR, ...BRIDGE, $selector: true, message_guid: "string", part_index: "integer", $required: ["message_guid"] },
  typing: { ...SELECTOR, ...BRIDGE, $selector: true, typing: "boolean", service: "string", $required: ["typing"] },
  read: { ...SELECTOR, ...BRIDGE, $selector: true },
};

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function typeOk(type, value) {
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "string[]") return Array.isArray(value) && value.every((item) => typeof item === "string");
  return typeof value === type;
}

function validate(method, params) {
  const spec = METHODS[method];
  if (!spec) throw new RpcError(-32601, `method not found: ${method}`);
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new RpcError(-32602, "params must be an object");
  for (const [key, value] of Object.entries(params)) {
    if (key.startsWith("$") || !(key in spec)) throw new RpcError(-32602, `unknown parameter: ${key}`);
    if (!typeOk(spec[key], value)) throw new RpcError(-32602, `invalid type for ${key}: expected ${spec[key]}`);
  }
  const selectors = Object.keys(SELECTOR).filter((key) => key in params);
  if (selectors.length > 1) throw new RpcError(-32602, `mutually exclusive selectors: ${selectors.join(", ")}`);
  if (spec.$selector && !selectors.length) throw new RpcError(-32602, "a chat selector is required");
  if ((params.service !== undefined || params.region !== undefined) && params.to === undefined) {
    throw new RpcError(-32602, "service/region apply only to `to`");
  }
  if (params.service !== undefined && !["auto", "imessage", "sms"].includes(params.service)) throw new RpcError(-32602, "invalid service");
  for (const key of spec.$required ?? []) if (!(key in params)) throw new RpcError(-32602, `missing parameter: ${key}`);
  if (params.buffer_limit !== undefined && (params.buffer_limit < 1 || params.buffer_limit > 4096)) {
    throw new RpcError(-32602, "buffer_limit must be within 1..4096");
  }
  if (method === "tapback" && (params.kind === undefined) === (params.emoji === undefined)) {
    throw new RpcError(-32602, "exactly one of kind or emoji is required");
  }
  if (spec.$bridge && scenario().bridge === false) {
    throw new RpcError(-32002, "IMCore bridge is not running", { disposition: "not_started", retry_safe: true, transport: "bridge", operation: method });
  }
}

const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const callCounts = new Map();
let subscription;
let sendCounter = 0;
let inflight = 0;
let eof = false;

function chatFor(params, chats) {
  return chats.find((chat) => chat.id === params.chat_id || chat.guid === params.chat_guid
    || chat.identifier === params.chat_identifier || (params.to && chat.identifier === params.to));
}

function handle(method, params) {
  const s = scenario();
  if (method === "fake.notify") {
    const body = { ...params.params };
    if (params.method === "message" || params.method === "watch.overflow") body.subscription ??= subscription;
    notify(params.method, body);
    return { ok: true };
  }
  validate(method, params);
  const count = callCounts.get(method) ?? 0;
  callCounts.set(method, count + 1);
  const configured = s.errors?.[method];
  const error = Array.isArray(configured) ? configured[count] : configured;
  if (error) throw new RpcError(error.code, error.message ?? "scripted error", error.data);
  const chats = s.chats ?? DEFAULT_CHATS;
  switch (method) {
    case "initialize": return { name: "imsg", version: s.version ?? "0.15.9", protocol: 1 };
    case "status": {
      const bridge = s.bridge !== false;
      return {
        version: s.version ?? "0.15.9",
        database: s.database === false
          ? { ready: false, path: "/Users/test/Library/Messages/chat.db", error: "authorization denied (Full Disk Access)" }
          : { ready: true, path: "/Users/test/Library/Messages/chat.db", features: { edits: true, polls: true } },
        bridge: bridge
          ? { ready: true, version: 3, selectors: { editMessage: true, retractMessagePart: true, pollPayloadMessage: true } }
          : { ready: false, error: "bridge not launched" },
        methods: s.methods ?? Object.keys(METHODS),
      };
    }
    case "chats.list": return { chats: chats.slice(0, params.limit ?? chats.length) };
    case "chats.get": {
      const chat = chatFor(params, [...chats, ...(s.archivedChats ?? [])]);
      if (!chat) throw new RpcError(-32010, "chat not found");
      return { chat };
    }
    case "messages.history": {
      const chat = chatFor(params, chats);
      const messages = (s.history ?? []).filter((message) => !chat || message.chat_id === chat.id);
      return { messages: messages.slice(-(params.limit ?? messages.length)) };
    }
    case "messages.search": {
      const needle = params.query.toLowerCase();
      return { messages: (s.history ?? []).filter((message) => message.text?.toLowerCase().includes(needle)) };
    }
    case "watch.subscribe": {
      subscription = spawnIndex * 100 + count + 1;
      // Like real imsg: without since_rowid the subscription starts at the live tail and replays nothing.
      const backlog = params.since_rowid === undefined ? [] : (s.backlog ?? []).filter((message) => message.id > params.since_rowid);
      setImmediate(() => { for (const message of backlog) notify("message", { subscription, message }); });
      return { subscription };
    }
    case "watch.unsubscribe": return { ok: true };
    case "send": case "send.rich": case "send.attachment":
      sendCounter++;
      return s.sendNoGuid ? { ok: true } : { ok: true, guid: `fake-guid-${process.pid}-${sendCounter}`, message_id: 1000 + sendCounter };
    default: return { ok: true };
  }
}

let hanging;
// After EOF the event loop drains pending writes and exits on its own (process.exit could drop async pipe writes).
function maybeExit() {
  if (eof && !inflight && scenario().hangOnEof) hanging ??= setInterval(() => {}, 60_000);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) onLine(line);
  }
});
process.stdin.on("end", () => {
  eof = true;
  maybeExit();
});

function onLine(line) {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const { id, method, params } = frame;
  append("calls.ndjson", { pid: process.pid, method, params });
  if (method === "fake.crash") {
    process.stderr.write("simulated crash\n");
    process.exit(params?.code ?? 1);
  }
  const respond = () => {
    try {
      write({ jsonrpc: "2.0", id, result: handle(method, params) });
    } catch (error) {
      write({ jsonrpc: "2.0", id, error: { code: error.code ?? -32603, message: error.message, ...(error.data && { data: error.data }) } });
    }
    inflight--;
    maybeExit();
  };
  inflight++;
  const delay = scenario().delays?.[method];
  if (delay) setTimeout(respond, delay);
  else respond();
}
