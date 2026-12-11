import { readFileSync } from "node:fs";
import { defineOodaPlugin, type OodaHostContext, type OodaPluginManifest } from "@unblocklabs/ooda-sdk";
import { IMessageAdapter } from "./adapter.js";
import type { IMessagePreflightReport } from "./preflight.js";
import { createIMessageTools } from "./tools.js";

type IMessageCapabilityHost = Omit<OodaHostContext, "registerCapability"> & {
  registerCapability?(name: "imessage.preflight", capability: () => Promise<IMessagePreflightReport>): void;
};

const manifest = JSON.parse(readFileSync(new URL("../ooda.plugin.json", import.meta.url), "utf8")) as OodaPluginManifest;

export default defineOodaPlugin({
  manifest,
  register(api) {
    const host: IMessageCapabilityHost = api.host;
    const medium = new IMessageAdapter(api.host);
    api.registerMedium(medium);
    host.registerCapability?.("imessage.preflight", () => medium.preflight());
    for (const tool of createIMessageTools(medium)) api.registerTool(tool);
  },
});

export { IMessageAdapter } from "./adapter.js";
export { classifyIMessageEvent, imessageSessionKey, matchesMentionPatterns, routeIMessageEvent } from "./classify.js";
export { normalizeIMessageConfig, type ChatRule, type IMessageConfig, type Policy, type ReplyToMode } from "./config.js";
export { IMessagePostUncertainError, splitMessageText } from "./outbound.js";
export { runIMessagePreflight, type IMessagePreflightReport } from "./preflight.js";
export { IMsgRpcClient, IMsgRpcError, resolveImsgBinary } from "./rpc.js";
export { allowlistMatches, buildChatSelectorParams, normalizeHandle, parseIMessageTarget, type IMessageTarget } from "./targets.js";
export { createIMessageTools } from "./tools.js";
export type * from "./types.js";
