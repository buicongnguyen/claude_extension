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
import * as fs from "fs";
import * as path from "path";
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
  live?: { accountUuid: string; since: number };
}

/**
 * Entry cap. Accounts are bounded by how many the user actually signs
 * into, but a uuid that never returns would otherwise sit in the file
 * forever. Evicting the oldest capture keeps it to the accounts in use
 * without needing to know which profiles still exist.
 */
const MAX_ACCOUNTS = 20;

/** Read the file. Null when absent, unreadable, or a version we don't know. */
export function readQuotaHistory(): QuotaHistoryFile | null {
  let raw: string;
  try {
    raw = fs.readFileSync(QUOTA_HISTORY_FILE, "utf-8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const file = parsed as Partial<QuotaHistoryFile>;
  if (file.version !== 1) return null;
  if (typeof file.accounts !== "object" || file.accounts === null) return null;
  const live = file.live;
  const validLive = typeof live === "object" && live !== null &&
    typeof live.accountUuid === "string" && live.accountUuid !== "" &&
    typeof live.since === "number" && Number.isFinite(live.since);
  return validLive ? { version: 1, accounts: file.accounts, live } : { version: 1, accounts: file.accounts };
}

function writeQuotaHistory(history: QuotaHistoryFile): void {
  try {
    fs.mkdirSync(path.dirname(QUOTA_HISTORY_FILE), { recursive: true });
    writeFileAtomic(QUOTA_HISTORY_FILE, JSON.stringify(history));
  } catch {
    // A quota memory is a convenience, never a correctness requirement.
    // A read-only home or a full disk must not break the account switch
    // the user is in the middle of.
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
  const accountUuid = readLiveAccountUuid();
  if (!accountUuid) return 0;
  const history = readQuotaHistory();
  const known = history?.live;
  if (known && known.accountUuid === accountUuid) return known.since;
  let since = 0;
  if (known) {
    // Changed since the last record: it happened no later than now, and no
    // earlier than the live login's last write (a file's mtime; a Keychain
    // change first seen in this session reports 0, so "now" is used).
    const live = readCredentials();
    const changed = live ? credentialsChangedAt(live) : 0;
    since = changed > 0 ? Math.min(changed, Date.now()) : Date.now();
  }
  writeQuotaHistory({ ...(history ?? { version: 1 as const, accounts: {} }), live: { accountUuid, since } });
  return since;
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

  const accountUuid = readLiveAccountUuid();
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

  const history = readQuotaHistory() ?? { version: 1 as const, accounts: {} };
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
