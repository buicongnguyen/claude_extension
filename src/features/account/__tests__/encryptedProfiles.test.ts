import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";

const fixture = vi.hoisted(() => {
  const f = require("fs") as typeof import("fs");
  const p = require("path") as typeof import("path");
  const o = require("os") as typeof import("os");
  const home = f.mkdtempSync(p.join(o.tmpdir(), "manager-encrypted-profiles-"));
  return { home, claude: p.join(home, ".claude"), vault: p.join(home, "vault"), json: p.join(home, ".claude.json") };
});
vi.mock("fs", async (importOriginal) => ({ ...(await importOriginal<typeof import("fs")>()) }));
vi.mock("os", async (importOriginal) => ({ ...(await importOriginal<typeof import("os")>()), homedir: () => fixture.home }));
vi.mock("../../../core/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../core/config")>()),
  CLAUDE_DIR: fixture.claude,
  SECURE_STORAGE_DIR: fixture.claude,
  CLAUDE_JSON_FILE: fixture.json,
}));
import { closeProfileVault, initializeProfileVault } from "../profileVault";
import { getActiveProfileSlug, listProfiles, readProfileListing, removeProfile, saveProfile, switchProfile, syncActiveProfile } from "../profiles";

import { readAccountSnapshot, SNAPSHOT_FILE } from "../accountSnapshot";

let secrets: Map<string, string>;
const storage = { get: async (name: string) => secrets.get(name), store: async (name: string, raw: string) => { secrets.set(name, raw); } };
const liveConfig = path.join(fixture.home, ".claude.json");
const liveCredentials = path.join(fixture.claude, ".credentials.json");
function login(account: string) {
  fs.writeFileSync(liveConfig, JSON.stringify({ oauthAccount: { accountUuid: account, emailAddress: `${account}@example.test` }, userID: "same-device", projects: { "keep-project": {} } }));
  fs.writeFileSync(liveCredentials, JSON.stringify({ claudeAiOauth: { accessToken: `synthetic-access-${account}`, refreshToken: `synthetic-refresh-${account}`, expiresAt: Date.now() + 3_600_000, subscriptionType: "max" } }));
}
function backdate(file: string, msAgo: number) {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(file, when, when);
}
/** A credentials change that has settled past the /login window: a plain refresh. */
function settle() { backdate(liveConfig, 120_000); backdate(liveCredentials, 60_000); }
/** Credentials changed seconds after the identity was last written: owner not yet certain. */
function unsettled() { backdate(liveConfig, 5_000); }
beforeEach(async () => {
  fs.mkdirSync(fixture.claude, { recursive: true });
  secrets = new Map();
  await initializeProfileVault(storage, fixture.vault);
});
afterEach(() => {
  vi.restoreAllMocks();
  closeProfileVault();
  fs.rmSync(fixture.home, { recursive: true, force: true });
});

describe("two accounts using the real encrypted vault", () => {
  it("saves two accounts encrypted and switches back without replacing project configuration", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    expect(listProfiles().map(p => p.label)).toEqual(["Account 1", "Account 2"]);
    expect(getActiveProfileSlug()).toBe("account-2");
    expect(switchProfile("account-1").ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(liveCredentials, "utf8")).claudeAiOauth.accessToken).toBe("synthetic-access-alice");
    expect(JSON.parse(fs.readFileSync(liveConfig, "utf8")).projects).toEqual({ "keep-project": {} });
    expect(getActiveProfileSlug()).toBe("account-1");
    for (const slot of ["account-1", "account-2"]) {
      for (const file of fs.readdirSync(path.join(fixture.vault, slot))) {
        const disk = fs.readFileSync(path.join(fixture.vault, slot, file), "utf8");
        expect(disk).not.toContain("synthetic-access-");
        expect(disk).not.toContain("synthetic-refresh-");
      }
    }
    expect(readAccountSnapshot(path.join(fixture.vault, "account-2")).credsRaw).toContain("synthetic-access-bob");
  });
  it("does not change the live login if the target encrypted snapshot is corrupted", () => {
    login("alice"); saveProfile("Account 1");
    login("bob"); saveProfile("Account 2");
    fs.writeFileSync(path.join(fixture.vault, "account-1", SNAPSHOT_FILE), "broken snapshot");
    const before = fs.readFileSync(liveCredentials, "utf8");
    const identity = fs.readFileSync(liveConfig, "utf8");
    expect(switchProfile("account-1").ok).toBe(false);
    expect(fs.readFileSync(liveCredentials, "utf8")).toBe(before);
    expect(fs.readFileSync(liveConfig, "utf8")).toBe(identity);
  });
  it("refreshes outgoing credentials before switching to the other saved account", () => {
    login("alice"); saveProfile("Account 1");
    login("bob"); saveProfile("Account 2");
    const credentials = JSON.parse(fs.readFileSync(liveCredentials, "utf8"));
    credentials.claudeAiOauth.refreshToken = "synthetic-rotated-refresh-bob";
    fs.writeFileSync(liveCredentials, JSON.stringify(credentials));
    settle();
    expect(switchProfile("account-1").ok).toBe(true);
    expect(switchProfile("account-2").ok).toBe(true);
    expect(fs.readFileSync(liveCredentials, "utf8")).toContain("synthetic-rotated-refresh-bob");
  });
  it("rejects traversal when deleting a saved profile", () => {
    login("alice"); saveProfile("Account 1");
    expect(removeProfile("../.claude")).toMatchObject({ ok: false, error: "copy-failed" });
    expect(fs.existsSync(liveCredentials)).toBe(true);
  });
  it("refuses switching while Claude's credential refresh lock is held", () => {
    login("alice"); saveProfile("Account 1");
    login("bob"); saveProfile("Account 2");
    const before = fs.readFileSync(liveCredentials, "utf8");
    const lock = path.join(fixture.claude, ".oauth_refresh.lock");
    fs.mkdirSync(lock);
    let time = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => { time += 500; return time; });
    vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    const result = switchProfile("account-1");
    expect(result).toMatchObject({ ok: false, error: "locked" });
    if (!result.ok) expect(result.detail).toContain("refreshing its credentials");
    expect(fs.readFileSync(liveCredentials, "utf8")).toBe(before);
    expect(fs.existsSync(lock)).toBe(true);
  });
});


describe("saved-profile listing diagnostics", () => {
  it("reports a damaged stored slot while still listing the readable account", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    const damaged = path.join(fixture.vault, "account-1", SNAPSHOT_FILE);
    const broken = "damaged snapshot containing synthetic-access-alice";
    fs.writeFileSync(damaged, broken);
    fs.writeFileSync(path.join(fixture.vault, ".switch-recovery.enc"), "synthetic-recovery-record");

    const listing = readProfileListing();
    expect(listing.profiles.map(profile => profile.slug)).toEqual(["account-2"]);
    expect(listProfiles()).toEqual(listing.profiles);
    expect(listing.issues).toEqual([{
      slug: "account-1", code: "profile-unreadable",
      detail: "This saved profile is still stored, but its account snapshot could not be unlocked.",
    }]);
    const publicIssues = JSON.stringify(listing.issues);
    expect(publicIssues).not.toContain("synthetic-access-alice");
    expect(publicIssues).not.toContain("synthetic-recovery-record");
    expect(publicIssues).not.toContain(fixture.home);
    for (const secret of secrets.values()) expect(publicIssues).not.toContain(secret);
    expect(fs.readFileSync(damaged, "utf8")).toBe(broken);
  });

  it("reports temporary snapshot read failures without exposing or changing its bytes", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const snapshot = path.join(fixture.vault, "account-1", SNAPSHOT_FILE);
    const before = fs.readFileSync(snapshot, "utf8");
    const read = fs.readFileSync;
    const failRead = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (String(file) === snapshot) throw new Error("private error: synthetic-access-alice");
      return read(file, options as never);
    });
    const listing = readProfileListing();
    expect(listing.profiles).toEqual([]);
    expect(listing.issues).toMatchObject([{ slug: "account-1", code: "profile-unreadable" }]);
    expect(JSON.stringify(listing.issues)).not.toContain("private error");
    expect(JSON.stringify(listing.issues)).not.toContain("synthetic-access-alice");
    failRead.mockRestore();
    expect(fs.readFileSync(snapshot, "utf8")).toBe(before);
    expect(readProfileListing()).toMatchObject({ profiles: [{ slug: "account-1" }], issues: [] });
  });

  it("distinguishes a locked vault from an empty account list without changing stored profiles", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const snapshot = path.join(fixture.vault, "account-1", SNAPSHOT_FILE);
    const before = fs.readFileSync(snapshot, "utf8");
    closeProfileVault();
    expect(readProfileListing()).toEqual({
      profiles: [], issues: [{ slug: null, code: "storage-unavailable",
        detail: "Saved-account storage could not be read. Existing profiles have not been changed." }],
    });
    expect(listProfiles()).toEqual([]);
    expect(fs.readFileSync(snapshot, "utf8")).toBe(before);
  });

  it("reports vault directory access failures with a fixed non-secret message", () => {
    vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw Object.assign(new Error("private directory error: synthetic-access-alice"), { code: "EACCES" });
    });
    const listing = readProfileListing();
    expect(listing).toMatchObject({ profiles: [], issues: [{ slug: null, code: "storage-unavailable" }] });
    expect(JSON.stringify(listing.issues)).not.toContain("private directory error");
    expect(JSON.stringify(listing.issues)).not.toContain("synthetic-access-alice");
  });

  it("keeps a missing directory equivalent to an empty listing for compatibility", () => {
    vi.spyOn(fs, "readdirSync").mockImplementation(() => {
      throw Object.assign(new Error("missing directory"), { code: "ENOENT" });
    });
    expect(readProfileListing()).toEqual({ profiles: [], issues: [] });
    expect(listProfiles()).toEqual([]);
  });
});

describe("background snapshot refresh", () => {
  it("saves a settled rotation without waiting on Claude's lock or touching the live login", () => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    const saved = path.join(fixture.vault, "account-1", SNAPSHOT_FILE);
    const before = fs.readFileSync(saved, "utf8");
    const creds = JSON.parse(fs.readFileSync(liveCredentials, "utf8"));
    creds.claudeAiOauth.accessToken = "synthetic-rotated-access";
    fs.writeFileSync(liveCredentials, JSON.stringify(creds));
    const liveBefore = fs.readFileSync(liveCredentials, "utf8");
    const lock = path.join(fixture.claude, ".oauth_refresh.lock");
    fs.mkdirSync(lock);
    const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => { throw Error("background lock wait"); });
    // Seconds old: the owner is not yet certain, so nothing is written.
    unsettled();
    expect(syncActiveProfile()).toMatchObject({ kind: "deferred" });
    expect(fs.readFileSync(saved, "utf8")).toBe(before);
    // Settled: the sync writes only the vault, so a held refresh lock never starves it.
    settle();
    expect(syncActiveProfile()).toEqual({ kind: "synced", slug: "account-1" });
    expect(wait).not.toHaveBeenCalled();
    expect(fs.existsSync(lock)).toBe(true);
    wait.mockRestore();
    fs.rmdirSync(lock);
    expect(readAccountSnapshot(path.join(fixture.vault, "account-1")).credsRaw).toBe(liveBefore);
    expect(fs.readFileSync(liveCredentials, "utf8")).toBe(liveBefore);
  });
  it("does not acquire locks or replace a saved account for an ambiguous full rotation", () => {
    login("alice"); saveProfile("Account 1");
    const saved = path.join(fixture.vault, "account-1", SNAPSHOT_FILE);
    const before = fs.readFileSync(saved, "utf8");
    const creds = JSON.parse(fs.readFileSync(liveCredentials, "utf8"));
    creds.claudeAiOauth.accessToken = "synthetic-other-access";
    creds.claudeAiOauth.refreshToken = "synthetic-other-refresh";
    fs.writeFileSync(liveCredentials, JSON.stringify(creds));
    unsettled();
    const mkdir = vi.spyOn(fs, "mkdirSync");
    expect(syncActiveProfile()).toMatchObject({ kind: "deferred" });
    expect(mkdir).not.toHaveBeenCalled();
    expect(fs.readFileSync(saved, "utf8")).toBe(before);
  });
});

describe("known credentials with stale identity metadata", () => {
  it.each(["account-1", "account-2"])("can explicitly select %s without saving the stale identity over the outgoing account", target => {
    login("alice"); expect(saveProfile("Account 1").ok).toBe(true);
    login("bob"); expect(saveProfile("Account 2").ok).toBe(true);
    const staleConfig = fs.readFileSync(liveConfig, "utf8");
    expect(switchProfile("account-1").ok).toBe(true);
    const savedAlice = fs.readFileSync(path.join(fixture.vault, "account-1", SNAPSHOT_FILE), "utf8");
    // An older Claude process rewrites its cached config after the switch.
    fs.writeFileSync(liveConfig, staleConfig);
    expect(getActiveProfileSlug()).toBe("account-1");
    expect(switchProfile(target).ok).toBe(true);
    const expected = target === "account-1" ? "alice" : "bob";
    expect(JSON.parse(fs.readFileSync(liveConfig, "utf8")).oauthAccount.accountUuid).toBe(expected);
    expect(JSON.parse(fs.readFileSync(liveCredentials, "utf8")).claudeAiOauth.accessToken).toBe("synthetic-access-" + expected);
    expect(fs.readFileSync(path.join(fixture.vault, "account-1", SNAPSHOT_FILE), "utf8")).toBe(savedAlice);
  });
});

it("does not use metadata repair to bypass protection for changed credentials", () => {
  login("alice"); saveProfile("Account 1");
  login("bob"); saveProfile("Account 2");
  const staleConfig = fs.readFileSync(liveConfig, "utf8");
  expect(switchProfile("account-1").ok).toBe(true);
  fs.writeFileSync(liveConfig, staleConfig);
  const changed = JSON.parse(fs.readFileSync(liveCredentials, "utf8"));
  changed.claudeAiOauth.accessToken = "synthetic-unknown-access";
  changed.claudeAiOauth.refreshToken = "synthetic-unknown-refresh";
  fs.writeFileSync(liveCredentials, JSON.stringify(changed));
  unsettled();
  const before = ["account-1", "account-2"].map(slug => fs.readFileSync(path.join(fixture.vault, slug, SNAPSHOT_FILE), "utf8"));
  expect(switchProfile("account-2")).toMatchObject({ ok: false, error: "identity-settling" });
  expect(["account-1", "account-2"].map(slug => fs.readFileSync(path.join(fixture.vault, slug, SNAPSHOT_FILE), "utf8"))).toEqual(before);
  expect(fs.readFileSync(liveConfig, "utf8")).toBe(staleConfig);
  expect(fs.readFileSync(liveCredentials, "utf8")).toBe(JSON.stringify(changed));
});
it("keeps both accounts correctly identified through repeated switches", () => {
  login("alice"); saveProfile("Account 1");
  login("bob"); saveProfile("Account 2");
  for (let n = 0; n < 6; n++) {
    const slug = n % 2 ? "account-2" : "account-1";
    const identity = n % 2 ? "bob" : "alice";
    expect(switchProfile(slug).ok).toBe(true);
    expect(getActiveProfileSlug()).toBe(slug);
    expect(JSON.parse(fs.readFileSync(liveConfig, "utf8")).oauthAccount.accountUuid).toBe(identity);
    expect(readAccountSnapshot(path.join(fixture.vault, slug)).credsRaw).toBe(fs.readFileSync(liveCredentials, "utf8"));
  }
});

it('deletes a damaged saved copy without touching the current login or other profiles', () => {
  login('alice'); expect(saveProfile('Account 1').ok).toBe(true);
  login('bob'); expect(saveProfile('Account 2').ok).toBe(true);
  const config = fs.readFileSync(liveConfig, 'utf8');
  const credentials = fs.readFileSync(liveCredentials, 'utf8');
  const other = fs.readFileSync(path.join(fixture.vault, 'account-2', SNAPSHOT_FILE), 'utf8');
  fs.writeFileSync(path.join(fixture.vault, 'account-1', SNAPSHOT_FILE), 'damaged');
  expect(removeProfile('account-1').ok).toBe(true);
  expect(readProfileListing().issues).toEqual([]);
  expect(fs.existsSync(path.join(fixture.vault, 'account-1'))).toBe(false);
  expect(fs.readFileSync(liveConfig, 'utf8')).toBe(config);
  expect(fs.readFileSync(liveCredentials, 'utf8')).toBe(credentials);
  expect(fs.readFileSync(path.join(fixture.vault, 'account-2', SNAPSHOT_FILE), 'utf8')).toBe(other);
});
