/** Wire shapes for `imsg rpc` (>= 0.15.9). Every field is optional unless imsg always sends it. */

export type IMsgDisposition = "not_started" | "may_have_completed" | "still_in_flight";

export interface IMsgRpcErrorData {
  disposition?: IMsgDisposition;
  retry_safe?: boolean;
  transport?: string;
  operation?: string;
  detail?: string;
  [key: string]: unknown;
}

export interface IMsgAttachment {
  filename?: string;
  transfer_name?: string;
  original_path?: string;
  converted_path?: string;
  mime_type?: string;
  converted_mime_type?: string;
  uti?: string;
  total_bytes?: number;
  is_sticker?: boolean;
  missing?: boolean;
}

export interface IMsgReaction {
  type?: string;
  emoji?: string;
  sender?: string;
  is_from_me?: boolean;
  created_at?: string;
}

export interface IMsgPoll {
  question?: string;
  options?: Array<{ id?: string; text?: string; votes?: number }>;
}

export interface IMsgMessage {
  /** chat.db ROWID — the watch cursor. */
  id?: number;
  guid?: string;
  /** Watch update kind. Absent means a new row. */
  type?: "new" | "edited" | "unsent" | (string & {});
  chat_id?: number;
  chat_guid?: string;
  chat_identifier?: string;
  chat_name?: string;
  participants?: string[];
  is_group?: boolean;
  sender?: string;
  sender_name?: string;
  destination_caller_id?: string;
  is_from_me?: boolean;
  text?: string;
  subject?: string;
  service?: string;
  created_at?: string;
  edited_at?: string;
  reply_to_guid?: string;
  reply_to_text?: string;
  reply_to_sender?: string;
  is_reaction?: boolean;
  is_tapback?: boolean;
  reaction_type?: string;
  reaction_emoji?: string;
  is_reaction_add?: boolean;
  reacted_to_guid?: string;
  reactions?: IMsgReaction[];
  attachments?: IMsgAttachment[];
  poll?: IMsgPoll;
  balloon_bundle_id?: string;
}

export interface IMsgChat {
  id: number;
  guid?: string;
  identifier?: string;
  name?: string;
  service?: string;
  participants?: string[];
  is_group?: boolean;
  unread_count?: number;
  last_message_at?: string;
}

export interface IMsgStatus {
  version?: string;
  database?: { ready?: boolean; path?: string; error?: string; features?: Record<string, boolean> };
  bridge?: { ready?: boolean; version?: number; error?: string; selectors?: Record<string, boolean> };
  methods?: string[];
  /** Older spellings of `methods`. */
  supported_methods?: string[];
  rpc_methods?: string[];
  selectors?: Record<string, boolean>;
  advanced_features?: boolean;
}

export interface IMsgSendResult {
  ok?: boolean;
  guid?: string;
  message_id?: number;
  service?: string;
  transport?: string;
}

/** `status` normalized across imsg versions. `methods: []` means the build predates the method list. */
export interface IMsgCapabilities {
  version: string;
  databaseReady: boolean;
  databasePath?: string;
  databaseError?: string;
  databaseFeatures?: Record<string, boolean>;
  bridgeReady: boolean;
  bridgeVersion?: number;
  bridgeError?: string;
  methods: string[];
  selectors: Record<string, boolean>;
  raw: IMsgStatus;
}

export interface IMsgWatchNotification {
  subscription?: number;
  type?: string;
  message: IMsgMessage;
}
