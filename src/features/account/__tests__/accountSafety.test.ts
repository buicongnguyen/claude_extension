/** Review-only safety assertions, using synthetic accounts and an isolated home. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

const fixture = vi.hoisted(() => {
  const f = require("fs") as typeof import("fs");
  const p = require("path") as typeof import("path");
  const o = require("os") as typeof import("os");
  // realpath: macOS tmpdir is a symlink (/var -> /private/var), and writes
  // land on the real path, so path-matching failure injection must use it.
  const home = f.realpathSync(f.mkdtempSync(p.join(o.tmpdir(), "manager-review-")));
  return { home, claude: p.join(home, ".claude"), vault: p.join(home, "vault"), json: p.join(home, ".claude.json") };
});
vi.mock("os", async (original) => ({ ...(await original<typeof import("os")>()), homedir: () => fixture.home }));
vi.mock("../../../core/config", async (original) => ({
  ...(await original<typeof import("../../../core/config")>()),
  CLAUDE_DIR: fixture.claude,
  SECURE_STORAGE_DIR: fixture.claude,
  CLAUDE_JSON_FILE: fixture.json,
}));
vi.mock("fs", async (original) => ({ ...(await original<typeof import("fs")>()) }));

import { closeProfileVault, initializeProfileVault, writeProfileFile } from "../profileVault";
import {
  saveProfile, switchProfile, syncActiveProfile, updateProfile, captureProfileUpdate,
  findInterruptedSwitch, restoreInterruptedSwitch,
} from "../profiles";
import { clearClaudeJsonCache } from "../../../core/claudeJsonCache";

import { readAccountSnapshot, SNAPSHOT_FILE } from "../accountSnapshot";
import { updateProfileWithConfirmation } from "../../sessions/profileActions";
import * as vscode from "vscode";

let secrets: Map<string, string>;
const storage = { get: async (name: string) => secrets.get(name), store: async (name: string, raw: string) => { secrets.set(name, raw); } };
const config = fixture.json;
const credentials = path.join(fixture.claude, ".credentials.json");
/** The upstream engine's crash journal for an in-flight switch. */
const SWITCH_JOURNAL = `${config}.claude-manager-switch.bak`;
/** The 2.15.x fork's config copy; this engine never replays or removes it. */
const FORK_215_BACKUP = `${config}.manager-personal.bak`;
const slotFile = (slug: string, file: string) => path.join(fixture.vault, slug, file);
function writeIdentity(account: string) {
  fs.writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: account, emailAddress: `${account}@example.test` }, userID: "same-device", projects: { preserved: true } }));
  clearClaudeJsonCache();
}
function writeTokens(account: string) {
  fs.writeFileSync(credentials, JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-oat01-synthetic-${account}`, refreshToken: `synthetic-refresh-${account}`, expiresAt: 9999999999999 } }));
}
function login(account: string) { writeIdentity(account); writeTokens(account); }
function backdate(file: string, msAgo: number) {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(file, when, when);
}
/** New opaque tokens written seconds after the identity: their owner is not yet certain. */
function rotateUnsettled(account: string) {
  backdate(config, 5_000);
  writeTokens(account);
}
/** A rotation that has settled past the /login window: a plain refresh. */
function settle() {
  backdate(config, 120_000);
  backdate(credentials, 60_000);
}
beforeEach(async () => {
  fs.mkdirSync(fixture.claude, { recursive: true });
  secrets = new Map();
  await initializeProfileVault(storage, fixture.vault);
  clearClaudeJsonCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  closeProfileVault();
  const resolved = path.resolve(fixture.home);
  if (!path.basename(resolved).startsWith("manager-review-") || path.dirname(resolved) !== fs.realpathSync(require("os").tmpdir())) throw Error("Unsafe test cleanup");
  fs.rmSync(resolved, { recursive: true, force: true });
});

describe("review: account preservation under transitions and failures", () => {
  it("preserves account 1 when new opaque tokens arrive before the new identity", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const saved = readAccountSnapshot(path.join(fixture.vault, "account-1")).credsRaw;
    // /login is between its credentials write and its identity/config write.
    rotateUnsettled("bob");
    expect(syncActiveProfile().kind).toBe("deferred");
    writeIdentity("bob");
    expect(syncActiveProfile()).toEqual({ kind: "none" });
    expect(readAccountSnapshot(path.join(fixture.vault, "account-1")).credsRaw).toBe(saved);
  });

  /** Switch B → A where the credentials write AND the identity rollback both fail. */
  function interruptSwitch() {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    settle();
    const originalRename = fs.renameSync;
    let configWrites = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === credentials) throw Object.assign(Error("synthetic write failure"), { code: "EACCES" });
      // The switch's own identity write lands; the rollback's does not.
      if (String(to) === config && ++configWrites > 1) throw Object.assign(Error("synthetic rollback failure"), { code: "EACCES" });
      return originalRename(from, to);
    });
    const result = switchProfile("account-1");
    vi.restoreAllMocks();
    return result;
  }

  it("keeps the switch journal when credential writing and identity rollback both fail", () => {
    const result = interruptSwitch();
    expect(result).toMatchObject({ ok: false, error: "copy-failed" });
    if (!result.ok) expect(result.detail).toContain("offer to recover it the next time it starts");
    expect(JSON.parse(fs.readFileSync(config, "utf8")).oauthAccount.accountUuid).toBe("alice");
    expect(fs.readFileSync(credentials, "utf8")).toContain("synthetic-bob");
    expect(fs.existsSync(SWITCH_JOURNAL)).toBe(true);
  });

  it("keeps the entire saved snapshot when the atomic commit fails", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const oldIdentity = readAccountSnapshot(path.join(fixture.vault, "account-1")).claudeJsonRaw;
    writeIdentity("alice");
    const edited = JSON.parse(fs.readFileSync(config, "utf8"));
    edited.oauthAccount.emailAddress = "alice-new@example.test";
    fs.writeFileSync(config, JSON.stringify(edited)); clearClaudeJsonCache();
    writeTokens("alice-refreshed");
    const originalRename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === slotFile("account-1", SNAPSHOT_FILE)) throw Error("synthetic second-write failure");
      return originalRename(from, to);
    });
    const approval = captureProfileUpdate("account-1");
    expect(approval.ok).toBe(true);
    if (!approval.ok) return;
    expect(updateProfile("account-1", approval.data)).toMatchObject({ ok: false, error: "copy-failed" });
    expect(fs.renameSync).toHaveBeenCalled();
    expect(readAccountSnapshot(path.join(fixture.vault, "account-1")).claudeJsonRaw).toBe(oldIdentity);
  });

  it("allows two normal startup attempts to finish after temporary initialization contention", async () => {
    closeProfileVault();
    let unblock!: () => void;
    const barrier = new Promise<void>((resolve) => { unblock = resolve; });
    let firstRead = true;
    const slowStorage = { ...storage, get: async (name: string) => {
      if (firstRead) { firstRead = false; await barrier; }
      return secrets.get(name);
    }};
    const first = initializeProfileVault(slowStorage, fixture.vault);
    const second = initializeProfileVault(storage, fixture.vault);
    const result = Promise.allSettled([first, second]);
    unblock();
    expect((await result).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  });

  it("rejects a snapshot refresh when the account changed after the picker opened", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    // Picker's active row and its Update button still refer to account-1.
    login("bob");
    const result = updateProfile("account-1");
    expect(result).toMatchObject({ ok: false, error: "account-mismatch" });
  });

  it("waits out a full opaque rotation, then preserves it across a round trip", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    rotateUnsettled("bob-rotated");
    // Owner not yet certain: neither the sync nor a switch may file or drop it.
    expect(syncActiveProfile().kind).toBe("deferred");
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "identity-settling" });
    expect(fs.readFileSync(credentials, "utf8")).toContain("synthetic-bob-rotated");
    // Once settled it is a refresh of bob: the switch captures it first.
    settle();
    expect(switchProfile("account-1").ok).toBe(true);
    expect(readAccountSnapshot(path.join(fixture.vault, "account-2")).credsRaw).toContain("synthetic-bob-rotated");
    expect(switchProfile("account-2").ok).toBe(true);
    expect(fs.readFileSync(credentials, "utf8")).toContain("synthetic-bob-rotated");
  });

  it("leaves both saved and live tokens untouched when confirmation is cancelled", async () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const saved = readAccountSnapshot(path.join(fixture.vault, "account-1"));
    rotateUnsettled("alice-rotated");
    const live = fs.readFileSync(credentials, "utf8");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    expect(await updateProfileWithConfirmation("account-1")).toMatchObject({ ok: false, cancelled: true });
    expect(readAccountSnapshot(path.join(fixture.vault, "account-1"))).toEqual(saved);
    expect(fs.readFileSync(credentials, "utf8")).toBe(live);
  });

  it("saves the changed login once the user confirms it is the same account", async () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    rotateUnsettled("alice-rotated");
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Confirm same account" as never);
    expect((await updateProfileWithConfirmation("account-1")).ok).toBe(true);
    expect(readAccountSnapshot(path.join(fixture.vault, "account-1")).credsRaw).toContain("synthetic-alice-rotated");
  });

  it("rejects tokens changing again while confirmation is open", async () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const saved = readAccountSnapshot(path.join(fixture.vault, "account-1"));
    rotateUnsettled("alice-rotated");
    vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async () => {
      writeTokens("another-login");
      return "Confirm same account" as never;
    });
    expect(await updateProfileWithConfirmation("account-1")).toMatchObject({ ok: false, error: "stale-confirmation" });
    expect(readAccountSnapshot(path.join(fixture.vault, "account-1"))).toEqual(saved);
  });

  it("rejects a different saved generation after confirmation was captured", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    writeTokens("alice-rotated");
    const approval = captureProfileUpdate("account-1");
    expect(approval.ok).toBe(true); if (!approval.ok) return;
    const saved = readAccountSnapshot(path.join(fixture.vault, "account-1"));
    writeProfileFile(slotFile("account-1", SNAPSHOT_FILE), JSON.stringify({ ...saved, label: "Changed in another window" }));
    expect(updateProfile("account-1", approval.data)).toMatchObject({ ok: false, error: "stale-confirmation" });
  });

  it("does not restore stale tokens when asked to switch to the already active account", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    rotateUnsettled("alice-rotated");
    const before = fs.readFileSync(credentials, "utf8");
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "identity-settling" });
    expect(fs.readFileSync(credentials, "utf8")).toBe(before);
    // Settled: the slot captures the rotation first, so reselecting keeps it.
    settle();
    expect(switchProfile("account-1").ok).toBe(true);
    expect(fs.readFileSync(credentials, "utf8")).toBe(before);
  });

  it("offers and performs recovery of an interrupted switch after reopening the vault", async () => {
    interruptSwitch();
    closeProfileVault(); await initializeProfileVault(storage, fixture.vault);
    backdate(SWITCH_JOURNAL, 120_000);
    const pending = findInterruptedSwitch();
    expect(pending).toMatchObject({ path: SWITCH_JOURNAL, legacy: false, email: "bob@example.test" });
    expect(restoreInterruptedSwitch(pending!)).toEqual({ ok: true, data: "restored" });
    const restored = JSON.parse(fs.readFileSync(config, "utf8"));
    expect(restored.oauthAccount.accountUuid).toBe("bob");
    expect(restored.projects).toEqual({ preserved: true });
    expect(fs.readFileSync(credentials, "utf8")).toContain("synthetic-bob");
    expect(fs.existsSync(SWITCH_JOURNAL)).toBe(false);
  });

  it("does not overwrite an unrelated later login during recovery", () => {
    interruptSwitch();
    login("charlie");
    const before = fs.readFileSync(credentials, "utf8");
    // While the journal is on disk nothing is saved or synced…
    expect(saveProfile("Charlie")).toMatchObject({ ok: false, error: "switch-interrupted" });
    expect(syncActiveProfile()).toEqual({ kind: "none" });
    // …and the sweep sees the state has moved on: nothing is restored.
    backdate(SWITCH_JOURNAL, 120_000);
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.existsSync(SWITCH_JOURNAL)).toBe(false);
    expect(fs.readFileSync(credentials, "utf8")).toBe(before);
    expect(JSON.parse(fs.readFileSync(config, "utf8")).oauthAccount.accountUuid).toBe("charlie");
    expect(saveProfile("Charlie").ok).toBe(true);
  });

  it("keeps the completed new login when a crash interrupts only the journal cleanup", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    settle();
    const originalRemove = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (String(file) === SWITCH_JOURNAL) throw Error("synthetic interrupted commit cleanup");
      return originalRemove(file, options);
    });
    expect(switchProfile("account-1").ok).toBe(true);
    vi.restoreAllMocks();
    expect(fs.existsSync(SWITCH_JOURNAL)).toBe(true);
    backdate(SWITCH_JOURNAL, 120_000);
    // The switch completed: the sweep clears the journal and restores nothing.
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.existsSync(SWITCH_JOURNAL)).toBe(false);
    expect(fs.readFileSync(credentials, "utf8")).toContain("synthetic-alice");
    expect(JSON.parse(fs.readFileSync(config, "utf8")).oauthAccount.accountUuid).toBe("alice");
  });

  it("retains a 2.15 recovery record instead of silently deleting it", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    fs.writeFileSync(FORK_215_BACKUP, "existing recovery data");
    const before = fs.readFileSync(credentials, "utf8");
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "recovery-required" });
    expect(findInterruptedSwitch()).toBeNull();
    expect(fs.readFileSync(FORK_215_BACKUP, "utf8")).toBe("existing recovery data");
    expect(fs.readFileSync(credentials, "utf8")).toBe(before);
  });

  it("upgrades a legacy encrypted slot atomically and never falls back after new-format damage", () => {
    login("alice");
    const directory = path.join(fixture.vault, "legacy");
    fs.mkdirSync(directory);
    writeProfileFile(path.join(directory, ".claude.json"), fs.readFileSync(config, "utf8"));
    writeProfileFile(path.join(directory, ".credentials.json"), fs.readFileSync(credentials, "utf8"));
    fs.writeFileSync(path.join(directory, "profile.json"), JSON.stringify({ label: "Legacy", savedAt: "2026-01-01" }));
    expect(updateProfile("legacy").ok).toBe(true);
    expect(readAccountSnapshot(directory).label).toBe("Legacy");
    fs.writeFileSync(path.join(directory, SNAPSHOT_FILE), "damaged new snapshot");
    expect(() => readAccountSnapshot(directory)).toThrow();
    expect(switchProfile("legacy").ok).toBe(false);
  });
});
