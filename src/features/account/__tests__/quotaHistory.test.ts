import { describe, it, expect, beforeEach, vi } from "vitest";
import type { QuotaResult } from "../quota";

/**
 * quotaHistory reads and atomically writes QUOTA_HISTORY_FILE and asks
 * profiles.ts who is signed in. Both are faked: an in-memory vfs so the
 * newer-capture guard and eviction can be asserted without disk, and a
 * settable identity so "the account changed between reads" is reachable.
 */
const vfs = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  writes: 0,
  descriptors: new Map<number, string>(),
  nextFd: 100,
  /** Error code every read fails with ("" = reads work). */
  failRead: "",
  /** Counts credential reads (on macOS each one spawns `security`). */
  credReads: 0,
}));
const identity = vi.hoisted(() => ({ uuid: "acct-a" }));

vi.mock("fs", () => {
  const fail = (code: string): never => {
    const e = new Error(code) as NodeJS.ErrnoException;
    e.code = code;
    throw e;
  };
  const enoent = (): never => fail("ENOENT");
  return {
    existsSync: (p: string): boolean => p in vfs.files,
    readFileSync: (p: string): string => (vfs.failRead ? fail(vfs.failRead) : vfs.files[p] ?? enoent()),
    lstatSync: (p: string): { isFile: () => boolean; mode: number } => {
      if (!Object.hasOwn(vfs.files, p)) enoent();
      return { isFile: () => true, mode: 0o600 };
    },
    openSync: (p: string, flags: string): number => {
      if (flags !== "wx") throw new Error(`Unsupported flags: ${flags}`);
      if (Object.hasOwn(vfs.files, p)) fail("EEXIST");
      const fd = vfs.nextFd++;
      vfs.files[p] = "";
      vfs.descriptors.set(fd, p);
      return fd;
    },
    writeFileSync: (p: string | number, data: string | Uint8Array): void => {
      const target = typeof p === "number" ? vfs.descriptors.get(p) : p;
      if (target === undefined) fail("EBADF");
      vfs.files[target!] = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    },
    closeSync: (fd: number): void => {
      if (!vfs.descriptors.delete(fd)) fail("EBADF");
    },
    renameSync: (from: string, to: string): void => {
      const data = vfs.files[from];
      if (data === undefined) enoent();
      delete vfs.files[from];
      vfs.files[to] = data;
      vfs.writes++;
    },
    unlinkSync: (p: string): void => {
      delete vfs.files[p];
    },
    mkdirSync: (): void => {
      /* vfs has no directories */
    },
  };
});

vi.mock("../profiles", () => ({
  readLiveAccountUuid: (): string => identity.uuid,
}));

/** When the live login last changed (a switch, /login or token refresh). */
const login = vi.hoisted(() => ({ changedAt: 0, signedIn: true, hash: "" }));
vi.mock("../credentials", () => ({
  readCredentials: () => {
    vfs.credReads++;
    // A different login has different tokens: tie the hash to the account
    // unless a test pins it (same tokens, another name in ~/.claude.json).
    return login.signedIn
      ? { raw: "{}", hash: login.hash || `h-${identity.uuid}`, source: { kind: "file", locator: "x" } }
      : null;
  },
  credentialsChangedAt: () => login.changedAt,
}));
/** The account ~/.claude.json names, as the mtime cache returns it ("" = none). */
const config = vi.hoisted(() => ({ uuid: "" }));
vi.mock("../../../core/claudeJsonCache", () => ({
  readClaudeJsonParsed: () => (config.uuid ? { oauthAccount: { accountUuid: config.uuid } } : null),
}));

import {
  _resetLiveAccountMemo, liveAccountSince, readProfileQuota, readQuotaHistory, rememberActiveQuota,
} from "../quotaHistory";
import { QUOTA_HISTORY_FILE } from "../../../core/config";

const HOUR = 60 * 60_000;

/** A successful quota read captured at `capturedAt`. */
function reading(capturedAt: string, sevenDay = 62, fiveHour = 15): QuotaResult {
  const capturedMs = Date.parse(capturedAt);
  const resetsAt = Number.isNaN(capturedMs)
    ? ""
    : new Date(capturedMs + 3 * 24 * HOUR).toISOString();
  return {
    ok: true,
    data: {
      quota: {
        fiveHour: { utilization: fiveHour, resetsAt: "" },
        sevenDay: { utilization: sevenDay, resetsAt },
        capturedAt,
        fetchedAt: capturedAt,
      },
      live: {
        model: "Opus 5",
        contextUsedPercent: null,
        contextSize: null,
        sessionCostUsd: null,
        linesAdded: null,
        linesRemoved: null,
        version: "2.1.86",
        capturedAt,
        promptCache: null,
      },
    },
  };
}

beforeEach(() => {
  vfs.files = {};
  vfs.writes = 0;
  vfs.descriptors.clear();
  vfs.nextFd = 100;
  identity.uuid = "acct-a";
  login.changedAt = 0;
  login.signedIn = true;
  login.hash = "";
  vfs.failRead = "";
  vfs.credReads = 0;
  config.uuid = "";
  _resetLiveAccountMemo();
});

describe("rememberActiveQuota", () => {
  it("files a reading under the account that was live", () => {
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z"));
    expect(readProfileQuota("acct-a")).toMatchObject({
      sevenDayPercent: 62,
      fiveHourPercent: 15,
      capturedAt: "2026-09-14T10:00:00.000Z",
    });
  });

  it("keeps each account's figures apart", () => {
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    rememberActiveQuota(reading("2026-09-14T11:00:00.000Z", 9));

    expect(readProfileQuota("acct-a")?.sevenDayPercent).toBe(62);
    expect(readProfileQuota("acct-b")?.sevenDayPercent).toBe(9);
  });

  it("does not rewrite the file when the render has not changed", () => {
    // The cache watcher fires on any touch, not only a real render. A
    // rewrite per touch would be pure disk churn during an active session.
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z"));
    const after = vfs.writes;
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z"));
    expect(vfs.writes).toBe(after);
  });

  it("never lets an older reading overwrite a newer one", () => {
    // After a switch the global cache can still hold the previous
    // account's render; re-reading it must not roll this account back.
    rememberActiveQuota(reading("2026-09-14T12:00:00.000Z", 80));
    rememberActiveQuota(reading("2026-09-14T09:00:00.000Z", 20));
    expect(readProfileQuota("acct-a")?.sevenDayPercent).toBe(80);
  });

  it("never files the previous account's figures under the one just switched to (P3)", () => {
    // Account A renders at 10:00. At 10:30 the user switches to B; the
    // machine-wide cache still holds A's 10:00 render, stamped with no account.
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 95));
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 95));
    expect(readProfileQuota("acct-b")).toBeNull();

    // B's own first render is filed as usual.
    rememberActiveQuota(reading("2026-09-14T10:40:00.000Z", 7));
    expect(readProfileQuota("acct-b")?.sevenDayPercent).toBe(7);
    expect(readProfileQuota("acct-a")?.sevenDayPercent).toBe(95);
  });

  it("files nothing while the login cannot be read", () => {
    login.signedIn = false;
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z"));
    expect(readQuotaHistory()).toBeNull();
  });

  it("ignores a failed read", () => {
    rememberActiveQuota({ ok: false, error: { kind: "no-data", message: "none" } });
    expect(readQuotaHistory()).toBeNull();
  });

  it("ignores a reading it cannot place in time", () => {
    rememberActiveQuota(reading(""));
    expect(readQuotaHistory()).toBeNull();
  });

  it("ignores a reading when nobody is signed in", () => {
    identity.uuid = "";
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z"));
    expect(readQuotaHistory()).toBeNull();
  });

  it("evicts the oldest account once the file is full", () => {
    for (let i = 0; i < 21; i++) {
      identity.uuid = `acct-${i}`;
      login.changedAt = Date.UTC(2026, 8, 1, i) - 60_000; // signed in just before
      // Ascending captures: acct-0 is the oldest and goes first.
      rememberActiveQuota(reading(new Date(Date.UTC(2026, 8, 1, i)).toISOString()));
    }
    const accounts = readQuotaHistory()?.accounts ?? {};
    expect(Object.keys(accounts)).toHaveLength(20);
    expect(accounts["acct-0"]).toBeUndefined();
    expect(accounts["acct-20"]).toBeDefined();
  });

  it("survives an unwritable file without throwing", () => {
    // A read-only home must not break the switch the user is mid-way through.
    const spy = vi.spyOn(JSON, "stringify").mockImplementation(() => {
      throw new Error("disk full");
    });
    expect(() => rememberActiveQuota(reading("2026-09-14T10:00:00.000Z"))).not.toThrow();
    spy.mockRestore();
  });
});

describe("liveAccountSince (fork: login changes noticed after a restart)", () => {
  it("hides nothing on the first record, and stays put while the account is unchanged", () => {
    expect(liveAccountSince()).toBe(0);
    const writes = vfs.writes;
    expect(liveAccountSince()).toBe(0);
    expect(vfs.writes).toBe(writes);
  });

  it("dates a change to the login's own write, read back from the file", () => {
    liveAccountSince();
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    expect(liveAccountSince()).toBe(login.changedAt);
    // Kept in the file, so a later read (a restart) gets the same answer.
    expect(readQuotaHistory()?.live).toMatchObject({ accountUuid: "acct-b", since: login.changedAt });
    login.changedAt = 0;
    expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
  });

  it("uses the time it noticed when the login's write time is unknown", () => {
    liveAccountSince();
    identity.uuid = "acct-b";
    const before = Date.now();
    const since = liveAccountSince();
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(Date.now());
  });

  it("never files the previous login's render after a CLI login made while VS Code was closed", () => {
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    // VS Code closed; /login as B at 10:30; B's credentials were written
    // then, but no B render yet: the cache still holds A's 10:00 figures.
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    expect(readProfileQuota("acct-b")).toBeNull();
    rememberActiveQuota(reading("2026-09-14T10:45:00.000Z", 9));
    expect(readProfileQuota("acct-b")?.sevenDayPercent).toBe(9);
    expect(readProfileQuota("acct-a")?.sevenDayPercent).toBe(62);
  });

  it("never overwrites a file it cannot read right now, nor one from a newer version", () => {
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    const before = vfs.files[QUOTA_HISTORY_FILE];
    vfs.failRead = "EBUSY";
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    liveAccountSince();
    rememberActiveQuota(reading("2026-09-14T11:00:00.000Z", 9));
    vfs.failRead = "";
    expect(vfs.files[QUOTA_HISTORY_FILE]).toBe(before);
    expect(readProfileQuota("acct-a")?.sevenDayPercent).toBe(62);

    const newer = JSON.stringify({ version: 2, accounts: { x: {} }, somethingNew: true });
    vfs.files[QUOTA_HISTORY_FILE] = newer;
    identity.uuid = "acct-c";
    liveAccountSince();
    rememberActiveQuota(reading("2026-09-14T12:00:00.000Z", 5));
    expect(vfs.files[QUOTA_HISTORY_FILE]).toBe(newer);
  });

  it("treats an unreadable record as unknown, not absent, and never writes that guess", () => {
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    liveAccountSince();
    const before = vfs.files[QUOTA_HISTORY_FILE];
    // VS Code closed; /login as B at 10:30; on the first look after the
    // restart the history file is busy.
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    vfs.failRead = "EBUSY";
    expect(liveAccountSince()).toBe(login.changedAt);
    expect(liveAccountSince()).toBe(login.changedAt);
    // A's old render is still not filed or shown as B's.
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    vfs.failRead = "";
    expect(vfs.files[QUOTA_HISTORY_FILE]).toBe(before);
    // Readable again: the file decides, and the real change is recorded.
    expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
    expect(readQuotaHistory()?.live).toMatchObject({ accountUuid: "acct-b", since: Date.parse("2026-09-14T10:30:00.000Z") });
    expect(readProfileQuota("acct-b")).toBeNull();
  });

  it("still starts afresh from a corrupt file", () => {
    vfs.files[QUOTA_HISTORY_FILE] = "{ not json";
    rememberActiveQuota(reading("2026-09-14T10:00:00.000Z", 62));
    expect(readProfileQuota("acct-a")?.sevenDayPercent).toBe(62);
  });

  it("does not read the credential store while ~/.claude.json still names the recorded account", () => {
    config.uuid = "acct-a";
    liveAccountSince();
    vfs.credReads = 0;
    for (let i = 0; i < 5; i++) liveAccountSince();
    expect(vfs.credReads).toBe(0);
  });

  it("keeps the time when only the name in ~/.claude.json changes, not the tokens", () => {
    liveAccountSince();
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
    // A stale Claude process writes A's name back over B's tokens.
    login.hash = "h-acct-b";
    identity.uuid = "acct-a";
    login.changedAt = 0;
    expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
    identity.uuid = "acct-b";
    expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
  });

  it("files a login's figures under its own account while a stale name sits in ~/.claude.json", () => {
    liveAccountSince();
    identity.uuid = "acct-b";
    login.hash = "h-acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    liveAccountSince();
    // A stale Claude process writes A's name back over B's tokens.
    identity.uuid = "acct-a";
    login.changedAt = 0;
    rememberActiveQuota(reading("2026-09-14T11:00:00.000Z", 9));
    expect(readProfileQuota("acct-b")?.sevenDayPercent).toBe(9);
    expect(readProfileQuota("acct-a")).toBeNull();
    expect(readQuotaHistory()?.live).toMatchObject({ accountUuid: "acct-b" });
  });

  it("re-stamps a record left in the future by a clock that ran ahead", () => {
    vfs.files[QUOTA_HISTORY_FILE] = JSON.stringify({
      version: 1, accounts: {}, live: { accountUuid: "acct-a", since: Date.now() + 86_400_000 },
    });
    const since = liveAccountSince();
    expect(since).toBeLessThanOrEqual(Date.now());
  });

  it("remembers the record in this session when the file cannot be written", () => {
    liveAccountSince();
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    const spy = vi.spyOn(JSON, "stringify").mockImplementation(() => {
      throw new Error("disk full");
    });
    try {
      expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
      login.changedAt = 0;
      // Not re-stamped as "now" on every call while the disk is full.
      expect(liveAccountSince()).toBe(Date.parse("2026-09-14T10:30:00.000Z"));
    } finally {
      spy.mockRestore();
    }
    // Saved once the disk has room again.
    liveAccountSince();
    expect(readQuotaHistory()?.live).toMatchObject({ accountUuid: "acct-b", since: Date.parse("2026-09-14T10:30:00.000Z") });
  });

  it("keeps the record when per-account figures are written", () => {
    liveAccountSince();
    identity.uuid = "acct-b";
    login.changedAt = Date.parse("2026-09-14T10:30:00.000Z");
    liveAccountSince();
    rememberActiveQuota(reading("2026-09-14T11:00:00.000Z", 9));
    expect(readQuotaHistory()?.live?.accountUuid).toBe("acct-b");
  });
});

describe("readQuotaHistory", () => {
  it("rejects a file from a version it does not understand", () => {
    vfs.files[QUOTA_HISTORY_FILE] = JSON.stringify({ version: 99, accounts: { x: {} } });
    expect(readQuotaHistory()).toBeNull();
  });

  it("rejects unparseable content rather than throwing", () => {
    vfs.files[QUOTA_HISTORY_FILE] = "{ not json";
    expect(readQuotaHistory()).toBeNull();
  });

  it("has nothing to say about an account it has never seen", () => {
    expect(readProfileQuota("stranger")).toBeNull();
    expect(readProfileQuota("")).toBeNull();
  });
});
