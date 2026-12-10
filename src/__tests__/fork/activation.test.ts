/**
 * Fork guards: how the personal fork starts. It refuses to run beside the
 * original Manager, and account-focused mode (the default) skips the
 * history-heavy background work. See docs/FORK-FEATURES.md.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { _resetListeners } from "../../__mocks__/vscode";
import { isAccountFocusedMode, setAccountFocusedMode } from "../../core/workloadPolicy";
import { activate } from "../../extension/extension";
import { refreshSettings } from "../../features/sessions/providerActions";
import { ClaudeSessionViewProvider } from "../../features/sessions/viewProvider";

const spies = vi.hoisted(() => ({
  watcher: vi.fn(() => ({ dispose: () => {} })),
  tap: vi.fn(),
  warmModels: vi.fn(async () => []),
}));

vi.mock("../../features/account/accountAudit", () => ({
  initializeAccountAudit: vi.fn(),
  closeAccountAudit: vi.fn(),
  auditAccountEvent: vi.fn(),
  safeAccountErrorCode: () => "unknown",
  withAccountAudit: (_action: string, work: () => unknown) => work(),
  readAccountAuditLog: () => "",
}));
vi.mock("../../features/account/profileVault", () => ({
  initializeProfileVault: async () => {},
  closeProfileVault: () => {},
}));
vi.mock("../../features/sessions/activeSessionWatcher", () => ({
  startActiveSessionWatcher: spies.watcher,
}));
vi.mock("../../features/sessions/sessionTapPolicy", async (original) => ({
  ...(await original<typeof import("../../features/sessions/sessionTapPolicy")>()),
  syncSessionTap: spies.tap,
  watchTerminalLinkingSetting: () => ({ dispose: () => {} }),
}));
vi.mock("../../features/account/models", async (original) => ({
  ...(await original<typeof import("../../features/account/models")>()),
  warmModelCache: spies.warmModels,
}));

function makeContext() {
  const bag = new Map<string, unknown>();
  return {
    subscriptions: [] as Array<{ dispose: () => void }>,
    globalStorageUri: { fsPath: "/synthetic-extension-storage" },
    extensionUri: { fsPath: "/ext", scheme: "file", path: "/ext" },
    globalState: {
      get: <T>(key: string): T | undefined => bag.get(key) as T | undefined,
      update: async (key: string, value: unknown) => {
        bag.set(key, value);
      },
    },
  } as unknown as vscode.ExtensionContext;
}

/** VS Code settings as the user left them, apart from account-focused mode. */
function accountFocusedSetting(value: boolean | undefined): void {
  vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
    get: (key: string, defaultValue?: unknown) =>
      key === "accountFocusedMode" && value !== undefined ? value : defaultValue,
    inspect: () => undefined,
    update: async () => {},
  } as unknown as ReturnType<typeof vscode.workspace.getConfiguration>);
}

beforeEach(() => {
  _resetListeners();
  vi.spyOn(ClaudeSessionViewProvider.prototype, "refreshSettings").mockImplementation(() => {});
  spies.watcher.mockClear();
  spies.tap.mockClear();
  spies.warmModels.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  setAccountFocusedMode(false);
});

describe("activation next to the original Manager", () => {
  it("refuses to start while the original Claude Code Manager is installed", async () => {
    vi.spyOn(vscode.extensions, "getExtension").mockImplementation((id: string) =>
      id === "vishalguptax.claude-manager" ? ({ id } as vscode.Extension<unknown>) : undefined,
    );
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const panel = vi.spyOn(vscode.window, "registerWebviewViewProvider");
    await expect(activate(makeContext())).rejects.toThrow(/original Claude Code Manager/);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Disable or uninstall the original Claude Code Manager"),
    );
    // Nothing of the fork is wired up beside it.
    expect(panel).not.toHaveBeenCalled();
  });
});

describe("account-focused mode at activation", () => {
  it("starts in account-focused mode by default, without session polling, hook sync or model scans", async () => {
    accountFocusedSetting(undefined);
    await activate(makeContext());
    expect(isAccountFocusedMode()).toBe(true);
    expect(spies.watcher).not.toHaveBeenCalled();
    expect(spies.tap).not.toHaveBeenCalled();
    expect(spies.warmModels).not.toHaveBeenCalled();
  });

  it("runs the full history features once account-focused mode is turned off", async () => {
    accountFocusedSetting(false);
    await activate(makeContext());
    expect(isAccountFocusedMode()).toBe(false);
    expect(spies.watcher).toHaveBeenCalledOnce();
    expect(spies.tap).toHaveBeenCalled();
    expect(spies.warmModels).toHaveBeenCalled();
  });

  it("tells the panel about account-focused mode in every settings push", () => {
    const postMessage = vi.fn();
    const ctx = { getWebview: () => ({ postMessage }), globalState: undefined };
    const settingsPushes = () =>
      postMessage.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === "settings");
    setAccountFocusedMode(true);
    refreshSettings(ctx as unknown as Parameters<typeof refreshSettings>[0]);
    setAccountFocusedMode(false);
    refreshSettings(ctx as unknown as Parameters<typeof refreshSettings>[0]);
    expect(settingsPushes().map((message) => message.accountFocusedMode)).toEqual([true, false]);
  });
});
