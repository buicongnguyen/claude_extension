/** Diagnostic stage regressions use encrypted synthetic accounts and mocked I/O failures. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

const fixture = vi.hoisted(() => {
  const fileSystem = require("fs") as typeof import("fs");
  const paths = require("path") as typeof import("path");
  const os = require("os") as typeof import("os");
  // realpath: macOS tmpdir is a symlink (/var -> /private/var), and writes
  // land on the real path, so path-matching failure injection must use it.
  const home = fileSystem.realpathSync(fileSystem.mkdtempSync(paths.join(os.tmpdir(), "manager-backend-audit-")));
  return { home, claude: paths.join(home, ".claude"), vault: paths.join(home, "vault"), json: paths.join(home, ".claude.json") };
});
const audit = vi.hoisted(() => ({ event: vi.fn(), lockFailure: null as null | { reason: "busy" | "unavailable"; lock: string; detail?: string } }));
vi.mock("os", async (original) => ({ ...(await original<typeof import("os")>()), homedir: () => fixture.home }));
vi.mock("../../../core/config", async (original) => ({
  ...(await original<typeof import("../../../core/config")>()),
  CLAUDE_DIR: fixture.claude,
  SECURE_STORAGE_DIR: fixture.claude,
  CLAUDE_JSON_FILE: fixture.json,
}));
vi.mock("fs", async (original) => ({ ...(await original<typeof import("fs")>()) }));
vi.mock("../accountAudit", async (original) => ({ ...(await original<typeof import("../accountAudit")>()), auditAccountEvent: audit.event }));
vi.mock("../../../core/claudeLocks", async (original) => {
  const actual = await original<typeof import("../../../core/claudeLocks")>();
  return { ...actual, withLocks: (...args: Parameters<typeof actual.withLocks>) => audit.lockFailure
    ? { ok: false, failure: audit.lockFailure } : actual.withLocks(...args) };
});

import { initializeProfileVault, closeProfileVault } from "../profileVault";
import { saveProfile, switchProfile, findInterruptedSwitch, restoreInterruptedSwitch } from "../profiles";
import { readAccountSnapshot, SNAPSHOT_FILE } from "../accountSnapshot";
import { clearClaudeJsonCache } from "../../../core/claudeJsonCache";

const originalPlatform = process.platform;
const configFile = fixture.json;
const credentialsFile = path.join(fixture.claude, ".credentials.json");
/** The switch's crash journal (upstream engine). */
const journalFile = `${configFile}.claude-manager-switch.bak`;
/** The 2.15.x fork's recovery copy; any mutation refuses while it exists. */
const fork215Backup = `${configFile}.manager-personal.bak`;
const targetFile = path.join(fixture.vault, "account-1", SNAPSHOT_FILE);
const outgoingFile = path.join(fixture.vault, "account-2", SNAPSHOT_FILE);
const denied = () => Object.assign(new Error("Private diagnostic detail must never be logged"), { code: "EACCES" });
function login(account: string) {
  fs.writeFileSync(configFile, JSON.stringify({ oauthAccount: { accountUuid: account, emailAddress: `${account}@example.test` }, userID: "synthetic-device", projects: { preserved: true } }));
  fs.writeFileSync(credentialsFile, JSON.stringify({ claudeAiOauth: { accessToken: `synthetic-access-${account}`, refreshToken: `synthetic-refresh-${account}` } }));
  clearClaudeJsonCache();
}
function backdate(file: string, msAgo: number) {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(file, when, when);
}
/** A refresh of the live account that has settled, so a switch syncs it into its slot first. */
function settledRefresh(account: string) {
  fs.writeFileSync(credentialsFile, JSON.stringify({ claudeAiOauth: { accessToken: `synthetic-access-${account}-2`, refreshToken: `synthetic-refresh-${account}-2` } }));
  backdate(configFile, 120_000);
  backdate(credentialsFile, 60_000);
}
function seedAccounts() {
  login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
  login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
  backdate(configFile, 120_000);
  backdate(credentialsFile, 60_000);
  audit.event.mockClear();
}
function livePair() { return { config: JSON.parse(fs.readFileSync(configFile, "utf8")), credentials: fs.readFileSync(credentialsFile, "utf8") }; }
function hasPendingSwitch() { return fs.existsSync(journalFile); }
function event(name: string, fields: object) { return expect(audit.event).toHaveBeenCalledWith(name, expect.objectContaining(fields)); }
function names() { return audit.event.mock.calls.map(([name]) => name as string); }
function committedIndex() { return audit.event.mock.calls.findIndex(([name, fields]) => name === "apply_completed" && fields.reason === "committed"); }
function expectPrivate() {
  const serialized = JSON.stringify(audit.event.mock.calls);
  for (const privateText of ["alice", "bob", "@example.test", "synthetic-access", "synthetic-refresh", "oauthAccount", "accessToken", fixture.home, "account-1", "account-2", "Private diagnostic detail"]) {
    expect(serialized).not.toContain(privateText);
  }
  for (const [, fields] of audit.event.mock.calls) expect(Object.keys(fields ?? {}).every(key => ["stage", "code", "reason"].includes(key))).toBe(true);
}

beforeEach(async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  fs.mkdirSync(fixture.claude, { recursive: true });
  clearClaudeJsonCache(); audit.event.mockReset(); audit.lockFailure = null;
  const secrets = new Map<string, string>();
  await initializeProfileVault({ get: async name => secrets.get(name), store: async (name, value) => { secrets.set(name, value); } }, fixture.vault);
});
afterEach(() => {
  vi.restoreAllMocks(); closeProfileVault(); clearClaudeJsonCache();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  if (!path.basename(fixture.home).startsWith("manager-backend-audit-")) throw Error("Unsafe fixture cleanup");
  fs.rmSync(fixture.home, { recursive: true, force: true });
});

describe("switch diagnostic boundaries", () => {
  it("records outgoing save, target load and a committed switch using only fixed fields", () => {
    seedAccounts(); settledRefresh("bob");
    expect(switchProfile("account-1").ok).toBe(true);
    event("switch_preflight_started", { stage: "preflight" });
    event("target_read_completed", { stage: "target_snapshot" });
    event("save_current_started", { stage: "outgoing_snapshot" });
    event("save_current_completed", { stage: "outgoing_snapshot", reason: "saved" });
    event("switch_preflight_completed", { stage: "preflight" });
    event("apply_started", { stage: "config_replace" });
    event("apply_completed", { stage: "commit_verify", reason: "committed" });
    expect(names().indexOf("target_read_completed")).toBeLessThan(names().indexOf("save_current_started"));
    expect(names().indexOf("save_current_completed")).toBeLessThan(names().indexOf("apply_started"));
    expect(committedIndex()).toBe(names().length - 1);
    expect(readAccountSnapshot(path.join(fixture.vault, "account-2")).credsRaw).toContain("synthetic-access-bob-2");
    expectPrivate();
  });

  it("marks a kept outgoing snapshot when the live tokens are already saved", () => {
    seedAccounts();
    expect(switchProfile("account-1").ok).toBe(true);
    event("save_current_completed", { stage: "outgoing_snapshot", reason: "saved_snapshot_kept" });
    expect(committedIndex()).toBeGreaterThan(-1);
    expectPrivate();
  });

  it("marks reselecting the active account", () => {
    seedAccounts();
    expect(switchProfile("account-2").ok).toBe(true);
    event("switch_preflight_completed", { stage: "preflight", reason: "already_active" });
    expectPrivate();
  });

  it("distinguishes an unsaved outgoing refusal before any live transaction", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true); login("bob");
    const before = livePair(); audit.event.mockClear();
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "unsaved-active-account" });
    event("switch_preflight_failed", { stage: "outgoing_snapshot", code: "unsaved-active-account", reason: "unsaved" });
    expect(names()).not.toContain("apply_started");
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records a missing target slot", () => {
    seedAccounts();
    expect(switchProfile("account-9")).toMatchObject({ ok: false, error: "slot-missing" });
    event("switch_preflight_failed", { stage: "target_presence", code: "slot-missing", reason: "missing_target" });
    expectPrivate();
  });

  it.each(["busy", "unavailable"] as const)("records a %s native lock refusal without its path or detail", reason => {
    seedAccounts(); const before = livePair();
    audit.lockFailure = { reason, lock: fixture.home, detail: "Private diagnostic detail" };
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "locked" });
    event("locks_failed", { stage: "locks", code: "copy-failed", reason });
    expect(livePair()).toEqual(before); expectPrivate();
  });

  it("captures an outgoing snapshot EACCES and never replaces the login it could not save", () => {
    seedAccounts(); settledRefresh("bob"); const before = livePair(); const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === outgoingFile) throw denied(); return rename(from, to); });
    const result = switchProfile("account-1");
    event("snapshot_failed", { stage: "outgoing_snapshot", code: "EACCES", reason: "backend_failed" });
    // The refreshed tokens exist only in the live login: replacing them would
    // leave slot 2 with a refresh token the server has already rotated away.
    expect(result.ok).toBe(false);
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records an unreadable target without replacing the outgoing login", () => {
    seedAccounts(); const before = livePair(); const read = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => { if (String(file) === targetFile) throw denied(); return read(file, options); });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "unreadable-source" });
    event("target_read_failed", { stage: "target_snapshot", reason: "unreadable" });
    expect(names()).not.toContain("save_current_started");
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("does not reread target metadata after the live commit", () => {
    seedAccounts(); const read = fs.readFileSync; let readsAfterCommit = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (String(file) === targetFile && JSON.parse(read(credentialsFile, "utf8")).claudeAiOauth.accessToken === "synthetic-access-alice") {
        readsAfterCommit++; throw denied();
      }
      return read(file, options);
    });
    expect(switchProfile("account-1")).toMatchObject({ ok: true, data: { email: "alice@example.test" } });
    expect(readsAfterCommit).toBe(0); expect(committedIndex()).toBeGreaterThan(-1); expectPrivate();
  });
});

describe("transaction failure and rollback diagnostics", () => {
  it("records a journal write EACCES before ~/.claude.json is touched", () => {
    seedAccounts(); const before = livePair(); const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === journalFile) throw denied(); return rename(from, to); });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "copy-failed" });
    event("apply_failed", { stage: "config_replace", code: "EACCES", reason: "backend_failed" });
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records a config replace failure and leaves no journal", () => {
    seedAccounts(); const before = livePair(); const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === configFile) throw denied(); return rename(from, to); });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "copy-failed" });
    event("apply_failed", { stage: "config_replace", code: "EACCES", reason: "backend_failed" });
    expect(names()).not.toContain("rollback_started");
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records a generic credential backend failure and the identity rollback", () => {
    seedAccounts(); const before = livePair(); const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => { if (String(file) === credentialsFile + ".tmp") throw denied(); return write(file, data, options); });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "copy-failed" });
    event("apply_failed", { stage: "credentials_write", code: "copy-failed", reason: "backend_failed" });
    event("rollback_started", { stage: "rollback" });
    event("rollback_completed", { stage: "rollback", reason: "restored" });
    expect(committedIndex()).toBe(-1);
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records a failed rollback and keeps the journal for recovery", () => {
    seedAccounts(); const before = livePair(); const write = fs.writeFileSync; const rename = fs.renameSync;
    let configWrites = 0;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => { if (String(file) === credentialsFile + ".tmp") throw denied(); return write(file, data, options); });
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === configFile && ++configWrites > 1) throw denied(); return rename(from, to); });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "copy-failed" });
    event("rollback_failed", { stage: "rollback", reason: "required" });
    expect(hasPendingSwitch()).toBe(true);
    expect(livePair().credentials).toBe(before.credentials); expectPrivate();
  });

  it("records credentials that changed during the switch and rolls the identity back", () => {
    seedAccounts(); const before = livePair(); const rename = fs.renameSync;
    let changed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      // A writer that ignores the locks refreshes the tokens right after our identity write.
      if (String(to) === configFile && !changed) {
        changed = true;
        fs.writeFileSync(credentialsFile, JSON.stringify({ claudeAiOauth: { accessToken: "synthetic-access-bob-3", refreshToken: "synthetic-refresh-bob-3" } }));
      }
    });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "identity-settling" });
    event("apply_failed", { stage: "credentials_write", reason: "identity_changed" });
    event("rollback_completed", { stage: "rollback", reason: "restored" });
    expect(committedIndex()).toBe(-1);
    expect(livePair().config).toEqual(before.config); expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records a refused live config read without starting the transaction", () => {
    seedAccounts(); const before = livePair(); const read = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => { if (String(file) === configFile) throw denied(); return read(file, options); });
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "live-unreadable" });
    event("switch_preflight_failed", { stage: "preflight", code: "unreadable-source", reason: "unreadable" });
    expect(names()).not.toContain("apply_started");
    spy.mockRestore(); expect(livePair()).toEqual(before); expectPrivate();
  });

  it("keeps the committed outcome when only the journal cleanup fails", () => {
    seedAccounts(); const remove = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
      if (String(file) === journalFile) throw denied();
      return remove(file, options);
    });
    expect(switchProfile("account-1").ok).toBe(true);
    event("apply_completed", { stage: "commit_verify", reason: "committed" });
    expect(names()).not.toContain("rollback_started");
    expect(fs.readFileSync(credentialsFile, "utf8")).toBe(readAccountSnapshot(path.join(fixture.vault, "account-1")).credsRaw);
    expectPrivate();
  });

  it("refuses while a 2.15 recovery record exists, without overwriting it", () => {
    seedAccounts(); const before = livePair(); fs.writeFileSync(fork215Backup, "synthetic orphan backup");
    expect(switchProfile("account-1")).toMatchObject({ ok: false, error: "recovery-required" });
    event("switch_preflight_failed", { stage: "preflight", code: "recovery-required", reason: "required" });
    expect(names()).not.toContain("target_read_started");
    expect(livePair()).toEqual(before); expect(fs.readFileSync(fork215Backup, "utf8")).toBe("synthetic orphan backup");
    expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });
});

describe("interrupted switch recovery diagnostics", () => {
  /** B → A died between its writes: identity names alice, tokens are still bob's. */
  function interrupted() {
    seedAccounts();
    fs.writeFileSync(journalFile, JSON.stringify({
      claudeManagerSwitch: 1,
      previous: { oauthAccount: { accountUuid: "bob", emailAddress: "bob@example.test" }, userID: "synthetic-device" },
      target: { oauthAccount: { accountUuid: "alice", emailAddress: "alice@example.test" }, userID: "synthetic-device" },
      previousTokenHash: "", targetTokenHash: "",
    }));
    backdate(journalFile, 120_000);
    login("alice");
    fs.writeFileSync(credentialsFile, readAccountSnapshot(path.join(fixture.vault, "account-2")).credsRaw);
    audit.event.mockClear();
  }

  it("records a restored identity", () => {
    interrupted();
    const pending = findInterruptedSwitch();
    expect(pending).not.toBeNull();
    expect(restoreInterruptedSwitch(pending!)).toEqual({ ok: true, data: "restored" });
    event("recovery_started", { stage: "recovery" });
    event("recovery_completed", { stage: "recovery", reason: "restored" });
    expect(livePair().config.oauthAccount.accountUuid).toBe("bob");
    expect(hasPendingSwitch()).toBe(false); expectPrivate();
  });

  it("records a recovery that is no longer needed after an unrelated later login", () => {
    interrupted();
    const pending = findInterruptedSwitch()!;
    login("charlie"); const later = livePair();
    expect(restoreInterruptedSwitch(pending)).toEqual({ ok: true, data: "no-longer-needed" });
    expect(audit.event).toHaveBeenCalledWith("recovery_completed", { stage: "recovery", reason: undefined });
    expect(livePair()).toEqual(later); expect(hasPendingSwitch()).toBe(false); expectPrivate();
    expect(JSON.stringify(audit.event.mock.calls)).not.toContain("charlie");
  });

  it.each(["busy", "unavailable"] as const)("records a %s lock refusal and keeps the journal", reason => {
    interrupted(); const before = livePair();
    const pending = findInterruptedSwitch()!;
    audit.lockFailure = { reason, lock: fixture.home, detail: "Private diagnostic detail" };
    expect(restoreInterruptedSwitch(pending)).toMatchObject({ ok: false, error: "locked" });
    event("recovery_failed", { stage: "locks", reason });
    expect(livePair()).toEqual(before); expect(hasPendingSwitch()).toBe(true); expectPrivate();
  });

  it("records a refused restore into an unreadable ~/.claude.json", () => {
    interrupted();
    const pending = findInterruptedSwitch()!;
    fs.writeFileSync(configFile, "{");
    expect(restoreInterruptedSwitch(pending)).toMatchObject({ ok: false, error: "live-unreadable" });
    event("recovery_failed", { stage: "recovery" });
    expect(fs.readFileSync(configFile, "utf8")).toBe("{"); expect(hasPendingSwitch()).toBe(true); expectPrivate();
  });
});
