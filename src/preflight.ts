import { errorMessage } from "@unblocklabs/ooda-sdk";
import type { IMessageConfig } from "./config.js";
import { HOMEBREW_IMSG_PATHS, IMsgRpcClient, resolveImsgBinary, supportsMethod, type SpawnImpl } from "./rpc.js";
import type { IMsgCapabilities } from "./types.js";

export const MIN_IMSG_VERSION = "0.15.9";
const SEMVER = /(\d+)\.(\d+)\.(\d+)/;

export interface IMessageCapabilityFlags {
  watch: boolean;
  send: boolean;
  sendRich: boolean;
  sendAttachment: boolean;
  tapback: boolean;
  typing: boolean;
  read: boolean;
  edit: boolean;
  unsend: boolean;
  chatsGet: boolean;
  search: boolean;
  groupManage: boolean;
}

export interface IMessagePreflightReport {
  ok: boolean;
  platform: NodeJS.Platform;
  binaryPath: string | null;
  version?: string;
  database: { ready: boolean; path?: string; error?: string; features?: Record<string, boolean> };
  bridge: { ready: boolean; version?: number; error?: string; selectors?: Record<string, boolean> };
  methods: string[];
  capabilities: IMessageCapabilityFlags;
  warnings: string[];
  error?: string;
}

export interface IMessagePreflightDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fallbackPaths?: readonly string[];
  /** Reuse a live client instead of spawning a probe. */
  client?: IMsgRpcClient;
  spawnImpl?: SpawnImpl;
}

export function capabilityFlags(caps: IMsgCapabilities | undefined): IMessageCapabilityFlags {
  const has = (method: string) => supportsMethod(caps, method);
  return {
    watch: has("watch.subscribe"), send: has("send"), sendRich: has("send.rich"), sendAttachment: has("send.attachment"),
    tapback: has("tapback"), typing: has("typing"), read: has("read"), edit: has("message.edit"), unsend: has("message.unsend"),
    chatsGet: has("chats.get"), search: has("messages.search"),
    groupManage: Boolean(caps?.bridgeReady && caps.methods.some((method) => method.startsWith("group."))),
  };
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const parse = (value: string) => (SEMVER.exec(value) ?? []).slice(1).map(Number);
  const [a, b] = [parse(version), parse(minimum)];
  if (a.length !== 3) return false;
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] > b[index];
  return true;
}

/** Checks the platform, binary, RPC handshake, chat.db access and IMCore bridge. Never sends or reads messages. */
export async function runIMessagePreflight(cfg: IMessageConfig, deps: IMessagePreflightDeps = {}): Promise<IMessagePreflightReport> {
  const platform = deps.platform ?? process.platform;
  const warnings: string[] = [];
  if (platform !== "darwin") {
    warnings.push(`imsg needs the Mac signed in to Messages (platform is ${platform}); point cliPath at an SSH wrapper that runs imsg there.`);
  }
  const binaryPath = deps.client ? cfg.cliPath : resolveImsgBinary(cfg.cliPath, deps.env, deps.fallbackPaths ?? HOMEBREW_IMSG_PATHS);
  let caps: IMsgCapabilities | undefined;
  let error: string | undefined;
  if (!binaryPath) {
    error = `imsg binary not found (cliPath: ${cfg.cliPath})`;
    warnings.push("Install imsg (brew install steipete/tap/imsg) or set cliPath to its absolute path.");
  } else {
    const client = deps.client ?? new IMsgRpcClient({
      cliPath: binaryPath, dbPath: cfg.dbPath, timeoutMs: cfg.rpcTimeoutMs, shutdownTimeoutMs: cfg.shutdownTimeoutMs,
      env: deps.env, spawnImpl: deps.spawnImpl,
    });
    try {
      caps = deps.client ? await client.refreshCapabilities() : await client.start();
    } catch (cause) {
      error = errorMessage(cause);
      warnings.push("imsg rpc did not answer initialize/status; run `imsg rpc --help` to confirm the build supports RPC.");
    } finally {
      if (!deps.client) await client.stop().catch(() => {});
    }
  }
  if (caps) {
    if (!caps.version) {
      warnings.push(`imsg did not report its version; confirm it is ${MIN_IMSG_VERSION} or newer (imsg --version).`);
    } else if (!SEMVER.test(caps.version)) {
      warnings.push(`Could not parse imsg version "${caps.version}"; confirm it is ${MIN_IMSG_VERSION} or newer (imsg --version).`);
    } else if (!versionAtLeast(caps.version, MIN_IMSG_VERSION)) {
      // Older builds reject this plugin's strict RPC params (-32602) and lack bridge dispositions.
      error = `imsg ${caps.version} is older than the required ${MIN_IMSG_VERSION}`;
      warnings.push(`Upgrade imsg to ${MIN_IMSG_VERSION} or newer (brew upgrade steipete/tap/imsg), then restart OODA.`);
    }
    if (!caps.databaseReady) {
      warnings.push(`imsg cannot read chat.db${caps.databaseError ? ` (${caps.databaseError})` : ""}. Grant Full Disk Access to the process that runs OODA and imsg, then restart it.`);
    }
    if (!caps.bridgeReady) {
      warnings.push("IMCore bridge is off: basic mode (text/file send, watch, history) is active. Threaded replies, tapbacks, effects, edit/unsend, typing and read receipts need `imsg launch` (SIP must be disabled).");
    }
  }
  if (cfg.groupPolicy !== "disabled" && cfg.requireMention && !cfg.mentionPatterns.length) {
    warnings.push("Groups require a mention but mentionPatterns is empty, so no group message will start a turn. Add mentionPatterns or set requireMention: false.");
  }
  return {
    ok: platform === "darwin" && Boolean(binaryPath) && Boolean(caps?.databaseReady) && !error,
    platform,
    binaryPath,
    version: caps?.version || undefined,
    database: { ready: caps?.databaseReady ?? false, path: caps?.databasePath, error: caps?.databaseError, features: caps?.databaseFeatures },
    bridge: { ready: caps?.bridgeReady ?? false, version: caps?.bridgeVersion, error: caps?.bridgeError, selectors: caps?.selectors },
    methods: caps?.methods ?? [],
    capabilities: capabilityFlags(caps),
    warnings,
    ...(error && { error }),
  };
}
