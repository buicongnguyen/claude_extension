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
import { readCredentials, readCredentialsForWrite, KEYCHAIN_SERVICE } from "../credentials";
import { clearClaudeJsonCache } from "../../../core/claudeJsonCache";
import {
  saveProfile, switchProfile, findInterruptedSwitch, getActiveProfileSlug, liveOwnerSlug, removeProfile,
} from "../profiles";
import { switchProfileWithConfirmation, updateProfileWithConfirmation } from "../../sessions/profileActions";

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

  it("does not replace a refreshed login when the save before the switch could not read it for a moment (fork)", () => {
    // The panel saw alice signed in, then her tokens refreshed.
    seedAccounts(); login("alice"); readCredentialsForWrite();
    expect(getActiveProfileSlug()).toBe("account-1");
    keychainRaw = tokens("alice", "rotated");
    identityRewritten();
    // Only the outgoing save's reads fail (a Keychain hiccup); the switch's
    // own read under the locks then succeeds.
    const passThrough = security.getMockImplementation()!;
    security.mockImplementation((binary: string, args: string[]) => {
      if (args[0] === "find-generic-password" && new Error().stack?.includes("syncActiveProfile")) {
        throw Object.assign(Error("Synthetic busy read"), { status: 36 });
      }
      return passThrough(binary, args);
    });
    expect(switchProfile("account-2")).toMatchObject({ ok: false, error: "copy-failed" });
    expect(keychainRaw).toBe(tokens("alice", "rotated"));
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice"));
    security.mockImplementation(passThrough);
    // Once the save can read, it saves first and the switch goes ahead.
    expect(switchProfile("account-2")).toMatchObject({ ok: true });
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice", "rotated"));
    expect(JSON.parse(keychainRaw)).toEqual(JSON.parse(tokens("bob")));
  });

  it("never asks, and never files two changed opaque tokens hidden by a prior UI read until their owner is certain", async () => {
    // Once the 3 s Keychain cache has expired, the panel's read sees alice's
    // exact saved tokens, which proves the owner; it then caches them.
    seedAccounts(); login("alice"); readCredentialsForWrite();
    expect(getActiveProfileSlug()).toBe("account-1");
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

  it("asks instead of filing unseen tokens when ~/.claude.json contradicts the proven owner", async () => {
    // Bob was proven live last; then ~/.claude.json names alice (a stale
    // writer or a /login the extension never saw) beside unseen tokens.
    seedAccounts(); expect(liveOwnerSlug()).toBe("account-2");
    login("alice"); keychainRaw = tokens("someone", "unseen");
    identityRewritten();
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    expect(await switchProfileWithConfirmation("account-2")).toMatchObject({ ok: false });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Which account"), expect.anything(),
      expect.anything(), expect.anything());
    // Nothing was filed and nothing was replaced.
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice"));
    expect(snapshot("account-2").credsRaw).toBe(tokens("bob"));
    expect(keychainRaw).toBe(tokens("someone", "unseen"));
    expect(fs.existsSync(journal)).toBe(false);
  });

  it("files the unseen tokens under the slot the user names", async () => {
    seedAccounts(); login("alice"); keychainRaw = tokens("bob", "rotated");
    identityRewritten();
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(
      (async (_msg: string, _opts: unknown, ...items: string[]) => items.find((i) => i.includes("bob@"))) as never);
    expect((await switchProfileWithConfirmation("account-1")).ok).toBe(true);
    // Bob's rotated tokens went to bob's slot; alice's slot is untouched.
    expect(snapshot("account-2").credsRaw).toBe(tokens("bob", "rotated"));
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice"));
    expect(JSON.parse(keychainRaw)).toEqual(JSON.parse(tokens("alice")));
  });

  it("asks the same two-choice question from the Update button, never filing the owner's tokens under the stale name", async () => {
    // Bob was proven live; a stale Claude process renamed ~/.claude.json to
    // alice, then bob's tokens refreshed. The panel offers Update on alice.
    seedAccounts(); login("alice"); keychainRaw = tokens("bob", "rotated");
    identityRewritten();
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(
      (async (_msg: string, _opts: unknown, ...items: string[]) => items.find((i) => i.includes("bob@"))) as never);
    expect((await updateProfileWithConfirmation("account-1")).ok).toBe(true);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Which account"), expect.anything(),
      expect.anything(), expect.anything());
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice"));
    expect(snapshot("account-2").credsRaw).toBe(tokens("bob", "rotated"));
  });

  it("refuses the answer when another /login lands while the question is open", async () => {
    seedAccounts(); login("alice"); keychainRaw = tokens("alice", "unseen");
    identityRewritten();
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(
      (async (_msg: string, _opts: unknown, ...items: string[]) => {
        keychainRaw = tokens("carol"); // a terminal /login finishes meanwhile
        return items.find((i) => i.includes("alice@"));
      }) as never);
    expect(await switchProfileWithConfirmation("account-2")).toMatchObject({ ok: false, error: "stale-confirmation" });
    // Carol's tokens were filed nowhere, and both saved logins are intact.
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice"));
    expect(snapshot("account-2").credsRaw).toBe(tokens("bob"));
    expect(keychainRaw).toBe(tokens("carol"));
  });

  it("keeps the answer when Claude only rewrites other parts of ~/.claude.json meanwhile (fork)", async () => {
    seedAccounts(); login("alice"); keychainRaw = tokens("alice", "unseen");
    identityRewritten();
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(
      (async (_msg: string, _opts: unknown, ...items: string[]) => {
        // A running Claude bumps a counter; the account it names is unchanged.
        const cfg = JSON.parse(fs.readFileSync(config, "utf8"));
        cfg.numStartups = 42;
        fs.writeFileSync(config, JSON.stringify(cfg)); clearClaudeJsonCache();
        return items.find((i) => i.includes("alice@"));
      }) as never);
    expect(await switchProfileWithConfirmation("account-2")).toMatchObject({ ok: true });
    expect(snapshot("account-1").credsRaw).toBe(tokens("alice", "unseen"));
    expect(snapshot("account-2").credsRaw).toBe(tokens("bob"));
  });

  it("tells the user how to check, and which plan the current login matches", async () => {
    const withPlan = (account: string, plan: string, generation = "old") => JSON.stringify({ claudeAiOauth: {
      ...JSON.parse(tokens(account, generation)).claudeAiOauth, subscriptionType: plan,
    } });
    login("alice"); keychainRaw = withPlan("alice", "pro"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); keychainRaw = withPlan("bob", "max"); expect(saveProfile("Account 2").ok).toBe(true);
    login("alice"); keychainRaw = withPlan("alice", "pro", "unseen");
    identityRewritten();
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    await switchProfileWithConfirmation("account-2");
    const detail = (warning.mock.calls[0][1] as { detail: string }).detail;
    expect(detail).toContain("plan (pro) matches alice@example.test's saved login");
    expect(detail).toContain("run /status in Claude");
  });

  it("never follows a link planted where the owner marker lives", () => {
    const outside = path.join(fixture.home, "outside.txt");
    fs.writeFileSync(outside, "untouched");
    fs.mkdirSync(fixture.vault, { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(fixture.vault, ".live-owner"), "file");
    } catch {
      return; // creating links needs extra rights on some Windows setups
    }
    expect(liveOwnerSlug()).toBeNull();
    seedAccounts();
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched");
    expect(fs.lstatSync(path.join(fixture.vault, ".live-owner")).isSymbolicLink()).toBe(false);
    expect(liveOwnerSlug()).toBe("account-2");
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

  it("never falls back to another Keychain item when the current one exists but cannot be read", () => {
    seedAccounts();
    const writes: string[][] = [];
    security.mockImplementation((_binary: string, args: string[]) => {
      if (args[0] === "find-generic-password") {
        if (args[args.indexOf("-s") + 1] === KEYCHAIN_SERVICE) {
          throw Object.assign(Error("Synthetic denied read"), { status: 51 });
        }
        return tokens("alice"); // a legacy item the CLI no longer reads
      }
      writes.push(args);
      return "";
    });
    readCredentialsForWrite();
    expect(readCredentials()).toBeNull();
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "keychain-unavailable" });
    expect(writes).toEqual([]);
  });

  it("records the proven owner of the live login and forgets it with its slot", () => {
    seedAccounts();
    expect(liveOwnerSlug()).toBe("account-2");
    expect(switchProfile("account-1").ok).toBe(true);
    expect(liveOwnerSlug()).toBe("account-1");
    // The marker holds a slot name only.
    expect(fs.readFileSync(path.join(fixture.vault, ".live-owner"), "utf8").trim()).toBe("account-1");
    expect(removeProfile("account-1").ok).toBe(true);
    expect(liveOwnerSlug()).toBeNull();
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

  it("refuses a new switch while a journal is pending and the live login is saved nowhere", () => {
    leaveCommittedJournal(); readCredentialsForWrite();
    keychainRaw = tokens("charlie");
    const before = { a: snapshot("account-1"), b: snapshot("account-2"), config: fs.readFileSync(config, "utf8") };
    const result = switchProfile("account-2");
    expect(result.ok).toBe(false);
    expect(keychainRaw).toBe(tokens("charlie"));
    expect(snapshot("account-1")).toEqual(before.a);
    expect(snapshot("account-2")).toEqual(before.b);
    expect(fs.readFileSync(config, "utf8")).toBe(before.config);
  });

  it("still refuses when the pending journal is from a newer version, and keeps it", () => {
    leaveCommittedJournal(); readCredentialsForWrite();
    const newer = JSON.stringify({ claudeManagerSwitch: 2, somethingNew: true });
    fs.writeFileSync(journal, newer); backdate(journal, 120_000);
    keychainRaw = tokens("charlie");
    const before = { a: snapshot("account-1"), b: snapshot("account-2") };
    expect(switchProfile("account-2")).toMatchObject({ ok: false });
    expect(keychainRaw).toBe(tokens("charlie"));
    expect(snapshot("account-1")).toEqual(before.a);
    expect(snapshot("account-2")).toEqual(before.b);
    expect(fs.readFileSync(journal, "utf8")).toBe(newer);
  });

  it("clears a damaged journal of its own so it stops blocking saves (fork)", () => {
    seedAccounts();
    fs.writeFileSync(journal, "{ damaged"); backdate(journal, 120_000);
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.existsSync(journal)).toBe(false);
    fs.writeFileSync(journal, JSON.stringify({ claudeManagerSwitch: 1 })); backdate(journal, 120_000);
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.existsSync(journal)).toBe(false);
    // One under a minute old may be another window mid-switch: left alone.
    fs.writeFileSync(journal, "{ damaged");
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.existsSync(journal)).toBe(true);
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
