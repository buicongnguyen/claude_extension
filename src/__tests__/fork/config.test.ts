/**
 * Fork guards for config-file safety that no other suite covers with a
 * fixed test name: a settled empty ~/.claude.json is never merged into by a
 * Brain import, and settings keys cannot reach Object.prototype.
 * Temporary home only. See docs/FORK-FEATURES.md.
 */

import * as fs from "fs";
import * as path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { HOME } = vi.hoisted(() => {
  const fs = require("fs") as typeof import("fs");
  const os = require("os") as typeof import("os");
  const path = require("path") as typeof import("path");
  return { HOME: fs.mkdtempSync(path.join(os.tmpdir(), "manager-fork-config-")) };
});
vi.mock("os", async () => ({
  ...(await vi.importActual<typeof import("os")>("os")),
  homedir: () => HOME,
}));

import { writeSettingsValue } from "../../features/account/parser";
import { importBrain, previewConflicts } from "../../features/brain/importer";
import { writeZip } from "../../features/brain/zip";

const workspace = path.join(HOME, "workspace");
const config = path.join(HOME, ".claude.json");
const mcpArchive = writeZip([
  {
    path: "global/mcpServers.json",
    data: Buffer.from('{"mcpServers":{"new":{"command":"demo"}}}'),
  },
]);

beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
});
afterEach(() => {
  delete (Object.prototype as Record<string, unknown>).polluted;
});
afterAll(() => fs.rmSync(HOME, { recursive: true, force: true }));

describe("Brain import into a settled empty ~/.claude.json", () => {
  it("refuses to merge MCP servers into a long-empty ~/.claude.json and leaves it untouched", () => {
    fs.writeFileSync(config, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(config, old, old);
    expect(previewConflicts(mcpArchive, workspace, ["global"]).mcpReplacements).toEqual([]);
    const result = importBrain(mcpArchive, workspace, ["global"]);
    expect(result.mergedMcpServers).toEqual([]);
    expect(result.skipped).toEqual(["global/mcpServers.json"]);
    expect(result.warnings).toEqual([expect.stringContaining("is empty")]);
    expect(fs.readFileSync(config, "utf8")).toBe("");
  });
});

describe("settings key safety", () => {
  it("refuses settings keys that would reach Object.prototype and writes nothing", () => {
    for (const key of [
      "__proto__.polluted",
      "constructor.prototype.polluted",
      "a.__proto__.polluted",
    ]) {
      expect(writeSettingsValue(key, "yes", "project", workspace).ok).toBe(false);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(fs.existsSync(path.join(workspace, ".claude", "settings.json"))).toBe(false);
  });
});
