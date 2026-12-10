/**
 * Fork guards for usage/quota: after a login made while VS Code was closed,
 * neither the usage reading nor the status bar shows the previous login's
 * figures as the new account's. See docs/FORK-FEATURES.md.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { QuotaResult } from "../../features/account/quota";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const MINUTE = 60_000;

const state = vi.hoisted(() => ({
  /** When set, the status bar reads this instead of the real readQuota. */
  result: null as QuotaResult | null,
  /** statusline.json as the tap wrote it; null = missing. */
  cache: null as string | null,
  /** epoch ms the signed-in account became live, as recorded on disk. */
  since: 0,
}));

vi.mock("fs", async (original) => {
  const actual = await original<typeof import("fs")>();
  return {
    ...actual,
    readFileSync: ((file: unknown, ...rest: unknown[]) => {
      if (typeof file === "string" && file.endsWith("statusline.json")) {
        if (state.cache === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return state.cache;
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof actual.readFileSync,
  };
});
vi.mock("../../features/account/statuslineInstall", () => ({ isStatuslineInstalled: () => true }));
vi.mock("../../features/account/quotaHistory", async (original) => ({
  ...(await original<typeof import("../../features/account/quotaHistory")>()),
  liveAccountSince: () => state.since,
}));
vi.mock("../../features/account/quota", async (original) => {
  const actual = await original<typeof import("../../features/account/quota")>();
  return {
    ...actual,
    readQuota: (workspace?: string) => state.result ?? actual.readQuota(workspace),
  };
});
vi.mock("../../core/claudeJsonCache", async (original) => ({
  ...(await original<typeof import("../../core/claudeJsonCache")>()),
  readClaudeJsonParsed: () => ({ oauthAccount: { accountUuid: "acct-b" } }),
}));

import { readQuota } from "../../features/account/quota";
import { startQuotaStatusBar } from "../../features/account/quotaStatusBar";

/** A render captured `capturedAgoMs` before now, with the login recorded at `sinceIso`. */
function render(capturedAgoMs: number, sinceIso: string): QuotaResult {
  const capturedAt = new Date(NOW - capturedAgoMs).toISOString();
  return {
    ok: true,
    data: {
      quota: {
        fiveHour: { utilization: 80, resetsAt: new Date(NOW + 2 * 60 * MINUTE).toISOString() },
        sevenDay: null,
        spendLimit: null,
        capturedAt,
        fetchedAt: capturedAt,
        accountSince: sinceIso,
      },
      live: {
        model: "Synthetic",
        contextUsedPercent: 1,
        contextSize: 1,
        contextTokens: null,
        sessionCostUsd: 0,
        linesAdded: 0,
        linesRemoved: 0,
        version: "2.1.300",
        capturedAt,
        sessionName: "",
        promptCache: null,
        pr: null,
        worktree: null,
        repo: null,
      },
    },
  } as QuotaResult;
}

beforeEach(() => {
  state.result = null;
  state.cache = null;
  state.since = 0;
});

describe("usage reading", () => {
  it("carries the time the signed-in account became live, recorded across restarts", () => {
    state.since = NOW - 5 * MINUTE;
    state.cache = JSON.stringify({
      capturedAt: NOW - 30 * MINUTE,
      version: "2.1.300",
      model: { id: "synthetic", displayName: "Synthetic" },
      context: { usedPercent: 1, size: 1 },
      cost: { totalUsd: 0, durationMs: 1, linesAdded: 0, linesRemoved: 0 },
      rateLimits: { fiveHour: { usedPercent: 80, resetsAt: Math.floor((NOW + 3_600_000) / 1000) } },
    });
    const result = readQuota();
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.data.quota.accountSince).toBe(new Date(NOW - 5 * MINUTE).toISOString());
  });
});

describe("status bar after a login made while VS Code was closed", () => {
  let item: {
    text: string;
    tooltip: string;
    command: string;
    backgroundColor: unknown;
    show: () => void;
    dispose: () => void;
  };
  let subscriptions: Array<{ dispose: () => void }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    item = {
      text: "",
      tooltip: "",
      command: "",
      backgroundColor: undefined,
      show: vi.fn(),
      dispose: vi.fn(),
    };
    vi.spyOn(vscode.window, "createStatusBarItem").mockReturnValue(
      item as unknown as vscode.StatusBarItem,
    );
    subscriptions = [];
  });

  afterEach(() => {
    for (const subscription of subscriptions) subscription.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("hides figures captured before the recorded login, even on the first look after a restart", () => {
    // Captured 30 min ago, but this account only became live 5 min ago.
    state.result = render(30 * MINUTE, new Date(NOW - 5 * MINUTE).toISOString());
    startQuotaStatusBar({ subscriptions } as unknown as vscode.ExtensionContext);
    expect(item.text).toBe("$(sparkle) Claude Code Manager");
  });

  it("shows figures captured after the recorded login", () => {
    state.result = render(1 * MINUTE, new Date(NOW - 5 * MINUTE).toISOString());
    startQuotaStatusBar({ subscriptions } as unknown as vscode.ExtensionContext);
    expect(item.text).toBe("$(sparkle) 5h 80%");
  });
});
