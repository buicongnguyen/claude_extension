// Modified for the personal fork, September–December 2026. See NOTICE.
/**
 * Account profiles — snapshot and swap Claude CLI credentials so users
 * can move between multiple accounts without going through the full
 * `/logout` + `/login` browser dance each time.
 *
 * Storage layout (personal fork — encrypted, never plaintext):
 *   VS Code globalStorage/local-personal.claude-manager-personal/accounts/<slug>/
 *     profile.enc — one AES-256-GCM commit holding the captured
 *                   `.claude.json`, the credentials blob, label and savedAt
 *   Legacy 2.15.2 encrypted multi-file slots stay readable until rewritten.
 * The key lives in VS Code SecretStorage (see profileVault.ts); each file is
 * bound to its path inside the vault, so the layout must not change.
 *
 * Switching (upstream engine) merges identity into live state: `oauthAccount`
 * + `userID` come from the snapshot; every other key in `~/.claude.json`
 * (projects, numStartups, migration flags, caches, onboarding, MCP
 * config, …) is preserved as-is. In the credentials only the account's
 * `claudeAiOauth` is swapped; machine state beside it (`mcpOAuth`) stays.
 *
 * Active-profile detection falls through four matchers in this order:
 *   1. byte-identical account-token hash (same token = same snapshot)
 *   2. `oauthAccount.accountUuid` (account-stable; primary identity)
 *   3. `userID` + email cross-check (legacy snapshots without accountUuid)
 *   4. email (oldest snapshots, pre-userID storage)
 *
 * Why the cascade exists: Anthropic's refresh tokens are single-use
 * rotated. Once the CLI uses a saved snapshot's refresh token, the
 * server revokes it and issues a new pair into the live creds file —
 * the snapshot's bytes go stale. `syncActiveProfile()` writes the live
 * pair back into the active slot whenever creds change (once their owner
 * is certain, see `identityVouchesFor`), and switchProfile calls it before
 * any swap so the outgoing slot captures its freshest token.
 *
 * About `userID` vs `accountUuid`: the top-level `userID` field in
 * `.claude.json` is device-stable (same value across accounts on one
 * machine), NOT account-distinct. `oauthAccount.accountUuid` is the
 * authoritative per-account id, which is why `userID` only ever matches
 * together with an email.
 */
import * as fs from "fs";
import * as path from "path";
import { CLAUDE_DIR, CLAUDE_JSON_FILE } from "../../core/config";
import { describeReadRefusal, readJsonObjectForWrite, writeFileAtomic } from "../../core/atomicWrite";
import { readClaudeJsonRaw } from "../../core/claudeJsonCache";
import {
  withLocks,
  isLockHeld,
  describeLockFailure,
  CONFIG_LOCK,
  CREDENTIAL_LOCKS,
} from "../../core/claudeLocks";
import {
  readCredentials,
  writeCredentials,
  hashCredentials,
  defaultTargetSource,
  credentialsChangedAt,
  readCredentialsForWrite,
  KEYCHAIN_UNAVAILABLE_MESSAGE,
  type CredentialsSource,
  type LiveCredentials,
} from "./credentials";
import { getProfileDirectory } from "./profileVault";
import { readAccountSnapshot, writeAccountSnapshot, SNAPSHOT_FILE, type AccountSnapshot } from "./accountSnapshot";
import { auditAccountEvent, safeAccountErrorCode } from "./accountAudit";

/**
 * Crash journal for an in-flight switch: the outgoing identity, written
 * before `~/.claude.json` is touched and removed once the credentials land.
 * The name is ours alone, so the startup sweep never mistakes a user's or
 * another tool's `~/.claude.json.bak` for an interrupted switch — and a
 * switch can clear a leftover journal without deleting someone else's file.
 */
const SWITCH_JOURNAL = `${CLAUDE_JSON_FILE}.claude-manager-switch.bak`;
/**
 * What earlier upstream versions wrote: a full copy of `~/.claude.json`. The
 * name is generic, so only a file matching an interrupted switch's exact
 * signature is acted on (see `findInterruptedSwitch`); anything else is left alone.
 */
const LEGACY_SWITCH_BACKUP = `${CLAUDE_JSON_FILE}.bak`;
/**
 * The credentials copy those versions could leave beside it: plaintext
 * tokens, and never something a restore should apply (it would roll back
 * refresh tokens rotated since). The name is ours, so it is removed.
 */
const LEGACY_CREDENTIALS_BACKUP = path.join(CLAUDE_DIR, ".credentials.json.bak");
/**
 * Recovery state of the personal fork's 2.15.x switch transaction (an
 * encrypted journal in the vault plus a config copy). This engine does not
 * replay it; while either file exists, every mutation refuses so the copy
 * that may be the only record of the previous login is never overwritten.
 */
const FORK_215_CONFIG_BACKUP = `${CLAUDE_JSON_FILE}.manager-personal.bak`;
const FORK_215_JOURNAL = ".switch-recovery.enc";

/**
 * Every lock a switch takes, in Claude Code's acquisition order: credentials
 * (primary, legacy), then config. One fixed order for every caller, so two of
 * our own writers can never deadlock each other.
 */
const SWITCH_LOCKS = [...CREDENTIAL_LOCKS, CONFIG_LOCK];

/**
 * The only top-level `~/.claude.json` keys that say which account the CLI
 * runs as. A switch swaps these and nothing else.
 */
const IDENTITY_KEYS = ["oauthAccount", "userID"] as const;
type IdentityKeys = Partial<Record<(typeof IDENTITY_KEYS)[number], unknown>>;

/**
 * How long a credentials change may stay newer than `~/.claude.json` before
 * we stop expecting `/login` to follow it with the new identity. The CLI
 * writes the tokens, fetches the profile over the network, then writes
 * `oauthAccount` — seconds on a slow link. 30s leaves ample margin while
 * holding off a plain token refresh (which never rewrites the identity) only
 * briefly.
 */
const IDENTITY_SETTLE_MS = 30_000;

/** The journal must be this old before the sweep treats its switch as dead. */
const INTERRUPTED_SWITCH_MIN_AGE_MS = 60_000;

/** Validated vault directory of one slot. Linked slots are refused. */
function slotDirectory(slug: string): string {
  if (!/^[a-z0-9_-]+$/.test(slug)) throw new Error("Invalid account profile identifier.");
  const directory = path.join(getProfileDirectory(), slug);
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) throw new Error("Linked account profiles are not supported.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return directory;
}

/** Whether a slot holds a snapshot (current single file, or a legacy pair). */
function slotHasSnapshot(slotDir: string): boolean {
  return fs.existsSync(path.join(slotDir, SNAPSHOT_FILE)) ||
    (fs.existsSync(path.join(slotDir, ".claude.json")) && fs.existsSync(path.join(slotDir, ".credentials.json")));
}

/**
 * `~/.claude.json`, read fresh — never from the mtime cache, because callers
 * hold the config lock and must merge into exactly what is on disk now —
 * under the shared refusal rule (readJsonObjectForWrite).
 *   - `config: null` — nothing there: the file does not exist, or is empty
 *                      and has stayed so past the settle window. Either way
 *                      there is no identity to keep or judge.
 *   - `ok: false`   — refused: emptied by a rewrite in progress, unreadable,
 *                     or not a JSON object. Never a reason to substitute
 *                     something else for the user's config.
 */
type LiveConfigRead =
  | { ok: true; config: Record<string, unknown> | null }
  | { ok: false; detail: string };

function readLiveConfig(): LiveConfigRead {
  const read = readJsonObjectForWrite(CLAUDE_JSON_FILE);
  if (!read.ok) return { ok: false, detail: describeReadRefusal("~/.claude.json", read) };
  const empty = read.raw === null || read.raw.trim() === "";
  return { ok: true, config: empty ? null : read.data };
}

function pickIdentity(config: Record<string, unknown>): IdentityKeys {
  const out: IdentityKeys = {};
  for (const key of IDENTITY_KEYS) {
    if (config[key] !== undefined) out[key] = config[key];
  }
  return out;
}

/** `config` carrying exactly `identity`'s keys: present ones set, absent ones removed. */
function withIdentity(
  config: Record<string, unknown>,
  identity: IdentityKeys,
): Record<string, unknown> {
  const out = { ...config };
  for (const key of IDENTITY_KEYS) {
    if (identity[key] === undefined) delete out[key];
    else out[key] = identity[key];
  }
  return out;
}

function serializeConfig(config: Record<string, unknown>): string {
  return JSON.stringify(config, null, 2);
}

/** Public per-profile metadata for the webview. Never contains tokens. */
export interface SavedProfile {
  /** URL-safe slug used as the directory name. Unique per profile. */
  slug: string;
  /** User-provided label. Displayed as the card title fallback. */
  label: string;
  /** Captured email at save time (for display + disambiguation). */
  email: string;
  /** Captured organization name (empty for personal accounts). */
  organizationName: string;
  /** Subscription tier captured when the snapshot was taken. */
  subscriptionType: string;
  /** ISO timestamp the snapshot was written. */
  savedAt: string;
  /** OAuth token expiry (ms epoch) from the snapshot. 0 if missing. */
  tokenExpiresAt: number;
  /**
   * When the snapshot's refresh token stops working (ms epoch), 0 if the
   * CLI did not record it. Past this the slot cannot sign in at all — the
   * access-token expiry above only means "will refresh on next use".
   */
  refreshTokenExpiresAt: number;
  /**
   * SHA-256 of the snapshot's `claudeAiOauth` tokens (see `tokenHash`).
   * Used as the primary (exact) match when detecting which profile
   * matches the live credentials. Secondary matchers (userID, email)
   * cover the common case where Claude CLI has rotated the token since
   * the snapshot was written, so hashes diverge but identity is stable.
   */
  credentialsHash: string;
  /**
   * Anthropic `userID` captured from the snapshot's `.claude.json`.
   * Device-stable (same value across accounts on one machine), NOT
   * account-distinct; only ever matched together with an email.
   */
  userID: string;
  /**
   * `oauthAccount.accountUuid` from the snapshot's `.claude.json` —
   * Anthropic's per-account UUID. Account-distinct and stable across
   * token rotations, so this is the primary identity key for both
   * `getActiveProfileSlug` matching and `saveProfile` dedupe. Empty
   * for snapshots taken before this field was introduced.
   */
  accountUuid: string;
}

/** Live-account identity extracted from `.claude.json` or the access token. */
interface LiveIdentity {
  /** `oauthAccount.accountUuid` — primary, account-distinct. */
  accountUuid: string;
  /** Top-level `userID` — device-stable; secondary matcher only. */
  userID: string;
  /** `oauthAccount.emailAddress`. Lowercase comparisons in matchers. */
  email: string;
}

/**
 * Slugify a free-form label into a safe directory name. Keeps letters,
 * digits, dash, and underscore; collapses other runs into `-`.
 */
function slugify(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "profile";
}

/**
 * SHA-256 of a credentials blob's `claudeAiOauth` — the account's tokens and
 * nothing else. Slot matching keys on this rather than on the whole blob
 * because the rest (`mcpOAuth` above all) is machine state that changes
 * whenever an MCP connector signs in, and a switch writes the slot's
 * `claudeAiOauth` into the live blob without the slot's other keys. Falls
 * back to the raw bytes for a blob that does not parse.
 */
function tokenHash(credsRaw: string): string {
  try {
    const parsed = JSON.parse(credsRaw) as { claudeAiOauth?: unknown };
    return hashCredentials(JSON.stringify(parsed.claudeAiOauth ?? null));
  } catch {
    return hashCredentials(credsRaw);
  }
}

/** `tokenHash` of the live credentials, comparable to `SavedProfile.credentialsHash`. */
export function liveTokenHash(): string | undefined {
  const live = readCredentials();
  return live ? tokenHash(live.raw) : undefined;
}

/**
 * Read the live identity in a race-safe way: read credentials, read
 * .claude.json, re-read credentials. If credentials moved between the
 * pre- and post-read (Claude CLI mid-refresh, profile switch in flight),
 * retry once. Returns a refusal when nobody is signed in, or when the
 * macOS Keychain cannot be read — a snapshot taken from the fallback file
 * then could save a stale account's tokens.
 *
 * Without this, `saveProfile` could capture claude.json with one
 * token generation and credentials with another, producing a
 * snapshot that never matches either identity cleanly.
 */
function readLivePairRaceSafe():
  | { ok: true; claudeJsonRaw: string; credsRaw: string; source: CredentialsSource }
  | { ok: false; error: ProfileError; detail?: string } {
  const noAccount = { ok: false as const, error: "no-active-account" as const };
  const pending = pendingSwitchRefusal();
  if (pending) return pending;
  // Fresh reads: through the Keychain cache, pre and post would be the
  // same cached value and the race check would compare it with itself.
  const read = (): LiveCredentials | { ok: false; error: ProfileError; detail?: string } => {
    const status = readCredentialsForWrite();
    if (status.state === "ok") return status.live;
    if (status.state === "keychain-unavailable") {
      return { ok: false, error: "keychain-unavailable", detail: KEYCHAIN_UNAVAILABLE_MESSAGE };
    }
    if (status.state === "transient") {
      return { ok: false, error: "unreadable-source", detail: "Claude's current credentials could not be read. Retry after login finishes. The current login was not replaced." };
    }
    return noAccount;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const pre = read();
    if ("ok" in pre) return pre;
    const claudeJsonRaw = readClaudeJsonRaw();
    if (claudeJsonRaw === null || !claudeJsonRaw.trim()) return noAccount;
    const post = read();
    if ("ok" in post) return post;
    if (post.hash === pre.hash && readClaudeJsonRaw() === claudeJsonRaw) {
      return { ok: true, claudeJsonRaw, credsRaw: post.raw, source: post.source };
    }
    // Token rotated mid-read; retry once.
  }
  return noAccount;
}

/** Parse identity fields from a `.claude.json` payload. */
function extractIdentity(claudeJsonRaw: string): LiveIdentity {
  try {
    const parsed = JSON.parse(claudeJsonRaw) as Record<string, unknown>;
    const oauth = parsed.oauthAccount as Record<string, unknown> | undefined;
    const email = typeof oauth?.emailAddress === "string" ? oauth.emailAddress : "";
    const accountUuid = typeof oauth?.accountUuid === "string" ? oauth.accountUuid : "";
    const userID = typeof parsed.userID === "string" ? parsed.userID : "";
    return { accountUuid, userID, email };
  } catch {
    return { accountUuid: "", userID: "", email: "" };
  }
}

/**
 * Decode a JWT access token's payload (no signature verification — we
 * only need the claims for identity correlation, not auth). Returns
 * null on any parse failure; callers fall back to other identity
 * sources.
 *
 * Why this exists: during Claude CLI's `/login` flow, `.credentials.json`
 * is rewritten with the new tokens BEFORE `.claude.json` gets the new
 * `oauthAccount` + `userID` blocks. The JWT inside `.credentials.json` is
 * always current; trusting it sidesteps the file-write ordering entirely.
 */
function extractIdentityFromToken(credsRaw: string): LiveIdentity | null {
  try {
    const parsed = JSON.parse(credsRaw) as { claudeAiOauth?: { accessToken?: string } };
    const token = parsed.claudeAiOauth?.accessToken;
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length < 2) return null;
    const payload = Buffer.from(parts[1], "base64url").toString("utf-8");
    const claims = JSON.parse(payload) as Record<string, unknown>;
    const accountUuid =
      (typeof claims.account_uuid === "string" && claims.account_uuid) || "";
    const userID =
      (typeof claims.sub === "string" && claims.sub) ||
      (typeof claims.user_id === "string" && claims.user_id) ||
      "";
    const email =
      (typeof claims.email === "string" && claims.email) ||
      (typeof claims.email_address === "string" && claims.email_address) ||
      "";
    if (!accountUuid && !userID && !email) return null;
    return { accountUuid, userID, email };
  } catch {
    return null;
  }
}

/**
 * Identity for a live pair: token claims are authoritative for the current
 * credentials; `.claude.json` fills in what opaque tokens omit. Returns null
 * when the two explicitly disagree — a login can update credentials before
 * its identity metadata, and pairing a new token with the previous account's
 * identity would file it under the wrong name. JWT `sub` and the config
 * `userID` mean different things, so only UUID and email are compared.
 */
function identityOfPair(credsRaw: string, claudeJsonRaw: string): LiveIdentity | null {
  const tokenIdentity = extractIdentityFromToken(credsRaw);
  const jsonIdentity = extractIdentity(claudeJsonRaw);
  if (tokenIdentity && (
    (tokenIdentity.accountUuid && jsonIdentity.accountUuid && tokenIdentity.accountUuid !== jsonIdentity.accountUuid) ||
    (tokenIdentity.email && jsonIdentity.email && tokenIdentity.email.toLowerCase() !== jsonIdentity.email.toLowerCase())
  )) return null;
  return {
    accountUuid: tokenIdentity?.accountUuid || jsonIdentity.accountUuid,
    userID: tokenIdentity?.userID || jsonIdentity.userID,
    email: tokenIdentity?.email || jsonIdentity.email,
  };
}

/** Same account: UUIDs decide when either side has one; otherwise both emails must agree. */
function sameIdentity(a: LiveIdentity, b: LiveIdentity): boolean {
  if (a.accountUuid || b.accountUuid) return !!a.accountUuid && a.accountUuid === b.accountUuid;
  return !!a.email && !!b.email && a.email.toLowerCase() === b.email.toLowerCase();
}

/**
 * An epoch timestamp in ms, accepting seconds too. Claude Code writes ms,
 * but nothing guarantees the refresh-token expiry keeps that unit; any
 * value below 1e12 (September 2001 in ms) can only be seconds.
 */
function toEpochMs(value: number): number {
  return value > 0 && value < 1e12 ? value * 1000 : value;
}

/** `claudeAiOauth.expiresAt` of a credentials blob, or 0 when absent. */
function accessTokenExpiry(credsRaw: string): number {
  try {
    const expiry = (JSON.parse(credsRaw) as { claudeAiOauth?: { expiresAt?: unknown } })
      .claudeAiOauth?.expiresAt;
    return typeof expiry === "number" ? expiry : 0;
  } catch {
    return 0;
  }
}

/** Display metadata of a decrypted snapshot. Never contains tokens. */
function snapshotProfile(slug: string, snapshot: AccountSnapshot): SavedProfile {
  const identity = extractIdentity(snapshot.claudeJsonRaw);
  const config = JSON.parse(snapshot.claudeJsonRaw) as { oauthAccount?: { organizationName?: unknown } };
  const oauth = (JSON.parse(snapshot.credsRaw) as {
    claudeAiOauth?: { subscriptionType?: unknown; expiresAt?: unknown; refreshTokenExpiresAt?: unknown };
  }).claudeAiOauth;
  return {
    slug,
    label: snapshot.label || identity.email || slug,
    email: identity.email,
    organizationName: typeof config.oauthAccount?.organizationName === "string" ? config.oauthAccount.organizationName : "",
    subscriptionType: typeof oauth?.subscriptionType === "string" ? oauth.subscriptionType : "",
    savedAt: snapshot.savedAt,
    tokenExpiresAt: typeof oauth?.expiresAt === "number" ? oauth.expiresAt : 0,
    refreshTokenExpiresAt: typeof oauth?.refreshTokenExpiresAt === "number" ? toEpochMs(oauth.refreshTokenExpiresAt) : 0,
    credentialsHash: tokenHash(snapshot.credsRaw),
    userID: identity.userID,
    accountUuid: identity.accountUuid,
  };
}

/** Non-secret listing diagnostics; never contain filesystem or decryption errors. */
export interface ProfileListingIssue {
  slug: string | null;
  code: "profile-unreadable" | "storage-unavailable";
  detail: string;
}
export interface ProfileListing {
  profiles: SavedProfile[];
  issues: ProfileListingIssue[];
}

/** Read usable accounts and report stored slots that cannot be unlocked. */
export function readProfileListing(): ProfileListing {
  const profiles: SavedProfile[] = [];
  const issues: ProfileListingIssue[] = [];
  const storageUnavailable = (): ProfileListing => ({
    profiles,
    issues: [{ slug: null, code: "storage-unavailable", detail: "Saved-account storage could not be read. Existing profiles have not been changed." }],
  });
  let directory: string;
  try { directory = getProfileDirectory(); }
  catch { return storageUnavailable(); }
  let entries: string[];
  try { entries = fs.readdirSync(directory); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { profiles, issues } : storageUnavailable();
  }

  for (const slug of entries) {
    // Recovery records and unrelated files are not profile slots.
    if (!/^[a-z0-9_-]+$/.test(slug)) continue;
    try {
      const slotDir = slotDirectory(slug);
      if (!fs.statSync(slotDir).isDirectory()) continue;
      profiles.push(snapshotProfile(slug, readAccountSnapshot(slotDir)));
    } catch {
      issues.push({
        slug,
        code: "profile-unreadable",
        detail: "This saved profile is still stored, but its account snapshot could not be unlocked.",
      });
    }
  }
  profiles.sort((a, b) => a.label.localeCompare(b.label));
  issues.sort((a, b) => (a.slug ?? "").localeCompare(b.slug ?? ""));
  return { profiles, issues };
}

/** Every usable saved profile; [] when none exist or storage is unavailable. */
export function listProfiles(): SavedProfile[] {
  return readProfileListing().profiles;
}

/**
 * Names the saved account the live login last PROVABLY belonged to: its
 * tokens matched that slot byte for byte, or were saved into it, switched
 * to, or confirmed by the user. Holds a slot name only (no tokens, no
 * email) and is skipped by the listing (a dot name is never a slot).
 *
 * Opaque tokens do not say whose they are, so after a refresh the owner is
 * read from ~/.claude.json, which any Claude process may rewrite with a
 * stale account. A sync therefore writes on its own only when that file
 * still names this owner; a disagreement is either a stale writer or a
 * /login as the other account, which only the user can tell apart.
 */
const LIVE_OWNER_FILE = ".live-owner";

/** Slot the live login last provably belonged to, or null when unknown. */
export function liveOwnerSlug(): string | null {
  try {
    const file = path.join(getProfileDirectory(), LIVE_OWNER_FILE);
    // A link planted in its place is not ours: never follow it.
    if (!fs.lstatSync(file).isFile()) return null;
    const slug = fs.readFileSync(file, "utf-8").trim();
    return /^[a-z0-9_-]+$/.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

/** Record (or with null, forget) the live login's proven owner. Best effort. */
function noteLiveOwner(slug: string | null): void {
  try {
    const dir = getProfileDirectory();
    const file = path.join(dir, LIVE_OWNER_FILE);
    if (slug === null) {
      fs.rmSync(file, { force: true });
      return;
    }
    if (liveOwnerSlug() === slug) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // writeFileAtomic writes through a symlink; drop a planted one first so
    // the marker can never land outside the vault.
    try {
      if (fs.lstatSync(file).isSymbolicLink()) fs.rmSync(file, { force: true });
    } catch {
      // Absent: nothing to drop.
    }
    writeFileAtomic(file, `${slug}\n`);
  } catch {
    // Without it an unsure sync asks the user instead; nothing is lost.
  }
}

/**
 * Read the live identity, preferring the access-token claims when the
 * token is a JWT (covers the Claude CLI `/login` window where
 * credentials are rewritten before `.claude.json`). Falls back to
 * `.claude.json` for opaque tokens — Anthropic's current production
 * tokens are `sk-ant-oat01-…` opaque strings, so this is the steady-
 * state path. Returns null when no identity can be derived.
 */
function readLiveIdentity(live = readCredentials()): LiveIdentity | null {
  if (!live) return null;
  const tokenIdentity = extractIdentityFromToken(live.raw);
  if (tokenIdentity) return tokenIdentity;
  const claudeJsonRaw = readClaudeJsonRaw();
  if (claudeJsonRaw !== null) {
    const fromJson = extractIdentity(claudeJsonRaw);
    if (fromJson.accountUuid || fromJson.userID || fromJson.email) return fromJson;
  }
  return null;
}

/**
 * `accountUuid` of the account whose credentials are live right now, or
 * "" when nobody is signed in (or the credential predates the field).
 * Cheap: reads the one credential file, not every saved snapshot.
 */
export function readLiveAccountUuid(): string {
  return readLiveIdentity()?.accountUuid ?? "";
}

/**
 * Return the slug of the profile that matches the live credentials, or
 * null when none do. Match cascade:
 *   1. account-token hash (byte-identical = same snapshot)
 *   2. accountUuid (Anthropic per-account UUID; account-distinct)
 *   3. userID + email cross-check (legacy snapshots)
 *   4. email (oldest snapshots, pre-userID storage)
 */
export function getActiveProfileSlug(
  knownProfiles?: SavedProfile[],
): string | null {
  const live = readCredentials();
  return live ? activeProfileForCredentials(live, knownProfiles) : null;
}

function activeProfileForCredentials(live: LiveCredentials, knownProfiles?: SavedProfile[]): string | null {
  const liveHash = tokenHash(live.raw);
  const profiles = knownProfiles ?? listProfiles();

  // Pass 1: exact hash match — the only certain one, so it also records the
  // live login's owner (the panel calls this on every render).
  for (const p of profiles) {
    if (p.credentialsHash === liveHash) {
      noteLiveOwner(p.slug);
      return p.slug;
    }
  }

  const liveIdentity = readLiveIdentity(live);
  if (!liveIdentity) return null;

  // Duplicate slots resolve to the most recently saved one.
  const freshestFirst = (a: SavedProfile, b: SavedProfile): number => {
    const at = Date.parse(a.savedAt || "") || 0;
    const bt = Date.parse(b.savedAt || "") || 0;
    return bt - at;
  };

  // Stage 2: accountUuid match — primary identity.
  if (liveIdentity.accountUuid) {
    const candidates = profiles
      .filter((p) => p.accountUuid && p.accountUuid === liveIdentity.accountUuid)
      .sort(freshestFirst);
    if (candidates[0]) return candidates[0].slug;
  }

  // Stage 3: userID + email for legacy snapshots that predate accountUuid
  // storage. userID is device-stable, so it never matches without an email
  // on both sides: a slot saved without any account identity would
  // otherwise claim every account signed in on this machine.
  if (liveIdentity.userID && liveIdentity.email) {
    const emailLower = liveIdentity.email.toLowerCase();
    const candidates = profiles
      .filter((p) => !p.accountUuid && p.userID === liveIdentity.userID &&
        !!p.email && p.email.toLowerCase() === emailLower)
      .sort(freshestFirst);
    if (candidates[0]) return candidates[0].slug;
  }

  // Stage 4: email-only match (snapshots saved before any id storage).
  if (liveIdentity.email) {
    const emailLower = liveIdentity.email.toLowerCase();
    const candidates = profiles
      .filter((p) => {
        // A matching email cannot override two different known account IDs.
        if (liveIdentity.accountUuid && p.accountUuid && p.accountUuid !== liveIdentity.accountUuid) return false;
        return p.email && p.email.toLowerCase() === emailLower;
      })
      .sort(freshestFirst);
    if (candidates[0]) return candidates[0].slug;
  }

  return null;
}

/** Error codes returned from write operations. Keeps UI text stable. */
export type ProfileError =
  | "no-active-account"
  /** Switching away would discard a login that has no saved profile. */
  | "unsaved-active-account"
  | "slug-exists"
  | "slot-missing"
  | "copy-failed"
  | "unreadable-source"
  | "already-saved"
  /** The live login and Claude's account information name different accounts. */
  | "account-mismatch"
  /** Claude has not written this login's account information yet. */
  | "identity-incomplete"
  /** The tokens' owner cannot be established locally; the user must confirm. */
  | "identity-unverified"
  /** The login changed while a confirmation was open. */
  | "stale-confirmation"
  /** A 2.15.x switch recovery record is still on disk. */
  | "recovery-required"
  /** Claude Code holds a lock on the files a switch writes (see claudeLocks). */
  | "locked"
  /** Live `~/.claude.json` or credentials exist but cannot be parsed; writing would clobber them. */
  | "live-unreadable"
  /** The live tokens are an older generation than the slot already holds. */
  | "stale-source"
  /** Live tokens just changed and their owner is not yet certain (see syncActiveProfile). */
  | "identity-settling"
  /** macOS Keychain locked or unreachable: a write would act on a stale fallback file. */
  | "keychain-unavailable"
  /** A switch journal exists: identity and tokens may belong to different accounts. */
  | "switch-interrupted";

export type ProfileResult<T> = { ok: true; data: T } | { ok: false; error: ProfileError; detail?: string };

/** Refusal while the personal fork's 2.15.x recovery record is on disk (not replayed here). */
function forkRecoveryRefusal(): { ok: false; error: ProfileError; detail: string } | null {
  let forkRecovery = fs.existsSync(FORK_215_CONFIG_BACKUP);
  try { forkRecovery ||= fs.existsSync(path.join(getProfileDirectory(), FORK_215_JOURNAL)); }
  catch { /* No vault: the vault-backed operations report that themselves. */ }
  if (!forkRecovery) return null;
  return {
    ok: false,
    error: "recovery-required",
    detail: "An account switch started by version 2.15 was interrupted and its recovery record is still on disk. Reinstall 2.15.15 once to let it finish recovery, then update again. No login was changed.",
  };
}

/**
 * Refusal while an earlier switch is unresolved: this engine's journal, or
 * the personal fork's 2.15.x recovery record. Saves, updates and syncs
 * refuse on both; a switch refuses only on the 2.15 record, because under
 * the locks it carries this engine's journal forward and resolves it.
 */
function pendingSwitchRefusal(): { ok: false; error: ProfileError; detail: string } | null {
  const fork = forkRecoveryRefusal();
  if (fork) return fork;
  if (switchInProgress()) {
    return {
      ok: false,
      error: "switch-interrupted",
      detail: "An account switch is in progress or was interrupted. Try again in a moment, or reopen the panel to recover it",
    };
  }
  return null;
}

/**
 * Snapshot the current `~/.claude.json` + credentials into a new encrypted
 * slot. Fails when no active account exists, when Claude has not finished
 * writing the account's identity, when the identity sources disagree, or
 * when a slot already exists for the live account.
 */
export function saveProfile(label: string): ProfileResult<SavedProfile> {
  const trimmed = label.trim();
  if (!trimmed) {
    return { ok: false, error: "copy-failed", detail: "Label is empty" };
  }

  const pair = readLivePairRaceSafe();
  if (!pair.ok) return pair;
  const { claudeJsonRaw, credsRaw } = pair;

  const identity = identityOfPair(credsRaw, claudeJsonRaw);
  if (!identity) {
    return {
      ok: false,
      error: "account-mismatch",
      detail: "The current login and Claude's account information do not match. Finish signing in, then retry saving this account. No saved profile was changed.",
    };
  }
  // Without an account UUID or email the snapshot can never be matched back
  // to its login, and switching to it could not name the account it restores.
  if (!identity.accountUuid && !identity.email) {
    return {
      ok: false,
      error: "identity-incomplete",
      detail: "Claude has not saved this login's account details yet. Finish signing in (or start Claude once), then save again. No saved profile was changed.",
    };
  }

  let listing: ProfileListing;
  try {
    getProfileDirectory();
    listing = readProfileListing();
  } catch {
    return { ok: false, error: "copy-failed", detail: "Encrypted account storage is unavailable. Reload VS Code to unlock it." };
  }
  const existing = listing.profiles.find((p) => {
    if (identity.accountUuid && p.accountUuid) {
      // Known different accounts must stay separate even if email/device ID match.
      return identity.accountUuid === p.accountUuid;
    }
    // userID is device-stable: only the email can tell accounts apart here.
    return !!identity.email && !!p.email && p.email.toLowerCase() === identity.email.toLowerCase();
  });
  if (existing) {
    return { ok: false, error: "already-saved", detail: existing.slug };
  }

  const base = slugify(trimmed);
  let slug = base;
  let attempt = 2;
  try {
    fs.mkdirSync(getProfileDirectory(), { recursive: true, mode: 0o700 });
    while (fs.existsSync(slotDirectory(slug))) {
      slug = `${base}-${attempt++}`;
      if (attempt > 99) {
        return { ok: false, error: "slug-exists", detail: base };
      }
    }
    const slotDir = slotDirectory(slug);
    // Exclusive allocation avoids another window reusing this slot between exists/mkdir.
    fs.mkdirSync(slotDir, { mode: 0o700 });
    const snapshot: AccountSnapshot = { version: 2, claudeJsonRaw, credsRaw, label: trimmed, savedAt: new Date().toISOString() };
    writeAccountSnapshot(slotDir, snapshot);
    noteLiveOwner(slug);
    return { ok: true, data: snapshotProfile(slug, snapshot) };
  } catch {
    return {
      ok: false,
      error: "copy-failed",
      detail: "The account operation could not complete. Check storage access and sign in again if necessary.",
    };
  }
}

/** A user confirmation is bound to the exact live pair AND saved generation. */
export interface ProfileUpdateApproval {
  slug: string;
  liveHash: string;
  configHash: string;
  savedHash: string;
}
function approvalFor(slug: string, pair: { claudeJsonRaw: string; credsRaw: string }, saved: AccountSnapshot): ProfileUpdateApproval {
  return { slug, liveHash: hashCredentials(pair.credsRaw), configHash: hashCredentials(pair.claudeJsonRaw), savedHash: hashCredentials(JSON.stringify(saved)) };
}
/**
 * Fork: the answer is bound to the tokens and the saved generation, not to
 * every byte of ~/.claude.json. Running Claude processes rewrite that file
 * constantly (counters, project lists), so binding to it refused most
 * answers given while Claude was open. The account it names is checked
 * again at write time (snapshotIntoSlot: account-mismatch), and the
 * snapshot stores the file as read then.
 */
function sameApproval(a: ProfileUpdateApproval, b: ProfileUpdateApproval): boolean {
  return a.slug === b.slug && a.liveHash === b.liveHash && a.savedHash === b.savedHash;
}
/** Equal access/refresh tokens establish continuity. Two new opaque tokens do not. */
function sameTokenLineage(a: string, b: string): boolean {
  try {
    const left = JSON.parse(a).claudeAiOauth;
    const right = JSON.parse(b).claudeAiOauth;
    return ["accessToken", "refreshToken"].some((name) => typeof left?.[name] === "string" && left[name].length > 0 && left[name] === right?.[name]);
  } catch { return false; }
}

/**
 * Whether the live tokens provably belong to `slug` without asking:
 *   - same token lineage as the slot (a token carried over), or
 *   - the owner is settled (identityVouchesFor) AND either the token names
 *     its own account (JWT, already checked against the slot) or the slot
 *     is the live login's recorded owner (LIVE_OWNER_FILE).
 * A slot that ~/.claude.json alone names is never enough: a stale writer
 * and a /login as that account look the same on disk.
 */
function ownershipProven(slug: string, savedCredsRaw: string, liveCredsRaw: string): boolean {
  if (sameTokenLineage(savedCredsRaw, liveCredsRaw)) return true;
  const live = readCredentials();
  if (!live || live.hash !== hashCredentials(liveCredsRaw)) return false;
  if (identityVouchesFor(live) !== true) return false;
  if (extractIdentityFromToken(liveCredsRaw)) return true;
  return liveOwnerSlug() === slug;
}

/** Capture the exact state a "Confirm same account" answer will approve. */
export function captureProfileUpdate(slug: string): ProfileResult<ProfileUpdateApproval> {
  const pair = readLivePairRaceSafe();
  if (!pair.ok) return pair;
  try {
    const saved = readAccountSnapshot(slotDirectory(slug));
    if (!sameIdentity(extractIdentity(saved.claudeJsonRaw), extractIdentity(pair.claudeJsonRaw))) {
      return { ok: false, error: "account-mismatch", detail: "The current account no longer matches this saved profile. Reopen the account picker." };
    }
    return { ok: true, data: approvalFor(slug, pair, saved) };
  } catch { return { ok: false, error: "unreadable-source", detail: "The saved account could not be read." }; }
}

/**
 * Overwrite an existing slot with the current live credentials ("Update
 * snapshot"). Refuses another account's login. When the tokens changed so
 * recently that their owner is not yet certain (see `identityVouchesFor`),
 * a hash-bound user confirmation is required.
 */
export function updateProfile(slug: string, approval?: ProfileUpdateApproval): ProfileResult<SavedProfile> {
  return snapshotIntoSlot(slug, null, approval ?? "confirm-if-unsure");
}

/**
 * `updateProfile`, optionally pinned to credentials already judged: with
 * `judgedHash`, the write is abandoned if the live pair read here is not
 * those exact bytes, so a change between judging and writing can never
 * slip a different account's tokens into the slot.
 */
function snapshotIntoSlot(
  slug: string,
  judgedHash: string | null,
  approval: ProfileUpdateApproval | "confirm-if-unsure" | "already-judged",
): ProfileResult<SavedProfile> {
  let slotDir: string;
  try {
    slotDir = slotDirectory(slug);
    if (!slotHasSnapshot(slotDir)) return { ok: false, error: "slot-missing", detail: slug };
  } catch {
    return { ok: false, error: "copy-failed", detail: "Encrypted account storage is unavailable. Reload VS Code to unlock it." };
  }

  const pair = readLivePairRaceSafe();
  if (!pair.ok) return pair;
  const { claudeJsonRaw, credsRaw } = pair;
  if (judgedHash !== null && hashCredentials(credsRaw) !== judgedHash) {
    return {
      ok: false,
      error: "identity-settling",
      detail: "The credentials changed while the profile was being updated",
    };
  }

  try {
    const saved = readAccountSnapshot(slotDir);
    const identity = identityOfPair(credsRaw, claudeJsonRaw);
    if (!identity || !sameIdentity(extractIdentity(saved.claudeJsonRaw), identity)) {
      return { ok: false, error: "account-mismatch", detail: "The current account no longer matches this saved profile. Reopen the account picker." };
    }
    if (typeof approval === "object") {
      if (!sameApproval(approval, approvalFor(slug, pair, saved))) {
        return { ok: false, error: "stale-confirmation", detail: "The account changed while confirmation was open. Nothing was saved; retry after login finishes." };
      }
    } else if (!ownershipProven(slug, saved.credsRaw, credsRaw)) {
      // Automatic sync and unconfirmed updates alike: never file tokens under
      // an account only ~/.claude.json vouches for (see LIVE_OWNER_FILE).
      return { ok: false, error: "identity-unverified", detail: "The login tokens changed and Manager cannot confirm which saved account they belong to. Confirm the account before replacing its saved login." };
    }

    // Never trade a slot's tokens for an older generation of the same login.
    // Each refresh issues an access token expiring later than the last, so
    // `expiresAt` orders generations; an older live pair (a session still
    // holding pre-refresh tokens, say) carries a refresh token the server has
    // most likely rotated away already, and saving it would brick the slot.
    const slotExpiry = accessTokenExpiry(saved.credsRaw);
    const liveExpiry = accessTokenExpiry(credsRaw);
    if (slotExpiry && liveExpiry && liveExpiry < slotExpiry) {
      return {
        ok: false,
        error: "stale-source",
        detail: "The live sign-in is older than the one already saved in this profile",
      };
    }

    const next: AccountSnapshot = { version: 2, claudeJsonRaw, credsRaw, label: saved.label, savedAt: new Date().toISOString() };
    writeAccountSnapshot(slotDir, next);
    noteLiveOwner(slug);
    return { ok: true, data: snapshotProfile(slug, next) };
  } catch (error) {
    auditAccountEvent("snapshot_failed", { stage: "outgoing_snapshot", code: safeAccountErrorCode(error), reason: "backend_failed" });
    return { ok: false, error: "copy-failed", detail: "The account snapshot could not be updated. Its previous committed snapshot was kept." };
  }
}

/** What `syncActiveProfile` did, so a watcher knows whether to look again. */
export type SyncOutcome =
  /** No saved slot belongs to the live account (or nobody is signed in). */
  | { kind: "none" }
  /** The matching slot already holds the live tokens. */
  | { kind: "current"; slug: string }
  /** The matching slot was rewritten with the live tokens. */
  | { kind: "synced"; slug: string }
  /**
   * The matching slot holds older tokens and could not be rewritten (disk
   * full, vault locked, refused). A switch must not replace this login: its
   * newest tokens exist only in the live credentials.
   */
  | { kind: "failed"; slug: string }
  /**
   * ~/.claude.json names `slug`, but nothing proves the live tokens are its
   * (see ownershipProven). Nothing was written; only the user can decide.
   */
  | { kind: "unverified"; slug: string }
  /** Not yet safe to tell whose tokens are live; ask again after `retryInMs`. */
  | { kind: "deferred"; retryInMs: number };

/**
 * Whether `~/.claude.json`'s identity can be trusted to describe `live`.
 *
 * Opaque production tokens carry no identity, so the slot to sync into comes
 * from `~/.claude.json` — and during `/login` the CLI writes the NEW tokens
 * before it writes the new `oauthAccount`. Trusting the file in that window
 * files the new account's tokens under the old account's slot. The rule:
 *   1. a token that names its own account (JWT claims) is always trusted;
 *   2. `~/.claude.json` written at or after the credentials last changed is
 *      trusted — it was updated knowing about these tokens;
 *   3. credentials that changed IDENTITY_SETTLE_MS ago or longer are trusted
 *      — `/login` would have written the new identity by now, so the change
 *      was a token refresh, which keeps the account;
 * and otherwise we wait. The identity write that ends `/login` fires the
 * account watcher again, so the wait normally ends with that event.
 */
function identityVouchesFor(live: LiveCredentials): true | { retryInMs: number } {
  if (extractIdentityFromToken(live.raw)) return true;
  const changedAt = credentialsChangedAt(live);
  let configMtime = -Infinity;
  try {
    configMtime = fs.statSync(CLAUDE_JSON_FILE).mtimeMs;
  } catch {
    // No config file: it cannot vouch for anything; only age can.
  }
  if (configMtime >= changedAt) return true;
  // Clamped at 0: a sub-millisecond file mtime can sit just past Date.now().
  const age = Math.max(0, Date.now() - changedAt);
  return age >= IDENTITY_SETTLE_MS ? true : { retryInMs: Math.ceil(IDENTITY_SETTLE_MS - age) };
}

/**
 * Re-snapshot the live credentials into whichever slot currently
 * matches them, if any. Anthropic's refresh tokens are single-use
 * rotated, so a snapshot's bytes go stale as soon as the CLI uses them.
 * Calling this on every credentials change keeps the active slot current;
 * calling it before any switch captures the outgoing slot's freshest pair.
 *
 * Writes only when the slot is known to belong to the live tokens (see
 * `identityVouchesFor`); when unsure it reports `deferred` instead, because
 * a skipped sync is caught up later while a wrong one destroys a profile.
 * Takes none of Claude Code's locks: it writes only the encrypted vault,
 * so a refresh holding them for a long time cannot starve it.
 */
export function syncActiveProfile(): SyncOutcome {
  if (pendingSwitchRefusal()) return { kind: "none" };
  const profiles = listProfiles();
  // Checked before trust, on the cheap cached read: tokens already in a slot
  // need no identity at all, and this is what keeps our own just-finished
  // switch from looking like a credentials change of unknown ownership.
  const cached = readCredentials();
  if (!cached) return { kind: "none" };
  const exact = profiles.find((p) => p.credentialsHash === tokenHash(cached.raw));
  if (exact) {
    noteLiveOwner(exact.slug);
    return { kind: "current", slug: exact.slug };
  }

  // About to judge and write: read fresh, and judge the very bytes that get
  // written. A cached read could predate a /login that has since put the
  // next account's tokens in the Keychain.
  const fresh = readCredentialsForWrite();
  if (fresh.state !== "ok") return { kind: "none" };
  const live = fresh.live;
  const freshExact = profiles.find((p) => p.credentialsHash === tokenHash(live.raw));
  if (freshExact) {
    noteLiveOwner(freshExact.slug);
    return { kind: "current", slug: freshExact.slug };
  }
  const slug = activeProfileForCredentials(live, profiles);
  if (!slug) return { kind: "none" };
  const trust = identityVouchesFor(live);
  if (trust !== true) return { kind: "deferred", retryInMs: trust.retryInMs };
  const saved = snapshotIntoSlot(slug, live.hash, "already-judged");
  if (saved.ok) return { kind: "synced", slug };
  // The slot already holds a newer generation: nothing is lost by switching.
  if (saved.error === "stale-source") return { kind: "current", slug };
  // The tokens moved under us; the next look judges the new ones.
  if (saved.error === "identity-settling") return { kind: "deferred", retryInMs: 1_000 };
  // Owner not provable: leave the slot alone; the panel offers a review.
  if (saved.error === "identity-unverified") return { kind: "unverified", slug };
  return { kind: "failed", slug };
}

/**
 * The live credentials blob with `claudeAiOauth` replaced by the slot's.
 *
 * Only `claudeAiOauth` belongs to an account. Everything else in the blob —
 * notably `mcpOAuth`, the tokens of every MCP connector the user has
 * authorised — is machine state; swapping it from a snapshot would drop the
 * connectors added since and resurrect refresh tokens already consumed.
 * Returns null when live credentials exist but cannot be parsed.
 */
function mergeAccountTokens(liveRaw: string | null, slotOauth: unknown): string | null {
  let base: Record<string, unknown> = {};
  if (liveRaw !== null) {
    try {
      const parsed = JSON.parse(liveRaw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      base = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return JSON.stringify({ ...base, claudeAiOauth: slotOauth });
}

/**
 * The live config with the snapshot's identity swapped in: exactly the
 * snapshot's identity keys, present ones set and absent ones removed.
 *
 * Absent keys are removed rather than kept. A snapshot saved before Claude
 * wrote `oauthAccount` must never leave the outgoing account's identity
 * beside the restored tokens — the panel would show the wrong account and
 * the next token refresh would be filed under that account's slot. Without
 * an identity Claude Code fetches it again on next launch.
 */
function mergeSnapshotIdentity(
  live: Record<string, unknown>,
  snap: Record<string, unknown>,
): Record<string, unknown> {
  return withIdentity(live, pickIdentity(snap));
}

/** On-disk shape of SWITCH_JOURNAL. */
interface SwitchJournal {
  claudeManagerSwitch: 1;
  /** The outgoing identity keys, exactly as they were. */
  previous: IdentityKeys;
  /** The identity keys the switch wrote. */
  target: IdentityKeys;
  /** `tokenHash` of the credentials being replaced. */
  previousTokenHash: string;
  /** `tokenHash` of the credentials the switch was about to write. */
  targetTokenHash: string;
}

/**
 * Put `previous` back as the identity in `~/.claude.json`, touching no other
 * key. Restoring a whole earlier copy instead would roll back every project
 * trust decision and MCP approval recorded since it was taken.
 */
function restoreIdentity(previous: IdentityKeys): ProfileResult<null> {
  const live = readLiveConfig();
  if (!live.ok) return { ok: false, error: "live-unreadable", detail: live.detail };
  try {
    writeFileAtomic(CLAUDE_JSON_FILE, serializeConfig(withIdentity(live.config ?? {}, previous)));
    return { ok: true, data: null };
  } catch (err) {
    return { ok: false, error: "copy-failed", detail: (err as Error).message };
  }
}

/**
 * Whether a switch journal is on disk: a switch is mid-flight (another
 * window, under the locks) or died, possibly with a failed rollback. Either
 * way `~/.claude.json` and the live tokens may name different accounts
 * until it is resolved.
 */
function switchInProgress(): boolean {
  return fs.existsSync(SWITCH_JOURNAL);
}

function removeQuietly(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; a leftover journal is surfaced by the sweep.
  }
}

/**
 * The swap itself. Runs under SWITCH_LOCKS, so Claude Code cannot refresh
 * the tokens or rewrite `~/.claude.json` between our reads and our writes.
 */
function swapUnderLocks(slug: string, target: TargetSnapshot): ProfileResult<AccountSnapshot> {
  let { snapshot, snap, slotOauth } = target;
  // Refuse up front behind a locked Keychain: every read below would fall
  // back to a file the CLI is not using. This read also refills the
  // Keychain cache before the sync below reads through it.
  if (readCredentialsForWrite().state === "keychain-unavailable") {
    auditAccountEvent("switch_preflight_failed", { stage: "preflight", reason: "transient_store" });
    return { ok: false, error: "keychain-unavailable", detail: KEYCHAIN_UNAVAILABLE_MESSAGE };
  }

  // Capture the outgoing account's freshest tokens into its slot before we
  // replace the live identity. Without this, any rotation that happened
  // while it was active stays only in the live credentials, and switching
  // back to it later restores a server-revoked refresh token (401).
  auditAccountEvent("save_current_started", { stage: "outgoing_snapshot" });
  let outgoing: SyncOutcome;
  try {
    outgoing = syncActiveProfile();
  } catch (error) {
    // Fail closed: an unknown outcome may mean the newest tokens are unsaved.
    auditAccountEvent("save_current_failed", { stage: "outgoing_snapshot", code: safeAccountErrorCode(error) });
    return {
      ok: false,
      error: "copy-failed",
      detail: "The current account's latest login could not be saved, so it was not replaced. No account switch was made. Try again",
    };
  }
  if (outgoing.kind === "unverified") {
    auditAccountEvent("save_current_failed", { stage: "outgoing_snapshot", code: "identity-unverified", reason: "identity_changed" });
    return {
      ok: false,
      error: "identity-unverified",
      detail: "The signed-in login changed and Manager cannot confirm which saved account it belongs to. No account switch was made.",
    };
  }
  if (outgoing.kind === "deferred") {
    // Swapping now would either skip that capture or file these tokens
    // under the wrong account. A few seconds' wait costs neither.
    auditAccountEvent("save_current_failed", { stage: "outgoing_snapshot", reason: "identity_changed" });
    return {
      ok: false,
      error: "identity-settling",
      detail: "Claude Code just changed the signed-in account's tokens. Try again in a few seconds",
    };
  }
  if (outgoing.kind === "failed") {
    // Its slot still holds older tokens whose refresh token the server has
    // most likely rotated away; replacing the live login now would leave
    // no working copy of this account anywhere.
    auditAccountEvent("save_current_failed", { stage: "outgoing_snapshot", reason: "backend_failed" });
    return {
      ok: false,
      error: "copy-failed",
      detail: "The current account's latest login could not be saved, so it was not replaced. No account switch was made. Check storage access and try again",
    };
  }

  // Read past the Keychain cache: under the credential locks this is the
  // pair we are about to replace, and the cache may predate a refresh.
  const credsBefore = readCredentialsForWrite();
  if (credsBefore.state === "keychain-unavailable") {
    return { ok: false, error: "keychain-unavailable", detail: KEYCHAIN_UNAVAILABLE_MESSAGE };
  }
  if (credsBefore.state === "transient") {
    auditAccountEvent("switch_preflight_failed", { stage: "preflight", code: "unreadable-source", reason: "transient_store" });
    return {
      ok: false,
      error: "live-unreadable",
      detail: "Claude Code's credentials are momentarily unreadable. No account switch was made. Try again in a moment",
    };
  }

  // A journal left by a switch that died blocks the sync above (the identity
  // may not match the tokens), so the live login's newest tokens may be in
  // no slot. Carrying the journal forward is only safe when they are. A
  // journal that is unreadable right now or from a newer version also
  // refuses: it may describe a switch to recover. (switchProfile has already
  // let the recovery check remove one that no longer applies, or that is
  // damaged beyond describing anything.)
  if (switchInProgress() && credsBefore.state === "ok" &&
      !listProfiles().some((p) => p.credentialsHash === tokenHash(credsBefore.live.raw))) {
    auditAccountEvent("switch_preflight_failed", { stage: "preflight", code: "switch-interrupted", reason: "required" });
    return {
      ok: false,
      error: "switch-interrupted",
      detail: "An earlier account switch was interrupted or is still running, and the current login has changes that are not saved yet. Wait a minute and try again; if this repeats, reload the VS Code window so Manager can offer to recover it. No account switch was made.",
    };
  }

  // Never replace a login that has no saved profile: the user could not get
  // back to it without signing in again. Saved means a slot already holds
  // these exact tokens or belongs to their account (the sync above has
  // brought that slot up to date).
  let outgoingSlug: string | null = null;
  if (credsBefore.state === "ok") {
    outgoingSlug = outgoing.kind === "current" || outgoing.kind === "synced"
      ? outgoing.slug
      : activeProfileForCredentials(credsBefore.live);
    if (!outgoingSlug) {
      auditAccountEvent("switch_preflight_failed", { stage: "outgoing_snapshot", code: "unsaved-active-account", reason: "unsaved" });
      return {
        ok: false,
        error: "unsaved-active-account",
        detail: "Save the current account as a profile before switching so you can return to it. No account switch was made.",
      };
    }
    // Fork: a sync that did nothing ("none": a read failed for a moment, or
    // a journal blocked it) leaves a slot matched by account name holding
    // older tokens, whose refresh token the server has most likely rotated
    // away. Replacing the live login now would lose the only working copy.
    const liveHash = tokenHash(credsBefore.live.raw);
    if (outgoing.kind === "none" &&
        !listProfiles().some((p) => p.slug === outgoingSlug && p.credentialsHash === liveHash)) {
      auditAccountEvent("save_current_failed", { stage: "outgoing_snapshot", reason: "backend_failed" });
      return {
        ok: false,
        error: "copy-failed",
        detail: "The current account's latest login could not be saved just now, so it was not replaced. No account switch was made. Try again in a moment",
      };
    }
  }
  auditAccountEvent("save_current_completed", { stage: "outgoing_snapshot",
    reason: outgoing.kind === "synced" ? "saved" : "saved_snapshot_kept" });

  // Reselecting the active account (identity repair): the sync above may have
  // just written newer tokens into this very slot. The copy read before the
  // locks would put back a refresh token the server has already rotated.
  if (outgoingSlug === slug) {
    try {
      ({ snapshot, snap, slotOauth } = readTargetSnapshot(slug));
    } catch (err) {
      auditAccountEvent("target_read_failed", { stage: "target_snapshot", code: safeAccountErrorCode(err), reason: "unreadable" });
      return { ok: false, error: "unreadable-source", detail: TARGET_UNREADABLE };
    }
  }

  const config = readLiveConfig();
  if (!config.ok) {
    auditAccountEvent("switch_preflight_failed", { stage: "preflight", code: "unreadable-source", reason: "unreadable" });
    return { ok: false, error: "live-unreadable", detail: config.detail };
  }

  // A blob without an account token still lives somewhere (often holding
  // only `mcpOAuth`): write into that store and merge into its bytes.
  const liveCreds = credsBefore.state === "missing" ? null : credsBefore.live;
  const newCredsRaw = mergeAccountTokens(liveCreds?.raw ?? null, slotOauth);
  if (newCredsRaw === null) {
    return {
      ok: false,
      error: "live-unreadable",
      detail: "The live credentials are not valid JSON, so the switch would lose your MCP sign-ins",
    };
  }
  // Pin the store the live account uses; switching it mid-flight would be
  // a user-visible surprise.
  const targetSource: CredentialsSource = liveCreds ? liveCreds.source : defaultTargetSource();

  // A genuinely absent config (fresh install, or the user removed it) gets
  // the identity keys alone. The snapshot's other keys are frozen at save
  // time — copying them in would silently re-grant project trust and MCP
  // approvals the user may have revoked since.
  const mergedConfig = mergeSnapshotIdentity(config.config ?? {}, snap);
  auditAccountEvent("switch_preflight_completed", { stage: "preflight",
    reason: outgoingSlug === slug ? "already_active" : undefined });

  // Journal first: if we die between the two writes below, the startup
  // sweep can put the outgoing identity back to match the tokens that never
  // got replaced. A journal already on disk (we hold the locks, so not
  // another window's) is an earlier switch that died: its `previous` pair
  // is still the truth about the live tokens, so carry it forward.
  const earlier = readBackup(SWITCH_JOURNAL, false);
  const ownIdentity = pickIdentity(config.config ?? {});
  const journal: SwitchJournal = {
    claudeManagerSwitch: 1,
    previous: earlier ? earlier.previous : ownIdentity,
    target: pickIdentity(mergedConfig),
    previousTokenHash: earlier
      ? earlier.previousTokenHash
      : credsBefore.state === "ok"
        ? tokenHash(credsBefore.live.raw)
        : "",
    targetTokenHash: tokenHash(newCredsRaw),
  };
  const earlierRaw = earlier ? fs.readFileSync(SWITCH_JOURNAL, "utf-8") : null;
  /** Leave the journal as this switch found it: the earlier one, or none. */
  const resetJournal = (): void => {
    if (earlierRaw === null) {
      removeQuietly(SWITCH_JOURNAL);
      return;
    }
    try {
      writeFileAtomic(SWITCH_JOURNAL, earlierRaw);
    } catch {
      // Ours carries the same `previous` pair; recovery is still offered.
    }
  };
  auditAccountEvent("apply_started", { stage: "config_replace" });
  try {
    writeFileAtomic(SWITCH_JOURNAL, JSON.stringify(journal, null, 2));
    writeFileAtomic(CLAUDE_JSON_FILE, serializeConfig(mergedConfig));
  } catch (err) {
    resetJournal();
    auditAccountEvent("apply_failed", { stage: "config_replace", code: safeAccountErrorCode(err), reason: "backend_failed" });
    return { ok: false, error: "copy-failed", detail: (err as Error).message };
  }

  /**
   * Undo the identity write, back to what this switch found. The journal
   * goes only once the undo has landed: if it fails, the journal is what
   * lets the next start offer the recovery, and the returned detail says so.
   */
  const rollBack = (detail: string): string => {
    auditAccountEvent("rollback_started", { stage: "rollback" });
    let undone: boolean;
    if (config.config === null) {
      try {
        fs.rmSync(CLAUDE_JSON_FILE, { force: true });
        undone = true;
      } catch {
        undone = false;
      }
    } else {
      undone = restoreIdentity(ownIdentity).ok;
    }
    if (undone) {
      resetJournal();
      auditAccountEvent("rollback_completed", { stage: "rollback", reason: "restored" });
      return detail;
    }
    auditAccountEvent("rollback_failed", { stage: "rollback", reason: "required" });
    return `${detail.replace(/\.$/, "")}. ~/.claude.json could not be put back, so it may name a different account than the one signed in; Claude Code Manager will offer to recover it the next time it starts.`;
  };

  // Last look before overwriting the tokens. A writer that ignores the
  // locks may have rotated them since we read; overwriting would discard a
  // refresh token the server has already rotated away from ours.
  const credsNow = readCredentialsForWrite();
  const nowHash =
    credsNow.state === "ok" || credsNow.state === "no-account-token" ? credsNow.live.hash : null;
  if (nowHash !== (liveCreds?.hash ?? null)) {
    auditAccountEvent("apply_failed", { stage: "credentials_write", reason: "identity_changed" });
    return {
      ok: false,
      error: "identity-settling",
      detail: rollBack("Claude Code changed its credentials during the switch. Try again in a moment"),
    };
  }

  if (!writeCredentials(newCredsRaw, targetSource)) {
    // Never leave the new identity pointing at the old account's tokens.
    auditAccountEvent("apply_failed", { stage: "credentials_write", code: "copy-failed", reason: "backend_failed" });
    return {
      ok: false,
      error: "copy-failed",
      detail: rollBack(`Failed to write credentials to ${targetSource.kind}.`),
    };
  }
  removeQuietly(SWITCH_JOURNAL);
  auditAccountEvent("apply_completed", { stage: "commit_verify", reason: "committed" });
  noteLiveOwner(slug);
  return { ok: true, data: snapshot };
}

/**
 * The user confirmed the live tokens are `slug`'s although ~/.claude.json
 * names another account (a stale Claude process rewrote it). Put `slug`'s
 * identity back beside the live tokens, KEEP those tokens (the slot's may
 * already be rotated away), and save the pair into `slug`.
 *
 * `liveHash` binds the answer to the credentials the user was shown: if
 * they changed since, nothing is written.
 */
export function repairLiveIdentity(slug: string, liveHash: string): ProfileResult<SavedProfile> {
  const pending = pendingSwitchRefusal();
  if (pending) return pending;
  let target: TargetSnapshot;
  try {
    target = readTargetSnapshot(slug);
  } catch {
    return { ok: false, error: "unreadable-source", detail: TARGET_UNREADABLE };
  }
  const locked = withLocks(SWITCH_LOCKS, (): ProfileResult<SavedProfile> => {
    const creds = readCredentialsForWrite();
    if (creds.state === "keychain-unavailable") {
      return { ok: false, error: "keychain-unavailable", detail: KEYCHAIN_UNAVAILABLE_MESSAGE };
    }
    if (creds.state !== "ok" || creds.live.hash !== liveHash) {
      return { ok: false, error: "stale-confirmation", detail: "The login changed while the question was open. Nothing was changed; try again." };
    }
    // Never pair the slot with an older generation of its own login.
    const slotExpiry = accessTokenExpiry(target.snapshot.credsRaw);
    const liveExpiry = accessTokenExpiry(creds.live.raw);
    if (slotExpiry && liveExpiry && liveExpiry < slotExpiry) {
      return { ok: false, error: "stale-source", detail: "The live sign-in is older than the one already saved in this profile. Nothing was changed." };
    }
    const config = readLiveConfig();
    if (!config.ok) return { ok: false, error: "live-unreadable", detail: config.detail };
    const repaired = serializeConfig(mergeSnapshotIdentity(config.config ?? {}, target.snap));
    auditAccountEvent("apply_started", { stage: "config_replace" });
    try {
      writeFileAtomic(CLAUDE_JSON_FILE, repaired);
      const next: AccountSnapshot = {
        version: 2, claudeJsonRaw: repaired, credsRaw: creds.live.raw,
        label: target.snapshot.label, savedAt: new Date().toISOString(),
      };
      writeAccountSnapshot(slotDirectory(slug), next);
      noteLiveOwner(slug);
      auditAccountEvent("apply_completed", { stage: "commit_verify", reason: "committed" });
      return { ok: true, data: snapshotProfile(slug, next) };
    } catch (err) {
      auditAccountEvent("apply_failed", { stage: "config_replace", code: safeAccountErrorCode(err), reason: "backend_failed" });
      return { ok: false, error: "copy-failed", detail: (err as Error).message };
    }
  });
  if (!locked.ok) return { ok: false, error: "locked", detail: describeLockFailure(locked.failure) };
  return locked.value;
}

/** A saved slot, decoded and checked, ready to be switched to. */
interface TargetSnapshot {
  snapshot: AccountSnapshot;
  snap: Record<string, unknown>;
  slotOauth: unknown;
}

const TARGET_UNREADABLE = "The saved account could not be read. Check storage access and sign in again if necessary.";

/** Read and check the slot to switch to. Throws when it is unreadable or holds no tokens. */
function readTargetSnapshot(slug: string): TargetSnapshot {
  const snapshot = readAccountSnapshot(slotDirectory(slug));
  const snap = JSON.parse(snapshot.claudeJsonRaw) as Record<string, unknown>;
  const slotBlob = JSON.parse(snapshot.credsRaw) as { claudeAiOauth?: unknown };
  if (!slotBlob.claudeAiOauth || typeof slotBlob.claudeAiOauth !== "object") {
    throw new Error("Saved profile has no sign-in tokens");
  }
  return { snapshot, snap, slotOauth: slotBlob.claudeAiOauth };
}

/**
 * Activate the named profile. Identity keys (`oauthAccount`, `userID`)
 * are merged into the live `.claude.json`; every other key is preserved so
 * switching doesn't roll back weeks of accumulated state. In the
 * credentials only `claudeAiOauth` is swapped (see `mergeAccountTokens`).
 *
 * Refuses rather than guesses when `~/.claude.json` exists but cannot be
 * parsed (a write in progress, most often), when Claude Code holds its
 * locks, or when the current login has no saved profile. Reselecting the
 * active account rewrites its identity, which repairs metadata another
 * client left pointing at a different account.
 *
 * Crash-safety: both writes are atomic; a journal of the outgoing identity
 * covers the gap between them (see `findInterruptedSwitch`), and a failed
 * credentials write rolls the identity back in-process.
 *
 * Caller is responsible for user confirmation and for warning about
 * running Claude processes. This function does not itself prompt.
 */
export function switchProfile(slug: string): ProfileResult<SavedProfile> {
  auditAccountEvent("switch_preflight_started", { stage: "preflight" });
  // Not pendingSwitchRefusal: a journal left by an earlier switch is what a
  // later switch resolves (swapUnderLocks carries its `previous` forward).
  const pending = forkRecoveryRefusal();
  if (pending) {
    auditAccountEvent("switch_preflight_failed", { stage: "preflight", code: "recovery-required", reason: "required" });
    return pending;
  }
  // Let the recovery check settle a journal first: it removes one that no
  // longer describes the live state (outside the locks, as the panel's sweep
  // does), so only a real interrupted switch can refuse below.
  if (switchInProgress()) findInterruptedSwitch();

  auditAccountEvent("target_read_started", { stage: "target_snapshot" });
  let target: TargetSnapshot;
  try {
    if (!slotHasSnapshot(slotDirectory(slug))) {
      auditAccountEvent("switch_preflight_failed", { stage: "target_presence", code: "slot-missing", reason: "missing_target" });
      return { ok: false, error: "slot-missing", detail: slug };
    }
    target = readTargetSnapshot(slug);
  } catch (err) {
    auditAccountEvent("target_read_failed", { stage: "target_snapshot", code: safeAccountErrorCode(err), reason: "unreadable" });
    return { ok: false, error: "unreadable-source", detail: TARGET_UNREADABLE };
  }
  auditAccountEvent("target_read_completed", { stage: "target_snapshot" });

  const locked = withLocks(SWITCH_LOCKS, () => swapUnderLocks(slug, target));
  if (!locked.ok) {
    auditAccountEvent("locks_failed", { stage: "locks", code: "copy-failed", reason: locked.failure.reason === "busy" ? "busy" : "unavailable" });
    return { ok: false, error: "locked", detail: describeLockFailure(locked.failure) };
  }
  if (!locked.value.ok) return locked.value;

  // Reuse the snapshot the swap applied; no throwing read after the live commit.
  const profile = snapshotProfile(slug, locked.value.data);
  const liveAfter = readCredentials();
  return { ok: true, data: { ...profile, credentialsHash: liveAfter ? tokenHash(liveAfter.raw) : profile.credentialsHash } };
}

/** A switch journal (or legacy backup) the startup sweep should ask about. */
interface InterruptedSwitch {
  path: string;
  /** Written by an earlier version as a full copy of `~/.claude.json`. */
  legacy: boolean;
  /** When the backup was written (ms epoch). */
  writtenAt: number;
  /** Email of the account a restore would put back, or "" when unknown. */
  email: string;
}

/** What a journal (or legacy full-copy backup) recorded about its switch. */
interface SwitchBackup {
  previous: IdentityKeys;
  /** Unknown (`null`) for a legacy backup, which recorded only the old file. */
  target: IdentityKeys | null;
  previousTokenHash: string;
  targetTokenHash: string;
}

/** Read a journal or legacy backup, or null when it is gone or not one of ours. */
function readBackup(filePath: string, legacy: boolean): SwitchBackup | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    if (legacy) {
      return { previous: pickIdentity(parsed), target: null, previousTokenHash: "", targetTokenHash: "" };
    }
    const journal = parsed as Partial<SwitchJournal>;
    if (journal.claudeManagerSwitch !== 1 || !journal.previous || !journal.target) return null;
    return {
      previous: journal.previous,
      target: journal.target,
      previousTokenHash: journal.previousTokenHash ?? "",
      targetTokenHash: journal.targetTokenHash ?? "",
    };
  } catch {
    return null;
  }
}

function sameAccount(identity: IdentityKeys, profile: SavedProfile | LiveIdentity): boolean {
  const oauth = identity.oauthAccount as Record<string, unknown> | undefined;
  const uuid = typeof oauth?.accountUuid === "string" ? oauth.accountUuid : "";
  const email = typeof oauth?.emailAddress === "string" ? oauth.emailAddress.toLowerCase() : "";
  if (uuid && profile.accountUuid) return uuid === profile.accountUuid;
  return !!email && email === profile.email.toLowerCase();
}

function emailOf(identity: IdentityKeys): string {
  const oauth = identity.oauthAccount as Record<string, unknown> | undefined;
  return typeof oauth?.emailAddress === "string" ? oauth.emailAddress : "";
}

/**
 * Whether the live state is still exactly what a switch leaves when it dies
 * between its two writes: `~/.claude.json` names the target (for a legacy
 * backup, which never recorded one: anyone but the previous account) while
 * the tokens are still the previous account's — its saved slot's, or the
 * very bytes the journal saw being replaced.
 *
 * Anything else means the backup no longer describes reality: the switch
 * completed, or the user has moved on (a `/login` as a third account).
 * Restoring the previous identity then would pair it with someone else's
 * tokens. `{ unknown }` when `~/.claude.json` cannot be read right now.
 */
function judgeBackup(backup: SwitchBackup): "interrupted" | "settled" | { unknown: string } {
  const status = readCredentialsForWrite();
  if (status.state === "missing" || status.state === "no-account-token") return "settled";
  if (status.state === "keychain-unavailable") return { unknown: KEYCHAIN_UNAVAILABLE_MESSAGE };
  if (status.state === "transient") {
    return { unknown: "Claude Code's credentials are momentarily unreadable. Try again in a moment" };
  }
  const live = status.live;
  const liveHash = tokenHash(live.raw);
  const liveSlot = listProfiles().find((p) => p.credentialsHash === liveHash);
  const tokensArePrevious =
    (!!backup.previousTokenHash && liveHash === backup.previousTokenHash) ||
    (!!liveSlot && sameAccount(backup.previous, liveSlot));
  if (!tokensArePrevious) return "settled";
  const config = readLiveConfig();
  if (!config.ok) return { unknown: config.detail };
  if (!config.config) return "settled";
  const liveIdentity = extractIdentity(JSON.stringify(config.config));
  const interrupted = backup.target
    ? sameAccount(backup.target, liveIdentity)
    : !sameAccount(backup.previous, liveIdentity);
  return interrupted ? "interrupted" : "settled";
}

/**
 * Find a switch that died between rewriting `~/.claude.json` and writing
 * the credentials (see `judgeBackup`). Returns null — and so prompts
 * nobody — when the config lock is held or the journal is under a minute
 * old (another window may be mid-switch), when a journal no longer
 * describes the live state (it is removed silently), or when a legacy
 * `~/.claude.json.bak` lacks the interrupted-switch signature (left untouched).
 */
export function findInterruptedSwitch(): InterruptedSwitch | null {
  if (isLockHeld(CONFIG_LOCK)) return null;
  let found: InterruptedSwitch | null = null;
  for (const [filePath, legacy] of [
    [SWITCH_JOURNAL, false],
    [LEGACY_SWITCH_BACKUP, true],
  ] as const) {
    let writtenAt: number;
    try {
      writtenAt = fs.statSync(filePath).mtimeMs;
    } catch {
      continue;
    }
    if (Date.now() - writtenAt < INTERRUPTED_SWITCH_MIN_AGE_MS) continue;
    const backup = readBackup(filePath, legacy);
    if (!backup) {
      // Fork: our own journal damaged beyond describing anything would
      // otherwise block every save, sync and switch for good. One that is
      // only unreadable right now, or from a newer version, is kept.
      if (!legacy && journalIsDamaged(filePath)) removeQuietly(filePath);
      continue;
    }
    const verdict = judgeBackup(backup);
    if (verdict === "interrupted") {
      found = { path: filePath, legacy, writtenAt, email: emailOf(backup.previous) };
      break;
    }
    if (verdict === "settled" && !legacy) removeQuietly(filePath);
  }
  if (!found?.legacy) removeQuietly(LEGACY_CREDENTIALS_BACKUP);
  return found;
}

/**
 * Whether the switch journal at `filePath` is ours but damaged beyond
 * describing any switch: not JSON, or our version without its accounts.
 * False when it is absent, unreadable right now (busy, denied), or written
 * by a newer version: those may still describe a switch to recover.
 */
function journalIsDamaged(filePath: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (typeof parsed !== "object" || parsed === null) return true;
  const version = (parsed as { claudeManagerSwitch?: unknown }).claudeManagerSwitch;
  if (typeof version === "number" && version > 1) return false;
  return readBackup(filePath, false) === null;
}

/** Remove a reported backup, plus the credentials copy a legacy switch left beside it. */
function removeBackup(pending: InterruptedSwitch): void {
  removeQuietly(pending.path);
  if (pending.legacy) removeQuietly(LEGACY_CREDENTIALS_BACKUP);
}

/**
 * Put back the identity recorded in `pending`, under the same locks a
 * switch takes, and remove the backup. Only the identity keys move. The
 * state is judged again under the locks; a backup that no longer applies is
 * removed instead (`"no-longer-needed"`).
 */
export function restoreInterruptedSwitch(
  pending: InterruptedSwitch,
): ProfileResult<"restored" | "no-longer-needed"> {
  auditAccountEvent("recovery_started", { stage: "recovery" });
  const locked = withLocks(SWITCH_LOCKS, (): ProfileResult<"restored" | "no-longer-needed"> => {
    if (readCredentialsForWrite().state === "keychain-unavailable") {
      return { ok: false, error: "keychain-unavailable", detail: KEYCHAIN_UNAVAILABLE_MESSAGE };
    }
    const backup = readBackup(pending.path, pending.legacy);
    if (!backup) return { ok: true, data: "no-longer-needed" };
    const verdict = judgeBackup(backup);
    if (typeof verdict === "object") {
      return { ok: false, error: "live-unreadable", detail: verdict.unknown };
    }
    if (verdict === "settled") {
      // A legacy file that has lost its signature may be the user's own.
      if (!pending.legacy) removeQuietly(pending.path);
      return { ok: true, data: "no-longer-needed" };
    }
    const restored = restoreIdentity(backup.previous);
    if (!restored.ok) return restored;
    removeBackup(pending);
    return { ok: true, data: "restored" };
  });
  if (!locked.ok) {
    auditAccountEvent("recovery_failed", { stage: "locks", reason: locked.failure.reason === "busy" ? "busy" : "unavailable" });
    return { ok: false, error: "locked", detail: describeLockFailure(locked.failure) };
  }
  auditAccountEvent(locked.value.ok ? "recovery_completed" : "recovery_failed", { stage: "recovery",
    reason: locked.value.ok && locked.value.data === "restored" ? "restored" : undefined });
  return locked.value;
}

/** Delete the backup `findInterruptedSwitch` reported, and nothing else of the user's. */
export function discardInterruptedSwitch(pending: InterruptedSwitch): void {
  removeBackup(pending);
}

/**
 * Permanently delete a profile slot, including one whose snapshot can no
 * longer be decrypted. The live login is never touched. Returns ok even
 * when the slot doesn't exist — the caller wants the end state ("gone").
 */
export function removeProfile(slug: string): ProfileResult<null> {
  try {
    fs.rmSync(slotDirectory(slug), { recursive: true, force: true });
    if (liveOwnerSlug() === slug) noteLiveOwner(null);
    return { ok: true, data: null };
  } catch {
    return {
      ok: false,
      error: "copy-failed",
      detail: "The account operation could not complete. Check storage access and sign in again if necessary.",
    };
  }
}
