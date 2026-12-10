/**
 * Per-account memory of the last quota we saw.
 *
 * The problem it solves is switching blind. Claude Code keeps ONE
 * statusline cache for the machine and stamps no account on it, so the
 * figures on screen always describe whoever is signed in at this moment.
 * Switch profiles and the quota card goes blank until Claude Code runs a
 * turn under the new account — which means the one question the switcher
 * exists to answer ("which of my accounts still has room?") is the one
 * question it cannot answer, and the user finds out only after paying the
 * cost of the switch.
 *
 * So we remember. Every time we read the cache we file the figures under
 * the account that was live, and the switcher reads them back. Nothing
 * here is fetched: this is the same local cache ../quota reads, stored
 * under a different key. No network, no token — see ./quota for why that
 * line is not crossed.
 *
 * What it is NOT: a history. One entry per account, overwritten by
 * anything newer. A time series would need a retention policy, a
 * compaction pass and a UI to justify it, and the switcher only ever asks
 * about the latest.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { readClaudeJsonParsed } from "../../core/claudeJsonCache";
import { QUOTA_HISTORY_FILE } from "../../core/config";
import { writeFileAtomic } from "../../core/atomicWrite";
import { credentialsChangedAt, readCredentials } from "./credentials";
import { readLiveAccountUuid } from "./profiles";
import type { QuotaResult } from "./quota";
import type { ProfileQuota } from "./types";

export type { ProfileQuota };

export interface QuotaHistoryFile {
  version: 1;
  /** `accountUuid` → last observed quota. */
  accounts: Record<string, ProfileQuota>;
  /**
   * Fork: the account last seen signed in and when (epoch ms) it became
   * live; `since` 0 = unknown (first record). Kept here, not in memory, so
   * a login made while VS Code was closed is still noticed.
   */
  live?: LiveRecord;
}

/**
 * `credsTag`: a one-way tag of the live credentials when recorded (not the
 * tokens, nor their stored hash), so a later change of the account name in
 * ~/.claude.json with the same tokens is told apart from a new login.
 */
interface LiveRecord { accountUuid: string; since: number; credsTag?: string }

/**
 * Entry cap. Accounts are bounded by how many the user actually signs
 * into, but a uuid that never returns would otherwise sit in the file
 * forever. Evicting the oldest capture keeps it to the accounts in use
 * without needing to know which profiles still exist.
 */
const MAX_ACCOUNTS = 20;

/**
 * The file as a writer must treat it:
 *   - ok        — parsed; merge into it.
 *   - fresh     — absent, or so damaged nothing in it can be kept; a writer
 *                 may start a new file.
 *   - leave     — present but not readable right now (locked, busy, denied)
 *                 or written by a newer version: never overwrite it.
 */
type HistoryRead =
  | { state: "ok"; file: QuotaHistoryFile }
  | { state: "fresh" }
  | { state: "leave" };

function readHistoryState(): HistoryRead {
  let raw: string;
  try {
    raw = fs.readFileSync(QUOTA_HISTORY_FILE, "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "fresh" } : { state: "leave" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "fresh" };
  }
  if (typeof parsed !== "object" || parsed === null) return { state: "fresh" };
  const file = parsed as Partial<QuotaHistoryFile>;
  if (typeof file.version === "number" && file.version > 1) return { state: "leave" };
  if (file.version !== 1) return { state: "fresh" };
  if (typeof file.accounts !== "object" || file.accounts === null) return { state: "fresh" };
  const live = file.live;
  const validLive = typeof live === "object" && live !== null &&
    typeof live.accountUuid === "string" && live.accountUuid !== "" &&
    typeof live.since === "number" && Number.isFinite(live.since) &&
    (live.credsTag === undefined || typeof live.credsTag === "string");
  return {
    state: "ok",
    file: validLive ? { version: 1, accounts: file.accounts, live } : { version: 1, accounts: file.accounts },
  };
}

/** Read the file. Null when absent, unreadable, or a version we don't know. */
export function readQuotaHistory(): QuotaHistoryFile | null {
  const read = readHistoryState();
  return read.state === "ok" ? read.file : null;
}

/** Best effort; true when the file was written. */
function writeQuotaHistory(history: QuotaHistoryFile): boolean {
  try {
    fs.mkdirSync(path.dirname(QUOTA_HISTORY_FILE), { recursive: true });
    writeFileAtomic(QUOTA_HISTORY_FILE, JSON.stringify(history));
    return true;
  } catch {
    // A quota memory is a convenience, never a correctness requirement.
    // A read-only home or a full disk must not break the account switch
    // the user is in the middle of.
    return false;
  }
}

/**
 * When the signed-in account became live (epoch ms), or 0 when unknown.
 *
 * The statusline cache names no account, so after a login or switch it
 * keeps showing the previous account's figures until Claude Code renders
 * again. A capture older than this moment may be the previous login's and
 * must not be shown or filed as this account's. Recorded on change, so it
 * also covers a login made in the CLI while VS Code was closed. The first
 * record ever has nothing to compare against and hides nothing.
 */
export function liveAccountSince(): number {
  const read = readHistoryState();
  // Once the file can be read again it is the authority, not a guess.
  if (read.state !== "leave") provisional = null;
  // The record; a newer one this session could not save wins over the file.
  // (unsavedRecord is only ever built from a file this session could read.)
  const known = unsavedRecord ?? (read.state === "ok" ? read.file.live : undefined);
  const now = Date.now();
  // While the file cannot be read, a guess made earlier answers cheaply.
  if (!known && provisional && configAccountUuid() === provisional.accountUuid) return provisional.since;
  // A record stamped by a clock that has since been put back would hide
  // every capture until real time caught up: treat it as stale.
  const usable = known && known.since <= now ? known : undefined;

  // Cheap path, run on every status bar tick: the (mtime-cached)
  // ~/.claude.json still names the recorded account, so nothing changed and
  // no credential store is read (on macOS that would spawn `security`).
  if (usable && configAccountUuid() === usable.accountUuid) return keep(usable, read);

  const accountUuid = readLiveAccountUuid();
  if (!accountUuid) return 0;
  if (usable && usable.accountUuid === accountUuid) return keep(usable, read);

  const live = readCredentials();
  const tag = live ? credsTag(live.hash) : "";
  // Same tokens, another name in ~/.claude.json: a Claude process rewrote
  // the name, nobody signed in. The login, its time and its account are
  // unchanged, so the record is kept as it is (not renamed to the stale
  // account, whose row would then collect this login's figures).
  if (usable && tag && usable.credsTag === tag) return keep(usable, read);
  if (!known && read.state === "leave") {
    // The earlier record exists but cannot be read right now (busy, denied,
    // or a newer version): it is unknown, not absent, so this login may be
    // new. Assume it is (from its own write time), keep that guess only in
    // memory, and never write it: a guess with nothing to compare against
    // would otherwise replace the real record once the file is readable.
    if (provisional && provisional.accountUuid === accountUuid && (provisional.credsTag ?? "") === tag) {
      return provisional.since;
    }
    const changed = live ? credentialsChangedAt(live) : 0;
    provisional = { accountUuid, since: changed > 0 ? Math.min(changed, now) : now, ...(tag ? { credsTag: tag } : {}) };
    return provisional.since;
  }
  let since = 0;
  if (known && !usable) {
    since = now;
  } else if (usable) {
    // A new login: no later than now, and no earlier than the live login's
    // last write (a file's mtime; a Keychain change first seen in this
    // session reports 0, so "now" is used).
    const changed = live ? credentialsChangedAt(live) : 0;
    since = changed > 0 ? Math.min(changed, now) : now;
  }
  // else: the first record ever has nothing to compare against.
  const record: LiveRecord = { accountUuid, since, ...(tag ? { credsTag: tag } : {}) };
  // Never overwrite a file that is momentarily unreadable or from a newer
  // version: that would wipe every account's remembered figures. Until the
  // record is saved, this session keeps it, so it is not re-stamped as
  // "now" on every call.
  saveRecord(record, read);
  return since;
}

/** Return an unchanged record's time, first retrying its save if it is pending. */
function keep(record: LiveRecord, read: HistoryRead): number {
  if (record === unsavedRecord) saveRecord(record, read);
  return record.since;
}

function saveRecord(record: LiveRecord, read: HistoryRead): void {
  const saved = read.state !== "leave" &&
    writeQuotaHistory({ ...(read.state === "ok" ? read.file : { version: 1 as const, accounts: {} }), live: record });
  unsavedRecord = saved ? null : record;
}

/** A record this session could not save yet (see liveAccountSince). */
let unsavedRecord: LiveRecord | null = null;
/** A guess made while the file could not be read; never written. */
let provisional: LiveRecord | null = null;

/** Test-only: forget this session's unsaved record and guess. */
export function _resetLiveAccountMemo(): void {
  unsavedRecord = null;
  provisional = null;
}

/** The account ~/.claude.json names, from the mtime cache; "" when none. */
function configAccountUuid(): string {
  const oauth = readClaudeJsonParsed()?.oauthAccount as Record<string, unknown> | undefined;
  return typeof oauth?.accountUuid === "string" ? oauth.accountUuid : "";
}

function credsTag(credentialsHash: string): string {
  return createHash("sha256").update(`quota-live-account:${credentialsHash}`).digest("hex").slice(0, 16);
}

/** Last known quota for one account, or null when we've never seen it. */
export function readProfileQuota(accountUuid: string): ProfileQuota | null {
  if (!accountUuid) return null;
  return readQuotaHistory()?.accounts[accountUuid] ?? null;
}

/**
 * File `result` under whichever account is live, if it is worth filing.
 *
 * Silently does nothing for a failed read, an unidentifiable account, a
 * capture with no timestamp, or a capture no newer than the one already
 * stored. That last guard is what makes this safe to call from the file
 * watcher: the watcher fires on any touch of the cache, and re-reading an
 * unchanged render must not rewrite the file (nor, worse, let a stale
 * re-read overwrite a newer record after a switch).
 */
export function rememberActiveQuota(result: QuotaResult): void {
  if (!result.ok) return;
  const { quota } = result.data;
  if (!quota.capturedAt) return;
  const capturedMs = Date.parse(quota.capturedAt);
  if (Number.isNaN(capturedMs)) return;

  let accountUuid = readLiveAccountUuid();
  if (!accountUuid) return;

  // The cache carries no account, so a render from before the live login
  // last changed may belong to the account switched away from: right after
  // a switch it still holds the old account's figures, which were filed as
  // the new one's. Refuse anything older than the change. A token refresh
  // also counts as a change; that only delays filing to the next render.
  const live = readCredentials();
  if (!live || capturedMs < credentialsChangedAt(live)) return;
  // Fork: the same for a login change noticed after a restart.
  if (capturedMs < liveAccountSince()) return;

  // A file that is momentarily unreadable or from a newer version is left
  // alone: starting it afresh would wipe every account's figures.
  const read = readHistoryState();
  if (read.state === "leave") return;
  const history: QuotaHistoryFile = read.state === "ok" ? read.file : { version: 1, accounts: {} };
  // Fork: file under the account these exact tokens were recorded for. A
  // stale name in ~/.claude.json (same tokens, see liveAccountSince) must
  // not collect this login's figures.
  const record = unsavedRecord ?? history.live;
  if (record?.credsTag && record.credsTag === credsTag(live.hash)) accountUuid = record.accountUuid;
  const previous = history.accounts[accountUuid];
  if (previous && (Date.parse(previous.capturedAt) || 0) >= capturedMs) return;

  history.accounts[accountUuid] = {
    sevenDayPercent: quota.sevenDay?.utilization ?? null,
    fiveHourPercent: quota.fiveHour?.utilization ?? null,
    sevenDayResetsAt: quota.sevenDay?.resetsAt ?? "",
    capturedAt: quota.capturedAt,
  };

  const uuids = Object.keys(history.accounts);
  if (uuids.length > MAX_ACCOUNTS) {
    const oldestFirst = uuids.sort(
      (a, b) =>
        (Date.parse(history.accounts[a].capturedAt) || 0) -
        (Date.parse(history.accounts[b].capturedAt) || 0),
    );
    for (const stale of oldestFirst.slice(0, uuids.length - MAX_ACCOUNTS)) {
      delete history.accounts[stale];
    }
  }

  writeQuotaHistory(history);
}
