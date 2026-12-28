# OODA iMessage Medium

Standalone macOS iMessage/SMS plugin for `@unblocklabs/ooda-sdk` API v1. It keeps one persistent [`imsg`](https://github.com/steipete/imsg) (`>= 0.15.9`) `rpc` child and speaks NDJSON JSON-RPC 2.0 over stdio. The host loads `ooda.plugin.json` and `dist/index.js`; no TypeScript loader is needed.

```sh
npm install
npm run build
npm run typecheck
npm test
```

Tests drive a fake `imsg` (`tests/fixtures/fake-imsg.mjs`). They never touch `chat.db` or send a real message.

## Setup

1. On the Mac signed in to Messages: `brew install steipete/tap/imsg`.
2. Grant **Full Disk Access** (to read `chat.db`) and **Automation → Messages** (to send) to the process that runs OODA.
3. Optional: run `imsg launch` to enable the IMCore bridge (requires SIP disabled). See the bridge section below.
4. Run the `imsg_status` tool, or call the `imessage.preflight` capability, and fix `error` (for example, an `imsg` older than 0.15.9) and anything listed in `warnings`.

`cliPath` defaults to `imsg`. A bare name is looked up on `PATH`, then in `/opt/homebrew/bin` and `/usr/local/bin`. On a non-Mac host, point `cliPath` at a wrapper that runs `imsg "$@"` on the Messages Mac over SSH. The wrapper must pass stdin/stdout through unbuffered. Set `dbPath` to read a non-default `chat.db` (passed to `imsg rpc` as `--db`).

## Who can reach the agent

DMs and groups both default to `allowlist`. Set `dmPolicy` or `groupPolicy` to `open` to admit everyone, or `disabled` to drop everything. Nothing is hardcoded off: a 1:1 assistant can run with `dmPolicy: "open"`.

- `allowFrom` lists phones (any format; normalized to E.164, with a US 10-digit fallback when `region` is `US`), emails (case-insensitive), `chat_guid:…`, `chat_identifier:…`, `chat_id:N`, or `*`.
- `groupAllowFrom` replaces `allowFrom` for groups when it is non-empty.
- `chats` holds per-chat rules keyed by any of those chat forms, a bare chat GUID (`iMessage;+;chat123`), a handle, or `*`. Rule fields: `enabled`, `requireMention`, `allowSilentReply`, `allowFrom`, `replyToMode`, `initialHistoryLimit`, `ignoreFromMe`. In `allowlist` mode a matching chat rule admits the chat. A rule's `allowFrom` then narrows the senders, in any mode. `chats["*"].enabled: true` admits every chat.
- In groups, `requireMention` (default `true`) only starts a turn when `mentionPatterns` match. Patterns are case-insensitive substrings, or regexes written as `/pattern/flags`. With `requireMention: false`, unmentioned group turns get a hint telling the agent it may reply `NO_REPLY` (`allowSilentReply`, default `true`).
- `ignoreFromMe` (default `true`) drops your own messages. Set it to `false` for self-chat workflows. Messages the adapter sent itself (replies, `deliver`, and the `imsg_send` / `imsg_react` / `imsg_edit` tools) are dropped too: returned GUIDs are tracked (`sentGuidCacheSize`, default 1,000; `0` = unbounded), and each send also arms a one-shot fingerprint before dispatch (normalized text, file basename, tapback or edit target) that matches your own echo in any chat format, even before imsg answers or when it returns no GUID. Unmatched fingerprints expire after `echoTtlMs` (default 120,000; `0` = never).
- `inboundServices` (default `[]` = every service) admits only rows whose `service` matches, case-insensitively. For example, `["iMessage"]` drops SMS, which is easier to spoof. Rows without a `service` are dropped once the list is non-empty.

## Basic mode vs IMCore bridge

| Works in basic mode (SIP on) | Needs the bridge (`imsg launch`, SIP off) |
| --- | --- |
| Watching new messages, history, search, chat list | Threaded replies, effects, subjects (`send.rich`) |
| Text and file sends (`send`) | Reply-threaded or audio attachments (`send.attachment`) |
| | Tapbacks, edit, unsend, typing, read receipts |

The adapter reads `status` at connect time and degrades on its own. When the bridge is off, replies, effects and subjects are dropped and the message goes out as a plain `send`. Typing indicators and read receipts are skipped. The `imsg_react` / `imsg_read` / `imsg_edit` / `imsg_unsend` tools fail with a clear "run `imsg launch`" error. SMS targets never use the bridge.

**Delivery safety.** If a bridge send was rejected before it started (`disposition: "not_started"`, `retry_safe: true`), the adapter falls back to a plain `send`. If a send may have gone out (`-32001`, `may_have_completed`, `still_in_flight`, a timeout, or imsg exiting mid-send), it is **never** retried or downgraded. The adapter throws `IMessagePostUncertainError` (`outcomeUnknown: true`) and records the outbound intent as `unknown`. If a delivery was rejected before anything was posted, the error carries `definiteNotDelivered: true`, so the host can retry it. A `-32004` error means imsg's mutation lane is still busy with an earlier send, and the adapter logs a warning saying so.

## Turns and replies

Each accepted message is committed with `host.commitIngress` (key `imessage:<accountId>:<guid | rowid:N>`) before dispatch, so replays dedupe. On `start()`, the adapter resumes queued ingress for its `accountId` from `listPendingIngress`. Turns run one at a time per session. On SDK 1.15+ hosts, the host's durable outbox owns each reply and sends it through `deliver`; on older hosts the adapter posts the reply itself. Session keys are `imessage:dm:<chat>` and `imessage:group:<chat>`, where `<chat>` is the chat GUID.

- `replyToMode` (default `first`): `first` threads the first chunk of a reply to the inbound message, `all` threads every chunk, and `off` never threads. Precedence: chat rule, then `chats["*"]`, then `replyToModeByChatType.{direct,group}`, then `replyToMode`.
- `maxMessageChars` (default 4,000; `0` = no splitting) splits long replies at newlines, then sentence ends, then spaces. It never splits an emoji.
- `typingIndicators` (default `true`) shows a typing bubble while a turn runs, refreshed every `typingRefreshMs` (default 8,000; `0` = no refresh). `sendReadReceipts` (default `false`) marks accepted chats read. Both are best-effort and never fail a turn.
- Attachments arrive as `InboundAttachment`s (the converted path when imsg converted one) with an `[Attached file: …]` note in the prompt. Images whose MIME type is in `inlineImageMimeTypes` (default JPEG, PNG, GIF, WebP; `["*"]` = every `image/*`; `[]` = never) and up to `maxImageBytes` (default 20 MiB; `0` = unlimited) are also passed to the model inline. Other images, such as HEIC with `convertAttachments: false`, stay attachments only, because model APIs reject them. Set `includeAttachments` / `convertAttachments` to control what imsg includes in its watch output.
- `initialHistoryLimit` (default `0` = off) adds up to that many earlier text messages from a single `messages.history` page to the first turn of a new session. Tapbacks and empty rows in that page are skipped.
- `labelSenders` (default `true`) prefixes group prompts with `From: Name (handle)`.

## Connection

The adapter keeps one `imsg rpc` child. Responses are matched to requests by id, so they can arrive in any order. `rpcTimeoutMs` (default 30,000) covers reads and control calls. `sendTimeoutMs` (default 180,000) covers sends and mutations. `0` disables either timeout.

If the child exits unexpectedly, the adapter reconnects with jittered exponential backoff. `reconnectMinMs` defaults to 1,000 and `reconnectMaxMs` to 30,000; `0` for the max means uncapped. Backoff resets only after the new child stays up for `max(reconnectMinMs, 5s)`, so a child that dies right after its handshake keeps backing off. Reconnects resume from the highest new-row ROWID seen; `watch.overflow` resumes from `resume_after_rowid`. Both stop before the earliest pending or failed commit so it can be replayed. Edits and unsends never move this cursor. While imsg is reconnecting or reloading, sends wait up to `reconnectWaitMs` (default 5,000; `0` = don't wait) for it to come back. Sends that may already have gone out are still never retried.

The watch cursor survives restarts. It is written atomically to `<stateDir>/imessage-cursor-<hash>.json`, keyed by `accountId` and `dbPath`, and advances only once a new row has been committed (or dropped), never past a row still in progress. On the very first start it is seeded from the newest stored message (`chats.list` + `messages.history`), so even a crash before the first message resumes without a gap. If seeding fails, the watch starts at the live tail.

`watch.subscribe` receives `debounceMs` (default 500; `0` = off) and `watchBufferLimit` (default 256, range 1–4096 as imsg requires). Stopping during startup cancels the start and kills the imsg child. Otherwise, the adapter first unsubscribes so no new turns start, then waits up to `stopDrainTimeoutMs` (default 15,000; `0` = wait indefinitely) for in-flight turns to reply. Then it closes stdin so imsg can finish draining. It waits `shutdownTimeoutMs` (default 2,000; `0` = wait indefinitely) before sending SIGTERM, then the same again before SIGKILL.

`onConfigReload` applies policy, pattern, reply and timeout changes immediately. Changes to `cliPath`, `dbPath`, `accountId` or any watch option restart the child. The cursor follows the `accountId` + `dbPath` key, and replies in flight wait for the new child (`reconnectWaitMs`). If the restart fails, the previous config and connection are restored.

## Signal Bus

When the host exposes `host.signals`, the adapter emits these signals (source `ooda-imsg`):

- `imessage.connected`, `imessage.disconnected`, `imessage.reconnected`
- `message.reaction` for tapbacks. Set `dispatchReactions: true` to also run a turn for each one (default `false`).
- `message.edited` and `message.unsent`. These carry a pointer to the message, not its text.
- `message.ambient` for messages that did not start a turn. Off by default. Enable it with `observeAmbient: { enabled: true, chats: [...] }`; an empty `chats` list means every chat of `chatTypes` (default `["group"]`; add `"direct"` to observe DMs). `includeFromMe: true` (default `false`) also covers your own messages. `storeText: true` includes the message text.

Signal failures are logged and never affect message handling.

## Delivery and tools

`deliver(target, text, { native })` accepts these targets: a phone or email (optionally prefixed `imessage:`, `sms:` or `auto:`), `chat_guid:…`, `chat_identifier:…`, `chat_id:N` / `chat:N`, or a bare chat GUID. A selector must arrive as one `channelId`: a bare `chat_id` / `chat_guid` / `chat_identifier` (e.g. `chat_id:2` split into channel `chat_id` and thread `2`) is rejected, never sent as a handle. `native` can include `{ file, replyTo, replyToEveryChunk, effect, subject, service, audio }`. Every call sends exactly one chat selector, because imsg rejects unknown or conflicting params with `-32602`. `service` (default `auto`) and `region` (default `US`) are passed only with handle targets. Set `allowSmsFallback: false` to send `auto` handles as `imessage`. SMS handles and `SMS;…` / `RCS;…` chat GUIDs always use plain `send`, never the bridge. A repeated `deliver` with an already committed `operationId` returns the cached `messageId` without posting again; after a partial failure, only the chunks that never committed are sent. This also holds across restarts, because each chunk is checked against the host's persisted intents (`<operationId>:<index>`). `deliver` throws `IMessagePostUncertainError` instead of posting if a chunk is recorded as `in_flight` or `unknown`, or if it was posted from a different split of the text (for example, `maxMessageChars` changed between attempts). The split is recorded as a `failed` intent named `<operationId>:imessage-plan`, which posts nothing. Overlapping calls with the same `operationId` run one at a time. A host-owned reply carries `native.scope`, and `deliver` refuses to send it after an account or database switch. Outbound intents (`in_flight` → `committed` / `failed` / `unknown`) are recorded when the host's delivery intent or the target maps to a known session, and always for tool sends.

| Tool | Read-only | Notes |
| --- | --- | --- |
| `imsg_status` | ✓ | Preflight: platform, binary, chat.db, bridge, methods, capabilities, warnings |
| `imsg_chats` | ✓ | `limit`, `unreadOnly` |
| `imsg_history` | ✓ | Chat history (`limit`, `participants`, `start`, `end`, `attachments`), or `query`/`match` search |
| `imsg_group` | ✓ | `chats.get` → `chats.list` → `imsg group --chat-id N --json` |
| `imsg_send` | | `text`, `file` (workspace-relative), `replyTo`, `effect`, `subject`, `service`, `audio` |
| `imsg_react` | | Tapback `kind` (love/like/dislike/laugh/emphasize/question) or `emoji`, `remove`, `partIndex`; bridge only |
| `imsg_read` | | Mark read; bridge only |
| `imsg_edit` / `imsg_unsend` | | `messageGuid`, `text`, `partIndex`; bridge only |

Tools default to the current iMessage chat (an empty `chatId` counts as omitted). `toolScope` (default `all`, like `ooda-slack`, since OODA core gates tools by trust tier) can be set to `current` to restrict them to the active conversation's chat: other targets are rejected, search is scoped to it, and `imsg_chats` is disabled. `imsg_react` defaults to the inbound message only when no explicit target is given. Otherwise `messageGuid` is required, and a GUID-targeted tapback is never silently downgraded.

`accountId` defaults to `default`. Give each Messages account a distinct label to keep ingress dedupe separate.
