/**
 * Runs first in the session worker: publishes the Claude environment the
 * extension host resolved (including `claudeCode.environmentVariables`),
 * before ../../core/config turns it into paths at module load.
 *
 * The worker is its own thread with its own `globalThis`, so the host's
 * hand-off (see publishClaudeEnv) does not reach it. Without this the
 * worker read ~/.claude while the host used the configured folder: the
 * session list, detail and search showed a different set of files from
 * the one rename, delete and the watchers acted on.
 *
 * Must stay the FIRST import of sessionWorker.ts.
 */
import { workerData } from "node:worker_threads";
import { publishClaudeEnv, type ClaudeEnv } from "../../core/claudeHome";

const env = (workerData as { claudeEnv?: ClaudeEnv } | null)?.claudeEnv;
if (env && typeof env === "object") publishClaudeEnv(env);
