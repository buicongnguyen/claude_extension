/**
 * Fork guards: packaging, branding and test-harness rules that live in files
 * rather than in code. An upstream merge that takes upstream's package.json,
 * .vscodeignore or NOTICE wholesale fails here. See docs/FORK-FEATURES.md.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../../..");
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8");
const manifest = JSON.parse(read("package.json"));

interface Contribution {
  type?: string;
  default?: unknown;
  description?: string;
}

function settings(): Record<string, Contribution> {
  const configuration = manifest.contributes.configuration;
  const sections = Array.isArray(configuration) ? configuration : [configuration];
  return Object.assign(
    {},
    ...sections.map((section: { properties?: object }) => section.properties ?? {}),
  );
}

describe("fork packaging", () => {
  it("installs as the personal fork, never as the upstream extension", () => {
    // Same command/view IDs as upstream, so the extension ID must differ.
    expect(manifest.name).toBe("claude-manager-personal");
    expect(manifest.publisher).toBe("local-personal");
    expect(manifest.displayName).toBe("Claude Code Manager Personal");
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+-personal\.\d+$/);
  });

  it("points repository, issues and homepage at the fork, not at upstream", () => {
    expect(manifest.repository.url).toContain("buicongnguyen/claude_extension");
    expect(manifest.bugs.url).toContain("buicongnguyen/claude_extension");
    expect(manifest.homepage).toContain("buicongnguyen.github.io/claude_extension");
    // Upstream's Marketplace listing fields do not apply to a local VSIX.
    expect(manifest.sponsor).toBeUndefined();
    expect(manifest.qna).toBeUndefined();
  });

  it("is disabled in untrusted and virtual workspaces", () => {
    expect(manifest.capabilities.untrustedWorkspaces.supported).toBe(false);
    expect(manifest.capabilities.virtualWorkspaces.supported).toBe(false);
  });

  it("lists Show Account Switch Log in the Command Palette", () => {
    expect(manifest.contributes.commands).toContainEqual({
      command: "claudeManager.showAccountSwitchLog",
      title: "Claude Code Manager: Show Account Switch Log",
    });
  });

  it("turns account-focused mode on by default", () => {
    const setting = settings()["claudeManager.accountFocusedMode"];
    expect(setting).toMatchObject({ type: "boolean", default: true });
    expect(setting.description).toContain("Reload VS Code");
  });

  it("describes Open conversation and Continue task in the resume setting", () => {
    const description = settings()["claudeManager.sessions.resumeIn"].description ?? "";
    expect(description).toContain("Open conversation");
    expect(description).toContain("Continue task");
  });

  it("builds the personal VSIX into dist with a pinned packager", () => {
    const script: string = manifest.scripts["package:personal"];
    expect(script).toContain("@vscode/vsce@3.6.2");
    expect(script).toContain("-o dist/");
  });

  it("bundles the background session worker next to the extension", () => {
    const build = read("scripts/build-extension.mjs");
    expect(build).toContain("src/features/sessions/sessionWorker.ts");
    expect(build).toContain("dist/session-worker.js");
    expect(read("src/features/sessions/sessionWorkerClient.ts")).toContain("session-worker.js");
  });

  it("ships the fork's notes in the VSIX and leaves source maps out", () => {
    const ignore = read(".vscodeignore")
      .split(/\r?\n/)
      .map((line) => line.trim());
    const shipped = [
      "docs/PERSONAL-VERIFICATION.md",
      "docs/REVIEW-FIXES.md",
      "docs/RESUME-REVIEW.md",
      "docs/POST-RESET-REVIEW.md",
      "docs/UPSTREAM-README.md",
      "docs/ACCOUNT-PRESERVATION-2.15.7.md",
      "docs/AUTO-CONTINUE-2.15.8.md",
      "docs/ACCOUNT-LOGS-2.15.9.md",
      "docs/PERFORMANCE-2.15.10.md",
      "docs/ACCOUNT-REFRESH-2.15.11.md",
      "docs/ACCOUNT-IDENTITY-2.15.13.md",
    ];
    for (const doc of shipped) {
      expect(ignore).toContain(`!${doc}`);
      expect(fs.existsSync(path.join(root, doc))).toBe(true);
    }
    expect(ignore).toContain("dist/**/*.map");
  });

  it("keeps the Apache NOTICE naming the upstream base and the fork's changes", () => {
    const notice = read("NOTICE");
    expect(notice).toContain("modified version of Claude Code Manager");
    expect(notice).toContain("vishalguptax/claude-code-manager");
    expect(notice).toContain("not an upstream release");
    expect(read("LICENSE")).toContain("Apache License");
  });
});

describe("fork test harness", () => {
  it("runs every suite against a temporary home, never the real one", () => {
    const home = os.homedir();
    expect(path.basename(home)).toMatch(/^manager-unit-home-/);
    expect(path.resolve(home).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    expect(read("vitest.config.ts")).toContain('"src/__tests__/safeTestHome.ts"');
  });
});
