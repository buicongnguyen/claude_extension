/**
 * Bound the text a parse sends from the session worker to the extension
 * host, without making any session unsearchable.
 *
 * The cap used to be one 4 MB budget spent in list order: once the first
 * sessions had used it up, every later (older) session got an empty
 * `searchHaystack` and no prompts, so it no longer matched even its own
 * name in search (S1). Each session now keeps a floor first (haystack head
 * and first prompt), sized so the floors together use at most half the
 * budget; only what is left is spent in order on fuller text. The budget is
 * a hard cap on haystacks and prompts: with very many sessions the floor
 * shrinks (below 128 characters only past ~8,000 sessions) instead of
 * overrunning it.
 */
import type { Session } from "./types";

export const TRANSFER_BUDGET = 4 * 1024 * 1024;
const MAX_HAYSTACK = 16 * 1024;
const MAX_PROMPT = 1024;
const MAX_PROMPTS = 1000;
/** The haystack starts with name, project, branch and summary. */
const FLOOR_MAX = 1024;

export function boundSessionsForTransfer(
  sessions: ReadonlyArray<Session | null>,
  budget: number = TRANSFER_BUDGET,
): void {
  const live = sessions.filter((s): s is Session => s !== null);
  if (live.length === 0) return;
  // Two floored fields per session, together at most half the budget.
  const floor = Math.min(FLOOR_MAX, Math.floor(budget / 4 / live.length));

  // Pass 1: every session keeps the head of its haystack and first prompt.
  let remaining = budget;
  for (const session of live) {
    session.name = session.name.slice(0, 512);
    const head = session.searchHaystack.slice(0, floor);
    const firstPrompt = session.prompts.length > 0 ? session.prompts[0].slice(0, floor) : "";
    remaining -= head.length + firstPrompt.length;
  }
  remaining = Math.max(0, remaining);

  // Pass 2: share what is left in list order (newest first).
  for (const session of live) {
    const hayExtra = Math.min(MAX_HAYSTACK - floor, Math.max(0, session.searchHaystack.length - floor), remaining);
    session.searchHaystack = session.searchHaystack.slice(0, floor + Math.max(0, hayExtra));
    remaining -= Math.max(0, hayExtra);

    session.prompts = session.prompts.slice(0, MAX_PROMPTS).flatMap((prompt, i) => {
      const keep = i === 0 ? Math.min(prompt.length, floor) : 0;
      const extra = Math.min(MAX_PROMPT - keep, Math.max(0, prompt.length - keep), remaining);
      remaining -= Math.max(0, extra);
      const text = prompt.slice(0, keep + Math.max(0, extra));
      return text ? [text] : [];
    });
  }
}
