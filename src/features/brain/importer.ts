// Modified for the personal fork, October 2026. See NOTICE.
/**
 * Brain importer — unpacks a `.claudebrain.zip` written by exporter.ts
 * back onto disk. Caller confirms the destructive replace; existing
 * files at conflicting paths are overwritten.
 *
 * Merging mcpServers entries is still special-cased: they're written
 * back into the live `~/.claude.json` (not into a standalone file) so
 * the surrounding oauthAccount + userID + projects blocks survive.
 * Incoming entries replace same-named existing entries.
 *
 * When ~/.claude.json exists but can't be merged into safely (or its lock
 * can't be taken) the MCP entry is skipped with the reason as a warning,
 * and the rest of the archive still imports.
 */
import * as fs from "fs";
import * as path from "path";
import { CLAUDE_DIR, CLAUDE_JSON_FILE } from "../../core/config";
import { describeReadRefusal, readJsonObjectForWrite, writeFileAtomic } from "../../core/atomicWrite";
import { withLocks, CONFIG_LOCK } from "../../core/claudeLocks";
import { readZip, type ZipEntry } from "./zip";
import type { BrainManifest } from "./exporter";
import { resolveBrainPath } from "./surfaces";

export interface ImportSummary {
  /** Files written to a path that didn't exist before. */
  written: string[];
  /** Existing files whose contents were replaced by the incoming version. */
  overwritten: string[];
  /** Files in the archive we refused to restore (e.g. out-of-tree paths). */
  skipped: string[];
  /** mcpServers entry names written into ~/.claude.json (new or replaced). */
  mergedMcpServers: string[];
  /** Human-readable warnings to surface in the post-import toast. */
  warnings: string[];
}

export interface ConflictPreview {
  /** Destination paths that already exist and will be overwritten. */
  overwrites: string[];
  /** mcpServers entry names already present in ~/.claude.json. */
  mcpReplacements: string[];
}

/**
 * Write a file, creating parent directories. Overwrites existing
 * content when the bytes differ; skips the write when identical so
 * mtimes stay stable.
 */
function writeFileReplacing(
  absPath: string,
  data: Buffer,
  summary: ImportSummary,
): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const existed = fs.existsSync(absPath);
  if (existed) {
    try {
      const existing = fs.readFileSync(absPath);
      if (existing.equals(data)) {
        summary.written.push(absPath);
        return;
      }
    } catch {
      // unreadable — fall through and overwrite
    }
    // Replacing a file Claude Code may read at any moment (settings.json,
    // agents, skills): atomic, so it never sees a half-written one.
    writeFileAtomic(absPath, data);
    summary.overwritten.push(absPath);
    return;
  }
  writeFileAtomic(absPath, data);
  summary.written.push(absPath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function incomingMcpServers(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : null;
  } catch { return null; }
}

/**
 * The live ~/.claude.json, or null when it or its directory is a link or
 * junction (fork: a brain import never writes through a linked config
 * path). Anything else wrong with the file (a directory in its place, a
 * read error) is left for readJsonObjectForWrite to report.
 */
function unlinkedClaudeJson(): string | null {
  for (const p of [path.dirname(CLAUDE_JSON_FILE), CLAUDE_JSON_FILE]) {
    try {
      if (fs.lstatSync(p).isSymbolicLink()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return CLAUDE_JSON_FILE;
}

/**
 * Merge incoming mcpServers entries into ~/.claude.json, replacing
 * same-named entries. Throws, leaving the file untouched, when it can't
 * be merged into safely.
 */
function mergeMcpServers(raw: string, summary: ImportSummary): void {
  const servers = incomingMcpServers(raw);
  if (!servers) {
    summary.skipped.push("mcpServers (unparseable)");
    return;
  }
  if (Object.keys(servers).length === 0) return;

  const target = unlinkedClaudeJson();
  if (!target) {
    throw new Error(`MCP servers were not merged: ${CLAUDE_JSON_FILE} has a linked or invalid path, so it was left untouched`);
  }
  // ~/.claude.json also holds oauthAccount, per-project trust + MCP
  // approvals and onboarding state, and Claude Code rewrites it whole under
  // this lock. Holding it orders our read-modify-write against theirs (and
  // against this extension's own account switches).
  const locked = withLocks([CONFIG_LOCK], () => {
    const live = readLiveClaudeJson(target);
    const merged: Record<string, unknown> = { ...((live.mcpServers as Record<string, unknown> | undefined) ?? {}) };
    for (const [name, cfg] of Object.entries(servers)) merged[name] = cfg;
    live.mcpServers = merged;
    writeFileAtomic(target, JSON.stringify(live, null, 2));
  });
  if (!locked.ok) {
    throw new Error(
      `MCP servers were not merged: ${target} is locked by Claude Code. Try the import again in a moment`,
    );
  }
  summary.mergedMcpServers.push(...Object.keys(servers));
}

/**
 * Read ~/.claude.json for a merge, under the shared refusal rule
 * (readJsonObjectForWrite). A refused file — emptied by a rewrite in
 * progress, unreadable, or corrupt — throws: merging into `{}` and writing
 * it back would wipe the account, every project's trust and MCP approvals,
 * and onboarding state, keeping nothing but `mcpServers`. A live
 * `mcpServers` that is not an object is refused too (fork).
 */
function readLiveClaudeJson(target: string): Record<string, unknown> {
  // Fork: an empty ~/.claude.json is refused, not merged into as `{}`.
  const read = readJsonObjectForWrite(target, { refuseEmpty: true });
  if (!read.ok) throw new Error(`MCP servers were not merged: ${describeReadRefusal(target, read)}`);
  if (read.data.mcpServers !== undefined && !isRecord(read.data.mcpServers)) {
    throw new Error(`MCP servers were not merged: ${target} has an mcpServers value that isn't an object, so it was left untouched`);
  }
  return read.data;
}

export function importBrain(
  zipBuf: Buffer,
  workspacePath: string | undefined,
  pickSections: Array<"global" | "project">,
): ImportSummary {
  const summary: ImportSummary = {
    written: [],
    overwritten: [],
    skipped: [],
    mergedMcpServers: [],
    warnings: [],
  };

  const entries = readZip(zipBuf);
  const manifestEntry = entries.find((e) => e.path === "brain-manifest.json");
  let manifest: BrainManifest | null = null;
  if (manifestEntry) {
    try {
      manifest = JSON.parse(manifestEntry.data.toString("utf-8")) as BrainManifest;
    } catch {
      // ignore; sections derive from entry prefixes below
    }
  }

  for (const entry of entries) {
    if (entry.path === "brain-manifest.json") continue;

    let section: "global" | "project" | null = null;
    let relative = "";
    if (entry.path.startsWith("global/")) {
      section = "global";
      relative = entry.path.slice("global/".length);
    } else if (entry.path.startsWith("project/")) {
      section = "project";
      relative = entry.path.slice("project/".length);
    } else {
      summary.skipped.push(entry.path);
      continue;
    }
    if (!pickSections.includes(section)) continue;

    if (section === "global") {
      // Special-case mcpServers.json — merge instead of overwriting
      // the live ~/.claude.json contents.
      if (relative === "mcpServers.json") {
        // A refusal must not abort the loop: files already written would
        // stay written, the rest of the archive would be dropped, and the
        // summary of what did land would be lost with the exception.
        try {
          mergeMcpServers(entry.data.toString("utf-8"), summary);
        } catch (err) {
          summary.skipped.push(entry.path);
          summary.warnings.push((err as Error).message);
        }
        continue;
      }
      const abs = resolveBrainPath("global", CLAUDE_DIR, relative);
      if (!abs) {
        summary.skipped.push(entry.path);
        continue;
      }
      writeFileReplacing(abs, entry.data, summary);
      // settings.json from another machine often contains hooks
      // whose `command` begins with an absolute path only valid on
      // the source machine. Warn on import so users can fix them
      // before the next Claude session tries to run a missing
      // binary.
      if (relative === "settings.json") {
        const sourceWarnings = checkSettingsHookPaths(entry.data.toString("utf-8"));
        summary.warnings.push(...sourceWarnings);
      }
    } else if (section === "project") {
      if (!workspacePath) {
        summary.skipped.push(entry.path);
        continue;
      }
      const abs = resolveBrainPath("project", workspacePath, relative);
      if (!abs) {
        summary.skipped.push(entry.path);
        continue;
      }
      writeFileReplacing(abs, entry.data, summary);
      if (relative === ".claude/settings.json") {
        const sourceWarnings = checkSettingsHookPaths(entry.data.toString("utf-8"));
        summary.warnings.push(...sourceWarnings);
      }
    }
  }

  return summary;
}

/**
 * Inspect a settings.json blob for hooks whose `command` field starts
 * with an absolute path. Any such path that doesn't exist on the
 * importing machine becomes a warning in the summary, since the
 * Claude CLI would otherwise silently fail the hook at runtime with
 * ENOENT. Relative commands (`node script.js`) and plain shell words
 * (`echo hello`) are assumed fine — they resolve via $PATH.
 */
function checkSettingsHookPaths(raw: string): string[] {
  const warnings: string[] = [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return warnings;
  }
  const hooks = parsed.hooks as Record<string, unknown> | undefined;
  if (!hooks || typeof hooks !== "object") return warnings;

  for (const [eventName, matchers] of Object.entries(hooks)) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers) {
      const inner = (matcher as { hooks?: unknown }).hooks;
      if (!Array.isArray(inner)) continue;
      for (const hook of inner) {
        const command = (hook as { command?: unknown }).command;
        if (typeof command !== "string" || !command.trim()) continue;
        // First token = the executable. Tokenise on whitespace (shell
        // quoting not unrolled; safe upper bound for the check).
        const first = command.trim().split(/\s+/)[0] ?? "";
        if (!path.isAbsolute(first)) continue;
        if (!fs.existsSync(first)) {
          warnings.push(
            `Hook in ${eventName} references missing path: ${first}`,
          );
        }
      }
    }
  }
  return warnings;
}

/**
 * Dry-run the import to enumerate what would be overwritten. Caller
 * uses this to build a precise confirmation dialog before the
 * destructive write. Pure read — no filesystem mutation.
 */
export function previewConflicts(
  zipBuf: Buffer,
  workspacePath: string | undefined,
  pickSections: Array<"global" | "project">,
): ConflictPreview {
  const overwrites: string[] = [];
  const mcpReplacements: string[] = [];
  let entries: ZipEntry[];
  try {
    entries = readZip(zipBuf);
  } catch {
    return { overwrites, mcpReplacements };
  }

  for (const entry of entries) {
    if (entry.path === "brain-manifest.json") continue;

    let section: "global" | "project" | null = null;
    let relative = "";
    if (entry.path.startsWith("global/")) {
      section = "global";
      relative = entry.path.slice("global/".length);
    } else if (entry.path.startsWith("project/")) {
      section = "project";
      relative = entry.path.slice("project/".length);
    } else {
      continue;
    }
    if (!pickSections.includes(section)) continue;

    if (section === "global" && relative === "mcpServers.json") {
      // Preview only: a config that can't be merged into is reported as a
      // warning by the import itself, so it lists no replacements here.
      const incoming = incomingMcpServers(entry.data.toString("utf-8"));
      if (!incoming || Object.keys(incoming).length === 0) continue;
      const target = unlinkedClaudeJson();
      if (!target) continue;
      const read = readJsonObjectForWrite(target);
      if (!read.ok || !isRecord(read.data.mcpServers)) continue;
      const existing = read.data.mcpServers;
      for (const name of Object.keys(incoming)) {
        if (Object.hasOwn(existing, name)) mcpReplacements.push(name);
      }
      continue;
    }

    const root = section === "global" ? CLAUDE_DIR : workspacePath;
    if (!root) continue;
    const abs = resolveBrainPath(section, root, relative);
    if (!abs) continue;
    if (!fs.existsSync(abs)) continue;
    try {
      const existing = fs.readFileSync(abs);
      if (existing.equals(entry.data)) continue;
    } catch {
      // unreadable — count as overwrite candidate
    }
    overwrites.push(abs);
  }
  return { overwrites, mcpReplacements };
}

/** Expose just the manifest for pre-import UI (scope picker). */
export function readManifest(zipBuf: Buffer): BrainManifest | null {
  try {
    const entries = readZip(zipBuf);
    const m = entries.find((e) => e.path === "brain-manifest.json");
    if (!m) return null;
    return JSON.parse(m.data.toString("utf-8")) as BrainManifest;
  } catch {
    return null;
  }
}
