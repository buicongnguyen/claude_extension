/**
 * Bug 1: a snapshot saved before Claude wrote `oauthAccount` must never leave
 * the outgoing account's identity beside the restored tokens, and a slot
 * without any account identity must never claim another account's tokens
 * through the device-stable `userID`. All accounts are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

const fixture = vi.hoisted(() => {
  const fileSystem = require("fs") as typeof import("fs");
  const paths = require("path") as typeof import("path");
  const os = require("os") as typeof import("os");
  const home = fileSystem.mkdtempSync(paths.join(os.tmpdir(), "manager-no-identity-"));
  return { home, claude: paths.join(home, ".claude"), vault: paths.join(home, "vault"), json: paths.join(home, ".claude.json") };
});
vi.mock("os", async (original) => ({ ...(await original<typeof import("os")>()), homedir: () => fixture.home }));
vi.mock("../../../core/config", async (original) => ({
  ...(await original<typeof import("../../../core/config")>()),
  CLAUDE_DIR: fixture.claude,
  SECURE_STORAGE_DIR: fixture.claude,
  CLAUDE_JSON_FILE: fixture.json,
}));

import { closeProfileVault, initializeProfileVault } from "../profileVault";
import { clearClaudeJsonCache } from "../../../core/claudeJsonCache";
import { readAccountSnapshot, writeAccountSnapshot } from "../accountSnapshot";
import { getActiveProfileSlug, listProfiles, saveProfile, switchProfile, syncActiveProfile } from "../profiles";

const originalPlatform = process.platform;
const configFile = fixture.json;
const credentialsFile = path.join(fixture.claude, ".credentials.json");
const DEVICE = "synthetic-device";
function tokens(account: string) {
  return JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-oat01-${account}`, refreshToken: `sk-ant-ort01-${account}`, expiresAt: 1_900_000_000_000 } });
}
function login(account: string) {
  fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { accountUuid: account, emailAddress: `${account}@example.test` },
    userID: DEVICE, projects: { preserved: true } }));
  fs.writeFileSync(credentialsFile, tokens(account));
  clearClaudeJsonCache();
}
function backdate(file: string, msAgo: number) {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(file, when, when);
}
/** A slot saved by an older version before Claude wrote the account identity. */
function writeIdentitylessSlot(slug: string, account: string) {
  const directory = path.join(fixture.vault, slug);
  fs.mkdirSync(directory, { recursive: true });
  writeAccountSnapshot(directory, { version: 2, claudeJsonRaw: JSON.stringify({ userID: DEVICE }),
    credsRaw: tokens(account), label: slug, savedAt: new Date().toISOString() });
}
function liveConfig() { return JSON.parse(fs.readFileSync(configFile, "utf8")); }

beforeEach(async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  fs.mkdirSync(fixture.claude, { recursive: true });
  clearClaudeJsonCache();
  const secrets = new Map<string, string>();
  await initializeProfileVault({ get: async (name) => secrets.get(name),
    store: async (name, raw) => { secrets.set(name, raw); } }, fixture.vault);
});
afterEach(() => {
  closeProfileVault();
  clearClaudeJsonCache();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  if (!path.basename(fixture.home).startsWith("manager-no-identity-")) throw Error("Unsafe test cleanup");
  fs.rmSync(fixture.home, { recursive: true, force: true });
});

describe("snapshot without an account identity", () => {
  it("switching to it removes the outgoing account's identity instead of keeping it", () => {
    login("alice"); expect(saveProfile("Alice").ok).toBe(true);
    writeIdentitylessSlot("old", "bob");
    expect(switchProfile("old").ok).toBe(true);
    const config = liveConfig();
    expect(config.oauthAccount).toBeUndefined();
    expect(config.userID).toBe(DEVICE);
    expect(config.projects).toEqual({ preserved: true });
    expect(fs.readFileSync(credentialsFile, "utf8")).toBe(tokens("bob"));
    // The restored tokens are recognised by their bytes, not as Alice.
    expect(getActiveProfileSlug()).toBe("old");
  });

  it("never files the restored account's refreshed tokens under the outgoing account's slot", () => {
    login("alice"); expect(saveProfile("Alice").ok).toBe(true);
    const alice = readAccountSnapshot(path.join(fixture.vault, "alice")).credsRaw;
    writeIdentitylessSlot("old", "bob");
    expect(switchProfile("old").ok).toBe(true);
    // Bob's tokens refresh; the config carries no account identity at all.
    fs.writeFileSync(credentialsFile, JSON.stringify({ claudeAiOauth: {
      accessToken: "sk-ant-oat01-bob-2", refreshToken: "sk-ant-ort01-bob-2", expiresAt: 1_900_000_100_000 } }));
    backdate(configFile, 120_000); backdate(credentialsFile, 60_000);
    expect(getActiveProfileSlug()).toBeNull();
    expect(syncActiveProfile()).toEqual({ kind: "none" });
    expect(readAccountSnapshot(path.join(fixture.vault, "alice")).credsRaw).toBe(alice);
  });

  it("switching back from it restores the saved account's own identity", () => {
    login("alice"); expect(saveProfile("Alice").ok).toBe(true);
    writeIdentitylessSlot("old", "bob");
    expect(switchProfile("old").ok).toBe(true);
    expect(switchProfile("alice").ok).toBe(true);
    expect(liveConfig().oauthAccount).toEqual({ accountUuid: "alice", emailAddress: "alice@example.test" });
    expect(fs.readFileSync(credentialsFile, "utf8")).toBe(tokens("alice"));
  });
});

describe("saving a login without an account identity", () => {
  it("refuses with identity-incomplete and writes nothing", () => {
    fs.writeFileSync(configFile, JSON.stringify({ userID: DEVICE, projects: {} }));
    fs.writeFileSync(credentialsFile, tokens("bob"));
    clearClaudeJsonCache();
    const result = saveProfile("Bob");
    expect(result).toMatchObject({ ok: false, error: "identity-incomplete" });
    expect(listProfiles()).toEqual([]);
    expect(fs.readdirSync(fixture.vault)).toEqual([]);
  });

  it("accepts a login whose identity has only an email", () => {
    fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { emailAddress: "carol@example.test" }, userID: DEVICE }));
    fs.writeFileSync(credentialsFile, tokens("carol"));
    clearClaudeJsonCache();
    expect(saveProfile("Carol").ok).toBe(true);
  });
});

describe("device-stable userID matching", () => {
  it("a slot without account UUID and email never matches another login by userID", () => {
    writeIdentitylessSlot("old", "bob");
    // Carol is signed in on the same machine, never saved: same userID, new tokens.
    fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { accountUuid: "carol", emailAddress: "carol@example.test" }, userID: DEVICE }));
    fs.writeFileSync(credentialsFile, tokens("carol"));
    clearClaudeJsonCache();
    backdate(configFile, 120_000); backdate(credentialsFile, 60_000);
    const before = readAccountSnapshot(path.join(fixture.vault, "old")).credsRaw;
    expect(getActiveProfileSlug()).toBeNull();
    expect(syncActiveProfile()).toEqual({ kind: "none" });
    expect(switchProfile("old")).toMatchObject({ ok: false, error: "unsaved-active-account" });
    expect(readAccountSnapshot(path.join(fixture.vault, "old")).credsRaw).toBe(before);
  });

  it("userID matches a legacy slot only together with the same email", () => {
    const directory = path.join(fixture.vault, "legacy");
    fs.mkdirSync(directory, { recursive: true });
    writeAccountSnapshot(directory, { version: 2, claudeJsonRaw: JSON.stringify({ oauthAccount: { emailAddress: "dave@example.test" }, userID: DEVICE }),
      credsRaw: tokens("dave"), label: "Dave", savedAt: new Date().toISOString() });
    // Another email on the same device: no match.
    fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { emailAddress: "erin@example.test" }, userID: DEVICE }));
    fs.writeFileSync(credentialsFile, tokens("erin"));
    clearClaudeJsonCache();
    expect(getActiveProfileSlug()).toBeNull();
    // Dave's own refreshed login: matches.
    fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { emailAddress: "DAVE@example.test" }, userID: DEVICE }));
    fs.writeFileSync(credentialsFile, tokens("dave-2"));
    clearClaudeJsonCache();
    expect(getActiveProfileSlug()).toBe("legacy");
  });
});
