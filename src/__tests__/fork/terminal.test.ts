/**
 * Fork guard for terminal input: Manager never types a prompt or slash
 * command into Claude on a timer. runInTerminal still accepts a timed
 * follow-up (upstream API), so an upstream merge could bring a caller back;
 * this scan fails if any product file passes one. Callers must use
 * launchClaudeWithInput (Copy input) instead. See docs/FORK-FEATURES.md.
 */
import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";

const srcRoot = path.resolve(__dirname, "../..");

function productFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "__mocks__")
        files.push(...productFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

/** Top-level argument count of the call whose "(" is at `open`. */
function argumentCount(text: string, open: number): number {
  let depth = 0;
  let commas = 0;
  let quote: string | null = null;
  let empty = true;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      empty = false;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return empty ? 0 : commas + 1;
    } else if (ch === "," && depth === 1) {
      commas++;
    } else if (depth >= 1 && !/\s/.test(ch)) {
      empty = false;
    }
  }
  return commas + 1;
}

describe("terminal input", () => {
  it("never types a follow-up prompt or slash command into Claude on a timer", () => {
    const offenders: string[] = [];
    let calls = 0;
    for (const file of productFiles(srcRoot)) {
      const text = fs.readFileSync(file, "utf8");
      for (const match of text.matchAll(/\brunInTerminal\(/g)) {
        const before = text.slice(Math.max(0, (match.index ?? 0) - 16), match.index);
        if (/function\s+$/.test(before)) continue; // the definition itself
        calls++;
        const open = (match.index ?? 0) + match[0].length - 1;
        if (argumentCount(text, open) > 2) offenders.push(path.relative(srcRoot, file));
      }
    }
    expect(calls).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
