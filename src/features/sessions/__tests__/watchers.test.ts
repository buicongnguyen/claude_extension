import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as vscode from "vscode";
import * as path from "path";
import { setAccountFocusedMode } from "../../../core/workloadPolicy";

/**
 * Watcher dispatch tests. We exercise `createWatchers` directly with a
 * hand-rolled WatcherContext and a spied `createFileSystemWatcher` that
 * captures each pattern's change handler, so a test can fire a synthetic
 * file event and assert what gets pushed to the webview.
 *
 * Focus: a transcript append must refresh the Usage tab. The account
 * watcher only fires on settings/credentials writes, never on a
 * transcript append, so the session-data path re-pushes `accountData`
 * itself — otherwise token usage froze for the whole of an active session.
 */

let __parseAccountCalls = 0;
vi.mock("../parser", () => ({
  parseSessions: () => [],
  groupSessions: () => [],
  getStats: () => ({ totalSessions: 0, totalProjects: 0, thisWeek: 0, totalMessages: 0 }),
  getLastParseWarning: () => null,
  // "missing" ids resolve to null (deleted/unreadable) so the no-mutation
  // early-return branch is exercised; everything else reparses cleanly.
  reparseSessionsBatch: (ids: string[]) =>
    new Map(
      ids.map((id) => [
        id,
        id.includes("missing") ? null : { id, endTime: 1, projectPath: "/p" },
      ]),
    ),
  readLiveSessions: () => new Map(),
  applyLiveState: () => false,
}));
vi.mock("../state", () => ({
  loadState: () => ({ pinned: [], renames: {} }),
}));
vi.mock("../../../extension/workspace", () => ({
  getWorkspace: () => undefined,
}));
vi.mock("../../account/parser", () => ({
  parseAccountData: () => {
    __parseAccountCalls++;
    return { profile: { userID: "u-1" } };
  },
}));
// Usage aggregate warm is awaited before the usage re-push; resolve instantly
// so the test only has to flush microtasks, not run the real corpus read.
vi.mock("../../account/projectStats", () => ({
  warmUsageAggregate: () => Promise.resolve(),
}));
vi.mock("../../account/quota", () => ({
  readQuota: () => ({ ok: false }),
}));
let __syncOutcomes: Array<{ kind: string; retryInMs?: number }> = [];
let __syncCalls = 0;
vi.mock("../../account/profiles", () => ({
  syncActiveProfile: () => {
    __syncCalls++;
    return __syncOutcomes.shift() ?? { kind: "none" };
  },
}));

vi.mock("../../../core/claudeJsonCache", () => ({ clearClaudeJsonCache: vi.fn() }));
import { clearClaudeJsonCache } from "../../../core/claudeJsonCache";
import { createWatchers, type WatcherContext } from "../watchers";

type Handler = (uri: vscode.Uri) => void;
interface Captured {
  base: string;
  glob: string;
  handlers: Handler[];
}

let captured: Captured[];
let posted: Array<{ type: string; [k: string]: unknown }>;
let reloadedFeatures: string[];

function makeCtx(): WatcherContext {
  const sessions: Array<{ id: string }> = [];
  return {
    getWebview: () =>
      ({
        postMessage: (m: { type: string }) => {
          posted.push(m as { type: string });
          return Promise.resolve(true);
        },
      }) as unknown as vscode.Webview,
    getSessions: () => sessions as never,
    setSessions: (s) => {
      sessions.length = 0;
      sessions.push(...(s as Array<{ id: string }>));
    },
    postWorkspacePath: () => {},
    buildSearchIndex: () => {},
    refreshLiveState: () => {},
    checkForIdentityChange: () => {},
    reloadConfigFeature: (feature) => {
      reloadedFeatures.push(feature);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  __parseAccountCalls = 0;
  __syncCalls = 0;
  __syncOutcomes = [];
  captured = [];
  posted = [];
  reloadedFeatures = [];
  vi.spyOn(vscode.workspace, "createFileSystemWatcher").mockImplementation(
    (pattern: unknown) => {
      const pat = pattern as { base?: { fsPath?: string }; pattern?: string };
      const entry: Captured = {
        base: pat?.base?.fsPath ?? "",
        glob: typeof pat?.pattern === "string" ? pat.pattern : "",
        handlers: [],
      };
      captured.push(entry);
      const add = (l: Handler) => {
        entry.handlers.push(l);
        return { dispose: () => {} };
      };
      return {
        onDidChange: add,
        onDidCreate: add,
        onDidDelete: add,
        dispose: () => {},
      } as unknown as vscode.FileSystemWatcher;
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Find the transcript watcher (base ends with `projects`, glob `**\/*.jsonl`). */
function transcriptWatcher(): Captured {
  const w = captured.find((c) => /projects$/.test(c.base) && c.glob === "**/*.jsonl");
  if (!w) throw new Error("transcript watcher not registered");
  return w;
}

describe("createWatchers — transcript change refreshes the Usage tab", () => {
  it("re-posts accountData after a transcript append (debounced)", async () => {
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);

    const w = transcriptWatcher();
    const fakeUri = {
      fsPath: path.join(w.base, "slug", "abc-123.jsonl"),
    } as vscode.Uri;
    for (const h of w.handlers) h(fakeUri);

    // Nothing fires before the 1000ms session-reparse debounce elapses.
    expect(posted.map((m) => m.type)).not.toContain("accountData");

    await vi.advanceTimersByTimeAsync(1000);
    // The usage re-push awaits warmUsageAggregate — flush the microtask queue
    // so its continuation (the accountData post) runs before we assert.
    await Promise.resolve();
    await Promise.resolve();

    // Session list refreshed AND usage re-pushed off the same event.
    const types = posted.map((m) => m.type);
    expect(types).toContain("sessions");
    expect(types).toContain("accountData");
    expect(__parseAccountCalls).toBe(1);

    disposable.dispose();
  });

  it("re-posts accountData even when the session list did not change", async () => {
    // reparseOneSession returns null → session dropped / no-op mutation,
    // but a live session may still have burned tokens. The finally-push
    // must run regardless so usage never stalls.
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);

    const w = transcriptWatcher();
    const fakeUri = {
      fsPath: path.join(w.base, "slug", "missing.jsonl"),
    } as vscode.Uri;
    for (const h of w.handlers) h(fakeUri);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(posted.map((m) => m.type)).toContain("accountData");

    disposable.dispose();
  });

  it("flushes the reparse by the max-wait cap under continuous appends", async () => {
    // A live session appends ~1/sec. Firing every 900ms keeps resetting the
    // 1000ms trailing debounce, so a pure trailing debounce would never flush
    // while generating. The 3000ms max-wait cap must force a flush anyway.
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);
    const w = transcriptWatcher();
    const uri = { fsPath: path.join(w.base, "slug", "live-1.jsonl") } as vscode.Uri;

    for (let elapsed = 0; elapsed < 3000; elapsed += 900) {
      for (const h of w.handlers) h(uri);
      await vi.advanceTimersByTimeAsync(900);
    }

    expect(posted.map((m) => m.type)).toContain("sessions");

    disposable.dispose();
  });
});

describe("createWatchers — config artifacts update live", () => {
  /** First captured watcher whose glob matches. */
  function watcherByGlob(glob: string): Captured {
    const w = captured.find((c) => c.glob === glob);
    if (!w) throw new Error(`no watcher registered for glob ${glob}`);
    return w;
  }

  it.each([
    ["skills", "**/SKILL.md"],
    ["commands", "**/*.{md,toml}"],
    ["agents", "**/*.md"],
    ["mcp", "mcp.json"],
    ["hooks", "settings.json"],
  ])("re-parses %s when its files change (debounced)", async (feature, glob) => {
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);

    const w = watcherByGlob(glob);
    for (const h of w.handlers) h({ fsPath: "x" } as vscode.Uri);

    // Nothing before the per-feature debounce elapses.
    expect(reloadedFeatures).not.toContain(feature);
    await vi.advanceTimersByTimeAsync(250);
    expect(reloadedFeatures).toContain(feature);

    disposable.dispose();
  });

  // A `claude plugin install` finishes by rewriting the install registry; the
  // plugin's skills, commands, agents and servers arrive with it.
  it("refreshes every tab a plugin install feeds when the install registry changes", () => {
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);

    const registry = captured.filter(
      (c) => /plugins$/.test(c.base) && c.glob === "installed_plugins.json",
    );
    for (const w of registry) for (const h of w.handlers) h({ fsPath: "x" } as vscode.Uri);
    vi.advanceTimersByTime(250);

    expect([...reloadedFeatures].sort()).toEqual(["agents", "commands", "mcp", "plugins", "skills"]);
    disposable.dispose();
  });

  it("refreshes the Plugins tab when a marketplace refreshes", () => {
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);

    const w = captured.find((c) => /plugins$/.test(c.base) && c.glob === "known_marketplaces.json");
    if (!w) throw new Error("marketplace registry watcher not registered");
    for (const h of w.handlers) h({ fsPath: "x" } as vscode.Uri);
    vi.advanceTimersByTime(250);

    expect(reloadedFeatures).toEqual(["plugins"]);
    disposable.dispose();
  });

  it("coalesces a burst of edits into a single reparse", async () => {
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);

    const w = watcherByGlob("**/SKILL.md");
    const fire = () => {
      for (const h of w.handlers) h({ fsPath: "x" } as vscode.Uri);
    };
    fire();
    await vi.advanceTimersByTimeAsync(100);
    fire(); // resets the debounce
    await vi.advanceTimersByTimeAsync(100);
    fire();
    await vi.advanceTimersByTimeAsync(250);

    expect(reloadedFeatures.filter((f) => f === "skills")).toHaveLength(1);

    disposable.dispose();
  });

  it("does not fire any config reload before files change", async () => {
    const ctx = makeCtx();
    const disposable = createWatchers(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    expect(reloadedFeatures).toEqual([]);
    disposable.dispose();
  });
});

describe("account-focused watcher fleet", () => {
  it("keeps account/quota watching while registering no transcript or PID watchers", () => {
    setAccountFocusedMode(true);
    const disposable = createWatchers(makeCtx());
    try {
      const globs = captured.map(w => w.glob);
      expect(globs).toContain(".claude.json");
      expect(globs.some(glob => glob.includes("statusline.json"))).toBe(true);
      expect(globs).not.toContain("history.jsonl");
      expect(globs).not.toContain("**/*.jsonl");
      expect(globs).not.toContain("*.json");
      expect(globs).not.toContain("**/SKILL.md");
    } finally { disposable.dispose(); setAccountFocusedMode(false); }
  });
});

describe("background login snapshot retries", () => {
  function fire(name: string) {
    const w = captured.find(w => w.glob.includes(".credentials.json"))!;
    w.handlers[0]({ fsPath: path.join(w.base, name) } as vscode.Uri);
  }
  it("does not sync credentials on stats/settings events", async () => {
    const d = createWatchers(makeCtx());
    fire("stats-cache.json"); fire("settings.json");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(__syncCalls).toBe(0);
    d.dispose();
  });
  it("retries a deferred sync and stops once it is synced", async () => {
    __syncOutcomes = [{ kind: "deferred", retryInMs: 1_000 }, { kind: "synced", slug: "account-1" } as never];
    const d = createWatchers(makeCtx()); fire(".credentials.json");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(__syncCalls).toBe(2);
    d.dispose();
  });
  it("calls the sync once when no saved slot matches the login", async () => {
    const d = createWatchers(makeCtx()); fire(".credentials.json");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(__syncCalls).toBe(1);
    d.dispose();
  });
  it("coalesces a burst of login-file events into one sync", async () => {
    const d = createWatchers(makeCtx());
    fire(".credentials.json"); await vi.advanceTimersByTimeAsync(150);
    fire(".credentials.json"); await vi.advanceTimersByTimeAsync(150);
    expect(__syncCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(__syncCalls).toBe(1);
    d.dispose();
  });
  it("still saves when a refresh lock is held longer than a few seconds", async () => {
    // The sync takes none of Claude's locks; while a refresh is in flight it
    // answers "deferred" (for over 3 s here) and the watcher keeps looking
    // until the slot is synced.
    __syncOutcomes = [
      { kind: "deferred", retryInMs: 1_500 },
      { kind: "deferred", retryInMs: 1_500 },
      { kind: "deferred", retryInMs: 1_500 },
      { kind: "synced", slug: "account-1" } as never,
    ];
    const d = createWatchers(makeCtx()); fire(".credentials.json");
    await vi.advanceTimersByTimeAsync(200 + 3 * 1_500 - 1);
    expect(__syncCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(__syncCalls).toBe(4);
    expect(__syncOutcomes).toEqual([]); // the synced answer was consumed
    await vi.advanceTimersByTimeAsync(60_000);
    expect(__syncCalls).toBe(4);
    d.dispose();
  });
  it.each([false, true])("cancels pending retries on disposal (account mode %s)", async mode => {
    setAccountFocusedMode(mode);
    __syncOutcomes = [{ kind: "deferred", retryInMs: 5_000 }];
    const d = createWatchers(makeCtx());
    try {
      fire(".credentials.json"); await vi.advanceTimersByTimeAsync(200);
      expect(__syncCalls).toBe(1);
      d.dispose(); await vi.advanceTimersByTimeAsync(60_000);
      expect(__syncCalls).toBe(1);
    } finally { d.dispose(); setAccountFocusedMode(false); }
  });
});

it("invalidates cached identity on config events before the next account parse", async () => {
  vi.mocked(clearClaudeJsonCache).mockClear();
  const d = createWatchers(makeCtx());
  const w = captured.find(w => w.glob === ".claude.json")!;
  w.handlers[0]({ fsPath: path.join(w.base, ".claude.json") } as vscode.Uri);
  expect(clearClaudeJsonCache).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(__parseAccountCalls).toBeGreaterThan(0);
  d.dispose();
});

describe("createWatchers — account watcher keeps the active profile in sync", () => {
  function claudeJsonWatcher(): Captured {
    const w = captured.find((c) => c.glob === ".claude.json");
    if (!w) throw new Error(".claude.json watcher not registered");
    return w;
  }
  const fire = (w: Captured): void => {
    for (const h of w.handlers) h({ fsPath: path.join(w.base, w.glob) } as vscode.Uri);
  };

  it("looks again after the settle window when a sync is deferred", () => {
    // A plain token refresh fires nothing further, so the watcher itself
    // must come back once the tokens' owner can be trusted.
    __syncOutcomes = [{ kind: "deferred", retryInMs: 5_000 }];
    const disposable = createWatchers(makeCtx());
    fire(claudeJsonWatcher());
    vi.advanceTimersByTime(200);
    expect(__syncCalls).toBe(1);

    vi.advanceTimersByTime(5_000 + 200);
    expect(__syncCalls).toBe(2);
    // The second answer was not deferred: no third look.
    vi.advanceTimersByTime(60_000);
    expect(__syncCalls).toBe(2);
    disposable.dispose();
  });

  it("drops a pending retry on dispose", () => {
    __syncOutcomes = [{ kind: "deferred", retryInMs: 5_000 }];
    const disposable = createWatchers(makeCtx());
    fire(claudeJsonWatcher());
    vi.advanceTimersByTime(200);
    disposable.dispose();
    vi.advanceTimersByTime(60_000);
    expect(__syncCalls).toBe(1);
  });
});

/**
 * The account watchers follow Claude Code's paths rather than ~/.claude:
 * with CLAUDE_CONFIG_DIR set, the main config file is `<dir>/.claude.json`
 * and the credentials live in `<dir>`, so watching ~ would never refresh.
 */
describe("createWatchers — account files follow the config dir", () => {
  const accountGlobs = (list: Captured[]): Array<[string, string]> =>
    list
      .filter((c) =>
        [".claude.json", "{settings.json,stats-cache.json}", ".credentials.json"].includes(c.glob),
      )
      .map((c) => [c.base, c.glob]);

  it("watches ~/.claude.json and ~/.claude by default", async () => {
    const os = await import("os");
    const fs = await import("fs");
    const home = fs.realpathSync(os.homedir());
    const claudeDir = (() => {
      try {
        return fs.realpathSync(path.join(os.homedir(), ".claude"));
      } catch {
        return path.join(os.homedir(), ".claude");
      }
    })();
    createWatchers(makeCtx()).dispose();
    expect(accountGlobs(captured)).toEqual([
      [home, ".claude.json"],
      [claudeDir, "{settings.json,stats-cache.json}"],
      [claudeDir, ".credentials.json"],
    ]);
  });

  it("watches <CLAUDE_CONFIG_DIR>/.claude.json and its settings and credentials", async () => {
    const fs = await import("fs");
    const os = await import("os");
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "csm-watch-")));
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      // Paths are fixed on load: take fresh modules, and spy on the fresh
      // vscode mock they bind to.
      vi.resetModules();
      const freshVscode = await import("vscode");
      const fresh: Captured[] = [];
      vi.spyOn(freshVscode.workspace, "createFileSystemWatcher").mockImplementation(
        (pattern: unknown) => {
          const pat = pattern as { base?: { fsPath?: string }; pattern?: string };
          fresh.push({ base: pat.base?.fsPath ?? "", glob: pat.pattern ?? "", handlers: [] });
          const add = () => ({ dispose: () => {} });
          return {
            onDidChange: add,
            onDidCreate: add,
            onDidDelete: add,
            dispose: () => {},
          } as unknown as vscode.FileSystemWatcher;
        },
      );
      const { createWatchers: freshCreate } = await import("../watchers");
      freshCreate(makeCtx()).dispose();
      expect(accountGlobs(fresh)).toEqual([
        [dir, ".claude.json"],
        [dir, "{settings.json,stats-cache.json}"],
        [dir, ".credentials.json"],
      ]);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
