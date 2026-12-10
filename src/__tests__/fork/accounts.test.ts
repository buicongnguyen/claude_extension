/**
 * Fork guards for saved accounts that no other suite covers: where the
 * encrypted vault lives, and what the switch confirmation tells the user.
 * Synthetic accounts in a temporary home only. See docs/FORK-FEATURES.md.
 */

import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => {
  const fileSystem = require("fs") as typeof import("fs");
  const paths = require("path") as typeof import("path");
  const os = require("os") as typeof import("os");
  const home = fileSystem.mkdtempSync(paths.join(os.tmpdir(), "manager-fork-accounts-"));
  return {
    home,
    claude: paths.join(home, ".claude"),
    vault: paths.join(home, "vault"),
    json: paths.join(home, ".claude.json"),
  };
});
vi.mock("os", async (original) => ({
  ...(await original<typeof import("os")>()),
  homedir: () => fixture.home,
}));
vi.mock("../../core/config", async (original) => ({
  ...(await original<typeof import("../../core/config")>()),
  CLAUDE_DIR: fixture.claude,
  SECURE_STORAGE_DIR: fixture.claude,
  CLAUDE_JSON_FILE: fixture.json,
}));

import { clearClaudeJsonCache } from "../../core/claudeJsonCache";
import { SNAPSHOT_FILE } from "../../features/account/accountSnapshot";
import { listProfiles, saveProfile } from "../../features/account/profiles";
import { closeProfileVault, initializeProfileVault } from "../../features/account/profileVault";
import { buildSwitchConfirmDetail } from "../../features/sessions/hostContext";

const originalPlatform = process.platform;
const credentialsFile = path.join(fixture.claude, ".credentials.json");
/** Where upstream keeps its plaintext saved accounts. */
const upstreamPlaintextDir = path.join(fixture.claude, "manager-accounts");

function login(account: string): void {
  fs.writeFileSync(
    fixture.json,
    JSON.stringify({
      oauthAccount: { accountUuid: account, emailAddress: `${account}@example.test` },
      userID: "synthetic-device",
    }),
  );
  fs.writeFileSync(
    credentialsFile,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: `synthetic-access-${account}`,
        refreshToken: `synthetic-refresh-${account}`,
      },
    }),
  );
  clearClaudeJsonCache();
}

/** Every file under `dir` with its bytes, for an unchanged-folder check. */
function snapshotTree(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(dir, file)] = fs.readFileSync(file, "utf8");
  }
  return files;
}

beforeEach(async () => {
  // File-based credentials on every OS: the Keychain is never touched.
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  fs.mkdirSync(fixture.claude, { recursive: true });
  clearClaudeJsonCache();
  const secrets = new Map<string, string>();
  await initializeProfileVault(
    {
      get: async (name) => secrets.get(name),
      store: async (name, value) => {
        secrets.set(name, value);
      },
    },
    fixture.vault,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  closeProfileVault();
  clearClaudeJsonCache();
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  if (!path.basename(fixture.home).startsWith("manager-fork-accounts-"))
    throw new Error("Unsafe fixture cleanup");
  fs.rmSync(fixture.home, { recursive: true, force: true });
});

describe("encrypted vault location", () => {
  it("keeps saved accounts in the encrypted vault and never reads or changes upstream's plaintext accounts folder", () => {
    // A plaintext account left behind by the original Manager.
    const old = path.join(upstreamPlaintextDir, "old-upstream-account");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(
      path.join(old, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "synthetic-access-old",
          refreshToken: "synthetic-refresh-old",
        },
      }),
    );
    fs.writeFileSync(
      path.join(old, ".claude.json"),
      JSON.stringify({ oauthAccount: { accountUuid: "old", emailAddress: "old@example.test" } }),
    );
    fs.writeFileSync(path.join(old, "meta.json"), JSON.stringify({ label: "Upstream plaintext" }));
    const before = snapshotTree(upstreamPlaintextDir);

    login("alice");
    expect(saveProfile("Account 1").ok).toBe(true);

    // Only the vault's own account is listed: the plaintext one is not imported.
    expect(listProfiles().map((profile) => profile.label)).toEqual(["Account 1"]);
    expect(snapshotTree(upstreamPlaintextDir)).toEqual(before);
    // The saved copy is one encrypted file: no token, email or label in clear text.
    const slots = fs
      .readdirSync(fixture.vault, { withFileTypes: true })
      .filter((entry) => entry.isDirectory());
    expect(slots).toHaveLength(1);
    const stored = fs
      .readFileSync(path.join(fixture.vault, slots[0].name, SNAPSHOT_FILE))
      .toString("latin1");
    for (const secret of [
      "synthetic-access-alice",
      "synthetic-refresh-alice",
      "alice@example.test",
      "Account 1",
    ]) {
      expect(stored).not.toContain(secret);
    }
  });
});

describe("switch confirmation", () => {
  it("asks to close Claude chats and terminals, reload, and check /status", () => {
    const detail = buildSwitchConfirmDetail(undefined);
    expect(detail).toContain("Claude chat tabs");
    expect(detail).toContain("Reload the VS Code window after switching");
    expect(detail).toContain("/status");
  });
});
