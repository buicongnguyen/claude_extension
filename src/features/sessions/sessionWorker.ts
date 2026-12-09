/** Heavy transcript work lives in a separate V8 heap, never the extension host. */
// First: publishes the host's Claude environment before config.ts computes paths.
import "./workerClaudeEnv";
import { parentPort } from "node:worker_threads";
import { parseSessions, reparseSessionsBatch, getLastParseWarning, clearOrphanCache } from "./historyParser";
import { parseSessionDetail } from "./detailParser";
import { clearMetaCaches } from "./metaParser";
import { clearPendingCache } from "./liveSessions";
import { indexSession, pruneIndex, clearIndex, searchContent } from "./searchIndex";
import type { WorkerRequest } from "./sessionWorkerClient";
import { boundSessionsForTransfer } from "./sessionTransferBudget";
parentPort?.on("message", async (request: WorkerRequest & { id: number }) => {
  try {
    let data: unknown;
    if (request.kind === "parse") {
      if (request.clear) { clearOrphanCache(); clearMetaCaches(); clearPendingCache(); clearIndex(); }
      data = parseSessions(request.renames);
    } else if (request.kind === "batch") data = reparseSessionsBatch(request.ids, request.renames);
    else if (request.kind === "detail") data = parseSessionDetail(request.sessionId, request.session, request.mode, request.query);
    else if (request.kind === "index") {
      pruneIndex(new Set(request.files.map(file => file.id)));
      for (const file of request.files) indexSession(file.id, file.path);
      data = null;
    } else data = await searchContent(request.query);
    if (request.kind === "parse" || request.kind === "batch") {
      const sessions: Array<import("./types").Session | null> = data instanceof Map ? [...data.values()] : data as import("./types").Session[];
      boundSessionsForTransfer(sessions);
    }
    parentPort?.postMessage({ id: request.id, ok: true, data, warning: getLastParseWarning() });
  } catch { parentPort?.postMessage({ id: request.id, ok: false }); }
});
