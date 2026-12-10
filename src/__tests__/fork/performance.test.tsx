// @vitest-environment happy-dom
/**
 * Fork guards for large-history performance and account-focused mode that
 * no other suite covers: the search-index memory cap and what the panels
 * show while history work is paused or a preview is cut short.
 * Synthetic transcripts in a temporary folder. See docs/FORK-FEATURES.md.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/preact";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { h } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AccountTab from "../../features/account/webview/index";
import { _resetAccountState, accountData, loading } from "../../features/account/webview/model";
import { clearIndex, indexedCharCount, indexSession } from "../../features/sessions/searchIndex";
import type { SessionDetail } from "../../features/sessions/types";
import SessionsTab from "../../features/sessions/webview/index";
import {
  _resetSessionsSignals,
  detailSignal,
  handleMessage,
} from "../../features/sessions/webview/model";
import { DetailView } from "../../features/sessions/webview/ui/views/DetailView";
import { setVscodeApi } from "../../webview/shared/hooks";
import {
  _resetIntro,
  _resetMessageBus,
  accountFocusedMode,
  introVisible,
} from "../../webview/shared/model";

/** A complete AccountData, as the host would post it. */
function accountFixture() {
  return {
    profile: {
      email: "fork@example.test",
      displayName: "Fork User",
      organizationName: "",
      organizationRole: "",
      subscriptionType: "pro",
      rateLimitTier: "",
      accountCreatedAt: "",
      subscriptionCreatedAt: "",
      signedIn: true,
      tokenExpiresAt: 0,
      userID: "",
      accountUuid: "",
      startupCount: 0,
      firstUseDate: "",
      configCorrupted: false,
      credentialSource: "file" as const,
    },
    usage: {
      daily: [],
      dailyTokens: [],
      dailyOwnTokens: [],
      activeDays: 0,
      totalDays: 0,
      mostActiveDay: "",
      longestStreak: 0,
      currentStreak: 0,
      byModel: [],
      favoriteModel: "",
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      totalSessions: 0,
      totalMessages: 0,
      longestSessionMs: 0,
      firstSessionDate: "",
      lastComputedDate: "",
      totalCostUsd: 0,
      pricesEffectiveDate: "",
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      cacheHitRatio: 0,
      byProject: [],
      byTool: [],
      byMcpServer: [],
    },
    settings: {
      model: "",
      voiceEnabled: false,
      commitAttribution: "",
      prAttribution: "",
      statusLineCommand: "",
      includeCoAuthoredBy: false,
      spinnerTipsEnabled: false,
      defaultMode: "" as const,
      additionalDirectories: [],
      cleanupPeriodDays: 0,
      effortLevel: "",
      includeCoAuthoredBySet: false,
      commitAttributionSet: false,
      prAttributionSet: false,
      alwaysThinkingEnabled: true,
      sandboxEnabled: false,
      disableBypassPermissionsMode: false,
      autoCompactEnabled: true,
      autoCompactWindow: 0,
      fileCheckpointingEnabled: true,
      autoMemoryEnabled: true,
      includeGitInstructions: true,
      outputStyle: "",
      editorMode: "",
      verbose: false,
    },
    permissions: [],
    availableModels: [],
    savedProfiles: [],
    activeProfileSlug: null,
    settingsSnapshots: [],
    usageWarming: false,
  };
}

function detail(over: Partial<SessionDetail> = {}): SessionDetail {
  return {
    id: "a",
    name: "Large session",
    project: "proj",
    projectPath: "/p",
    branch: "main",
    entrypoint: "cli",
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_300_000,
    messageCount: 2,
    summary: "",
    prompts: [],
    projectKey: "proj",
    searchHaystack: "",
    messages: [
      { role: "user", content: "first", timestamp: "" },
      { role: "assistant", content: "latest", timestamp: "" },
    ],
    totalMessages: 2,
    detailMode: "last",
    ...over,
  } as SessionDetail;
}

beforeEach(() => {
  _resetMessageBus();
  _resetAccountState();
  _resetSessionsSignals();
  setVscodeApi({ postMessage: vi.fn() });
});
afterEach(() => {
  cleanup();
  setVscodeApi(null);
  accountFocusedMode.value = false;
});

describe("search index memory cap", () => {
  it("keeps the full-text search index within 32M characters across sessions", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manager-fork-index-"));
    try {
      clearIndex();
      // Each session reaches the 2M-character per-session cap; 17 of them
      // would hold ~35.7M characters without the fork's total budget.
      const record = `${JSON.stringify({ message: { role: "user", content: "x".repeat(700_000) } })}\n`;
      for (let i = 0; i < 17; i++) {
        const file = path.join(dir, `session-${i}.jsonl`);
        fs.writeFileSync(file, record.repeat(3));
        indexSession(`session-${i}`, file);
      }
      // Filled to the budget (older sessions evicted), never past it.
      expect(indexedCharCount()).toBeGreaterThan(28 * 1024 * 1024);
      expect(indexedCharCount()).toBeLessThanOrEqual(32 * 1024 * 1024);
    } finally {
      clearIndex();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("account-focused mode in the panel", () => {
  it("replaces detailed usage with a paused notice on the Account tab", async () => {
    accountFocusedMode.value = true;
    render(h(AccountTab, {}));
    accountData.value = accountFixture() as never;
    loading.value = false;
    await waitFor(() => expect(screen.getByText("Profile")).toBeTruthy());
    expect(
      screen.getByText(/Account-focused mode: detailed usage and conversation history are paused/),
    ).toBeTruthy();
    expect(screen.queryByText("Usage")).toBeNull();
  });

  it("shows the Sessions tab as paused, with how to turn the mode off", () => {
    accountFocusedMode.value = true;
    render(h(SessionsTab, {}));
    expect(screen.getByText("Account-focused mode")).toBeTruthy();
    expect(screen.getByText(/turn off Claude Manager: Account Focused Mode/)).toBeTruthy();
  });

  it("does not play the first-run sessions intro in account-focused mode", () => {
    _resetIntro();
    handleMessage({ type: "settings", accountFocusedMode: true, demoSeen: false } as never);
    expect(introVisible.value).toBe(false);
    // Full mode still plays it once.
    handleMessage({ type: "settings", accountFocusedMode: false, demoSeen: false } as never);
    expect(introVisible.value).toBe(true);
    _resetIntro();
  });
});

describe("large conversation preview", () => {
  it("tells the user when a large conversation's preview is limited", () => {
    detailSignal.value = detail({ previewLimited: true });
    render(h(DetailView, { context: "sidebar" }));
    expect(screen.getByText(/Preview limited for a large conversation/)).toBeTruthy();
  });
});
