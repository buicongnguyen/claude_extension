/** Credential mutations use fresh synthetic backends, never a real Keychain. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

const fixture = vi.hoisted(() => {
  const f = require("fs") as typeof import("fs");
  const p = require("path") as typeof import("path");
  const o = require("os") as typeof import("os");
  const home = f.mkdtempSync(p.join(o.tmpdir(), "manager-keychain-mutations-"));
  return { home, claude: p.join(home, ".claude"), vault: p.join(home, "vault"), json: p.join(home, ".claude.json") };
});
const security = vi.hoisted(() => vi.fn());
vi.mock("os", async (original) => ({
  ...(await original<typeof import("os")>()),
  homedir: () => fixture.home,
  userInfo: () => ({ username: "synthetic-user" }),
}));
vi.mock("../../../core/config", async (original) => ({
  ...(await original<typeof import("../../../core/config")>()),
  CLAUDE_ENV: {},
  CLAUDE_DIR: fixture.claude,
  SECURE_STORAGE_DIR: fixture.claude,
  CLAUDE_JSON_FILE: fixture.json,
}));
vi.mock("fs", async (original) => ({ ...(await original<typeof import("fs")>()) }));
vi.mock("child_process", () => ({ execFileSync: (...args: unknown[]) => security(...args) }));

import { closeProfileVault, initializeProfileVault } from "../profileVault";
import { readAccountSnapshot } from "../accountSnapshot";
import { readCredentials, KEYCHAIN_SERVICE } from "../credentials";
import { clearClaudeJsonCache } from "../../../core/claudeJsonCache";
import { saveProfile, switchProfile, findInterruptedSwitch } from "../profiles";
import { switchProfileWithConfirmation } from "../../sessions/profileActions";

const originalPlatform = process.platform;
const config = fixture.json;
const credentialFile = path.join(fixture.claude, ".credentials.json");
/** The switch's crash journal (upstream engine). */
const journal = `${config}.claude-manager-switch.bak`;
let keychainRaw: string;
let denyRead: boolean;
const tokens = (account: string, generation = "old") => JSON.stringify({ claudeAiOauth: {
  accessToken: `synthetic-access-${account}-${generation}`,
  refreshToken: `synthetic-refresh-${account}-${generation}`,
} });
function backdate(file: string, msAgo: number) {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(file, when, when);
}
function login(account: string) {
  fs.writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: account,
    emailAddress: `${account}@example.test` }, userID: "synthetic-device", projects: { preserved: true } }));
  // Written well before any token change the test makes next.
  backdate(config, 5_000);
  keychainRaw = tokens(account);
  clearClaudeJsonCache();
}
/** Claude Code rewrites ~/.claude.json after the token change: it vouches for the tokens. */
function identityRewritten() {
  const later = new Date(Date.now() + 1_000);
  fs.utimesSync(config, later, later);
  clearClaudeJsonCache();
}
function snapshot(slug: string) { return readAccountSnapshot(path.join(fixture.vault, slug)); }
function seedAccounts() {
  login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
  login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
}

beforeEach(async () => {
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  fs.mkdirSync(fixture.claude, { recursive: true });
  keychainRaw = ""; denyRead = false;
  security.mockReset();
  security.mockImplementation((_binary: string, args: string[]) => {
    if (args[0] === "find-generic-password") {
      const service = args[args.indexOf("-s") + 1];
      if (denyRead) throw Object.assign(Error("Synthetic denied read"), { status: 51 });
      if (!keychainRaw || service !== KEYCHAIN_SERVICE) {
        throw Object.assign(Error("Synthetic absent item"), { status: 44 });
      }
      return keychainRaw;
    }
    if (args[0] === "add-generic-password") {
      keychainRaw = args[args.indexOf("-w") + 1];
      // Reads could succeed after an authorized write; mutation must still
      // refuse to overwrite an unknown outgoing login in the first place.
      denyRead = false;
      return "";
    }
    if (args[0] === "delete-generic-password") { keychainRaw = ""; return ""; }
    throw Error("Unexpected synthetic Keychain operation");
  });
  clearClaudeJsonCache();
  const secrets = new Map<string, string>();
  await initializeProfileVault({ get: async (name) => secrets.get(name),
    store: async (name, value) => { secrets.set(name, value); } }, fixture.vault);
});
afterEach(() => {
  closeProfileVault();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  if (!path.basename(fixture.home).startsWith("manager-keychain-mutations-")) throw Error("Unsafe test cleanup");
  fs.rmSync(fixture.home, { recursive: true, force: true });
});

describe("fresh reads under account mutation locks", () => {
  it("preserves a refresh completed after the UI cached the outgoing Keychain login", () => {
    seedAccounts(); login("alice"); readCredentials();
    const rotated = JSON.parse(tokens("alice"));
    rotated.claudeAiOauth.refreshToken = "synthetic-fresh-refresh-alice";
    keychainRaw = JSON.stringify(rotated);
    // Read fresh, the refresh is seen; seconds old, so the switch waits.
    expect(switchProfile("account-2")).toMatchObject({ ok: false, error: "identity-settling" });
    expect(keychainRaw).toBe(JSON.stringify(rotated));
    identityRewritten();
    expect(switchProfile("account-2").ok).toBe(true);
    expect(snapshot("account-1").credsRaw).toBe(JSON.stringify(rotated));
    expect(JSON.parse(keychainRaw)).toEqual(JSON.parse(tokens("bob")));
    expect(switchProfile("account-1").ok).toBe(true);
    expect(JSON.parse(keychainRaw)).toEqual(rotated);
  });

  it("never asks, and never files two changed opaque tokens hidden by a prior UI read until their owner is certain", async () => {
    seedAccounts(); login("alice"); readCredentials();
    keychainRaw = tokens("alice", "rotated");
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    expect(await switchProfileWithConfirmation("account-2")).toMatchObject({ ok: false, error: "identity-settling" });
    expect(warning).not.toHaveBeenCalled();
    expect(keychainRaw).toBe(tokens("alice", "rotated"));
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice"));
    identityRewritten();
    expect((await switchProfileWithConfirmation("account-2")).ok).toBe(true);
    expect(warning).not.toHaveBeenCalled();
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice", "rotated"));
  });

  it("does not replace a denied current login or create a switch journal", () => {
    seedAccounts(); readCredentials();
    keychainRaw = tokens("bob", "rotated"); denyRead = true;
    const beforeConfig = fs.readFileSync(config, "utf8");
    const beforeSnapshot = snapshot("account-2");
    security.mockClear();
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "keychain-unavailable" });
    expect(keychainRaw).toBe(tokens("bob", "rotated"));
    expect(fs.readFileSync(config, "utf8")).toBe(beforeConfig);
    expect(snapshot("account-2")).toEqual(beforeSnapshot);
    expect(fs.existsSync(journal)).toBe(false);
    expect(security.mock.calls.every((call) => call[1][0] === "find-generic-password")).toBe(true);
  });

  it("switches the Keychain login and leaves an unreadable leftover credentials file alone", () => {
    seedAccounts();
    fs.writeFileSync(credentialFile, "{synthetic incomplete credentials");
    expect(switchProfile("account-1").ok).toBe(true);
    expect(fs.readFileSync(credentialFile, "utf8")).toBe("{synthetic incomplete credentials");
    expect(JSON.parse(fs.readFileSync(config, "utf8")).oauthAccount.accountUuid).toBe("alice");
    expect(JSON.parse(keychainRaw)).toEqual(JSON.parse(tokens("alice")));
    expect(snapshot("account-2").credsRaw).toBe(tokens("bob"));
  });
});

describe("fresh interrupted-switch verification", () => {
  /** A switch to alice that committed, but whose journal cleanup failed. */
  function leaveCommittedJournal() {
    seedAccounts();
    const remove = fs.rmSync;
    const failCleanup = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (String(file) === journal) throw Error("Synthetic interrupted journal cleanup");
      return remove(file, options);
    });
    expect(switchProfile("account-1").ok).toBe(true);
    failCleanup.mockRestore();
    expect(fs.existsSync(journal)).toBe(true);
    backdate(journal, 120_000);
  }

  it("never restores over a different live login, even when the prior cached login matches the journal", () => {
    leaveCommittedJournal(); readCredentials();
    keychainRaw = tokens("charlie");
    const beforeConfig = fs.readFileSync(config, "utf8");
    expect(findInterruptedSwitch()).toBeNull();
    expect(keychainRaw).toBe(tokens("charlie"));
    expect(fs.readFileSync(config, "utf8")).toBe(beforeConfig);
    expect(fs.existsSync(journal)).toBe(false);
  });

  it("keeps the journal on denied reads and resolves it once the Keychain is readable", () => {
    leaveCommittedJournal(); readCredentials(); denyRead = true;
    const beforeJournal = fs.readFileSync(journal, "utf8");
    const beforeConfig = fs.readFileSync(config, "utf8");
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.readFileSync(journal, "utf8")).toBe(beforeJournal);
    expect(fs.readFileSync(config, "utf8")).toBe(beforeConfig);
    expect(JSON.parse(keychainRaw)).toEqual(JSON.parse(tokens("alice")));
    denyRead = false;
    // The switch had committed: nothing to restore, the journal is cleared.
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.existsSync(journal)).toBe(false);
    expect(JSON.parse(keychainRaw)).toEqual(JSON.parse(tokens("alice")));
    expect(fs.readFileSync(config, "utf8")).toBe(beforeConfig);
  });
});
