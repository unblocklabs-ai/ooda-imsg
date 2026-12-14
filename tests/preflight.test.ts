import assert from "node:assert/strict";
import test from "node:test";
import { normalizeIMessageConfig, runIMessagePreflight } from "@unblocklabs/ooda-imsg";
import { versionAtLeast } from "../dist/preflight.js";
import { FAKE_IMSG, fakeImsg } from "./helpers.ts";

const cfg = (raw: Record<string, unknown> = {}) => normalizeIMessageConfig({ cliPath: FAKE_IMSG, requireMention: false, ...raw });

test("bridge on: ok with full capabilities and no warnings", async (t) => {
  const fake = fakeImsg(t);
  const report = await runIMessagePreflight(cfg({ dbPath: "/tmp/alt.db" }), { platform: "darwin" });
  assert.equal(report.ok, true);
  assert.equal(report.binaryPath, FAKE_IMSG);
  assert.equal(report.version, "0.15.9");
  assert.equal(report.database.ready, true);
  assert.equal(report.bridge.ready, true);
  assert.equal(report.bridge.selectors?.editMessage, true);
  assert.ok(report.capabilities.sendRich && report.capabilities.tapback && report.capabilities.typing);
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(fake.spawns()[0].argv, ["rpc", "--db", "/tmp/alt.db"]);
  assert.deepEqual(fake.calls().map((call) => call.method), ["initialize", "status"], "preflight never reads or sends messages");
});

test("bridge off: still ok in basic mode, with actionable guidance", async (t) => {
  fakeImsg(t, { bridge: false });
  const report = await runIMessagePreflight(cfg(), { platform: "darwin" });
  assert.equal(report.ok, true);
  assert.equal(report.bridge.ready, false);
  assert.equal(report.bridge.error, "bridge not launched");
  assert.deepEqual(report.capabilities, {
    watch: true, send: true, sendRich: false, sendAttachment: false, tapback: false, typing: false, read: false,
    edit: false, unsend: false, chatsGet: true, search: true, groupManage: false,
  });
  assert.ok(report.warnings.some((warning) => /basic mode/.test(warning) && /imsg launch/.test(warning)));
});

test("chat.db unreadable: not ok, with Full Disk Access guidance", async (t) => {
  fakeImsg(t, { database: false });
  const report = await runIMessagePreflight(cfg(), { platform: "darwin" });
  assert.equal(report.ok, false);
  assert.equal(report.database.ready, false);
  assert.match(String(report.database.error), /Full Disk Access/);
  assert.ok(report.warnings.some((warning) => /Grant Full Disk Access/.test(warning)));
});

test("missing binary, failed handshake, old version, non-macOS and mention config are reported", async (t) => {
  fakeImsg(t, { version: "0.14.2", methods: [] });
  const missing = await runIMessagePreflight(cfg({ cliPath: "/nonexistent/imsg" }), { platform: "darwin" });
  assert.equal(missing.ok, false);
  assert.equal(missing.binaryPath, null);
  assert.match(String(missing.error), /not found/);
  assert.ok(missing.warnings.some((warning) => /brew install/.test(warning)));

  const bare = await runIMessagePreflight(cfg({ cliPath: "imsg" }), { platform: "darwin", env: { PATH: "/nonexistent" }, fallbackPaths: [] });
  assert.equal(bare.binaryPath, null);

  const old = await runIMessagePreflight(cfg({ groupPolicy: "open", requireMention: true }), { platform: "linux" });
  assert.equal(old.ok, false, "imsg must run on the Messages Mac");
  assert.ok(old.warnings.some((warning) => /platform is linux/.test(warning)));
  assert.match(String(old.error), /imsg 0\.14\.2 is older than the required 0\.15\.9/);
  assert.ok(old.warnings.some((warning) => /Upgrade imsg to 0\.15\.9/.test(warning)));
  assert.ok(old.warnings.some((warning) => /mentionPatterns is empty/.test(warning)));
  assert.equal(old.capabilities.send, true, "builds without a method list get the foundational methods");
  assert.equal(old.capabilities.chatsGet, false);

  fakeImsg(t, { failSpawns: 1 });
  const crashed = await runIMessagePreflight(cfg(), { platform: "darwin" });
  assert.equal(crashed.ok, false);
  assert.match(String(crashed.error), /exited/);
  assert.ok(crashed.warnings.some((warning) => /did not answer initialize\/status/.test(warning)));
});

test("an imsg older than 0.15.9 fails preflight even when the Mac is otherwise ready", async (t) => {
  fakeImsg(t, { version: "0.15.8" });
  const report = await runIMessagePreflight(cfg(), { platform: "darwin" });
  assert.equal(report.database.ready, true);
  assert.equal(report.ok, false);
  assert.equal(report.version, "0.15.8");
  assert.equal(report.error, "imsg 0.15.8 is older than the required 0.15.9");
  assert.ok(report.warnings.some((warning) => /brew upgrade steipete\/tap\/imsg/.test(warning)));
});

test("an unparseable or missing imsg version warns instead of claiming it is too old", async (t) => {
  for (const [version, pattern] of [["dev", /Could not parse imsg version "dev"/], ["", /did not report its version/]] as const) {
    fakeImsg(t, { version });
    const report = await runIMessagePreflight(cfg(), { platform: "darwin" });
    assert.equal(report.error, undefined, version);
    assert.equal(report.ok, true, version);
    assert.ok(report.warnings.some((warning) => pattern.test(warning)), version);
    assert.ok(!report.warnings.some((warning) => /older than|Upgrade imsg/.test(warning)), version);
  }
});

test("versionAtLeast compares semantic versions", () => {
  assert.equal(versionAtLeast("0.15.9", "0.15.9"), true);
  assert.equal(versionAtLeast("v0.16.0-beta", "0.15.9"), true);
  assert.equal(versionAtLeast("0.15.10", "0.15.9"), true);
  assert.equal(versionAtLeast("0.15.8", "0.15.9"), false);
  assert.equal(versionAtLeast("1.0.0", "0.15.9"), true);
  assert.equal(versionAtLeast("unknown", "0.15.9"), false);
});
