import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeSettingsValue } from "../parser";

// P6: a dotted key reaches the settings object one segment at a time. A
// segment such as "__proto__" walked onto Object.prototype, so "setting"
// `__proto__.polluted` changed every object in the extension host.

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cm-settings-key-"));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
  delete (Object.prototype as Record<string, unknown>).polluted;
});

describe("writeSettingsValue key safety", () => {
  for (const key of [
    "__proto__.polluted",
    "constructor.prototype.polluted",
    "a.__proto__.polluted",
    "prototype",
    "",
    "a..b",
  ]) {
    it(`refuses ${JSON.stringify(key)} without touching anything`, () => {
      const result = writeSettingsValue(key, "yes", "project", workspace);
      expect(result.ok).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(fs.existsSync(path.join(workspace, ".claude", "settings.json"))).toBe(false);
    });
  }

  it("still writes an ordinary nested key", () => {
    const result = writeSettingsValue("attribution.commit", "x", "project", workspace);
    expect(result.ok).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(workspace, ".claude", "settings.json"), "utf8"));
    expect(saved).toEqual({ attribution: { commit: "x" } });
  });
});
