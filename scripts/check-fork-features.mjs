#!/usr/bin/env node
/**
 * Checks docs/FORK-FEATURES.md against the test suite.
 *
 *   node scripts/check-fork-features.mjs          every referenced test exists
 *   node scripts/check-fork-features.mjs --list   print the unique test files
 *   node scripts/check-fork-features.mjs --run    check, then run vitest on them
 *                                                 (other arguments go to vitest)
 *
 * Each table row's "Guard tests" cell lists entries separated by <br>, each
 * written as  `path/to/file.test.ts` › "exact test name". A guard counts
 * only if that file has an it()/test() call (including .each/.skip/...) whose
 * first argument is a string literal equal to the name. Exits non-zero and
 * lists anything missing. Plain Node, no dependencies.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docPath = path.join(root, "docs", "FORK-FEATURES.md");
const ENTRY = /^`([^`]+)`\s*›\s*"(.*)"$/;

/** Split a Markdown table row into trimmed cells. */
function cells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Every feature row of every table in the document. */
function parseRows(markdown) {
  const rows = [];
  const problems = [];
  let header = null;
  const lines = markdown.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim().startsWith("|")) {
      header = null;
      return;
    }
    const row = cells(line);
    if (!header) {
      header = row.map((cell) => cell.toLowerCase());
      return;
    }
    if (row.every((cell) => /^:?-{3,}:?$/.test(cell))) return;
    const idColumn = header.indexOf("id");
    const guardColumn = header.findIndex((cell) => cell.startsWith("guard test"));
    if (idColumn < 0 || guardColumn < 0) return;
    const stateColumn = header.indexOf("state");
    const id = row[idColumn];
    const guards = [];
    for (const raw of (row[guardColumn] ?? "").split(/<br\s*\/?>/i)) {
      const text = raw.trim();
      if (!text) continue;
      const match = ENTRY.exec(text);
      if (match) guards.push({ file: match[1], name: match[2] });
      else problems.push(`${id} (line ${index + 1}): cannot read guard entry: ${text}`);
    }
    if (guards.length === 0) problems.push(`${id} (line ${index + 1}): no guard test listed`);
    rows.push({ id, line: index + 1, state: stateColumn >= 0 ? row[stateColumn] : "", guards });
  });
  return { rows, problems };
}

/** Read a JS string literal starting at `start`; returns [value, endIndex] or null. */
function readString(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let value = "";
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      value += { n: "\n", t: "\t", r: "\r" }[next] ?? next;
      i++;
    } else if (ch === quote) {
      return [value, i + 1];
    } else if (quote === "`" && ch === "$" && text[i + 1] === "{") {
      return null; // an interpolated name cannot be matched exactly
    } else {
      value += ch;
    }
  }
  return null;
}

/** Index just past the parenthesised group opening at `open`, skipping strings. */
function skipGroup(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
      i = j;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

/**
 * The source with comments blanked out (strings kept), so a commented-out
 * guard does not count as present. Approximate: a regex literal holding
 * "//" may hide the rest of its line, which can only report a guard as
 * missing, never as present.
 */
function stripComments(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Every it()/test() in a test file whose name is a plain string literal,
 * mapped to whether it is switched off (.skip / .todo).
 */
function testNames(rawSource) {
  const source = stripComments(rawSource);
  const names = new Map();
  // Not after "." or an identifier character: someRegex.test("x") is no test.
  const call =
    /(?<![.\w$])(?:it|test)\b((?:\s*\.\s*(?:each|skip|only|concurrent|sequential|fails|todo|skipIf|runIf))*)\s*\(/g;
  for (let match = call.exec(source); match; match = call.exec(source)) {
    let index = match.index + match[0].length - 1; // at "("
    if (/each|skipIf|runIf/.test(match[1])) {
      // it.each(table)("name", ...) / it.skipIf(cond)("name", ...)
      index = skipGroup(source, index);
      while (/\s/.test(source[index] ?? "")) index++;
      if (source[index] !== "(") continue;
    }
    index++;
    while (/\s/.test(source[index] ?? "")) index++;
    const literal = readString(source, index);
    if (literal) names.set(literal[0], /\b(?:skip|todo)\b/.test(match[1]));
  }
  return names;
}

function check() {
  if (!existsSync(docPath)) {
    console.error(`Missing ${path.relative(root, docPath)}`);
    process.exit(2);
  }
  const { rows, problems } = parseRows(readFileSync(docPath, "utf8"));
  const missing = [...problems];
  const cache = new Map();
  let guardCount = 0;
  for (const row of rows) {
    for (const guard of row.guards) {
      guardCount++;
      const file = path.join(root, guard.file);
      if (!cache.has(guard.file))
        cache.set(guard.file, existsSync(file) ? testNames(readFileSync(file, "utf8")) : null);
      const names = cache.get(guard.file);
      if (!names) missing.push(`${row.id}: test file not found: ${guard.file}`);
      else if (!names.has(guard.name))
        missing.push(`${row.id}: no test named "${guard.name}" in ${guard.file}`);
      else if (names.get(guard.name))
        missing.push(`${row.id}: test "${guard.name}" is switched off (.skip/.todo) in ${guard.file}`);
    }
  }
  const ids = rows.map((row) => row.id);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  for (const id of new Set(duplicates)) missing.push(`${id}: feature ID used more than once`);
  const files = [...new Set(rows.flatMap((row) => row.guards.map((guard) => guard.file)))].sort();
  const broken = rows.filter((row) => /broken/i.test(row.state));
  return { rows, missing, files, broken, guardCount };
}

const args = new Set(process.argv.slice(2));
const result = check();

if (args.has("--list")) {
  for (const file of result.files) console.log(file);
  process.exit(result.missing.length ? 1 : 0);
}

if (result.missing.length) {
  console.error(
    `Fork feature check FAILED: ${result.missing.length} problem(s) in docs/FORK-FEATURES.md`,
  );
  for (const problem of result.missing) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(
  `Fork feature check passed: ${result.rows.length} features, ${result.guardCount} guard tests in ${result.files.length} files.`,
);
if (result.broken.length) {
  console.log(
    `Marked BROKEN (their guard tests are expected to fail): ${result.broken.map((row) => row.id).join(", ")}`,
  );
}

if (args.has("--run")) {
  // Run vitest with node directly: no shell, so paths are passed as-is on Windows too.
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve("vitest/package.json");
  const bin = JSON.parse(readFileSync(manifestPath, "utf8")).bin;
  const vitest = path.join(path.dirname(manifestPath), typeof bin === "string" ? bin : bin.vitest);
  const extra = process.argv.slice(2).filter((arg) => arg !== "--run" && arg !== "--list");
  const child = spawn(process.execPath, [vitest, "run", ...result.files, ...extra], {
    cwd: root,
    stdio: "inherit",
  });
  child.on("error", (error) => {
    console.error(`Could not start vitest: ${error.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
}
