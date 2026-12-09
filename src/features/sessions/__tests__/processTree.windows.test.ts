import { describe, expect, it } from "vitest";
import { getProcessAncestors } from "../processTree";

// The real PowerShell walk, run on this machine: a script error makes the
// hook fail closed (empty chain), which unit tests with a mocked
// execFile cannot see. Windows-only; read-only process query.
describe.runIf(process.platform === "win32")("Windows ancestry lookup (real)", () => {
  it("walks from this process to its parent in one bounded query", async () => {
    const started = Date.now();
    const chain = await getProcessAncestors(process.pid);
    const elapsed = Date.now() - started;
    expect(chain[0]).toMatchObject({ pid: process.pid, ppid: process.ppid });
    expect(chain[0].name).toMatch(/node/i);
    expect(chain[1]?.pid).toBe(process.ppid);
    // Claude waits for the hook before every start (L4). Generous bound for
    // a loaded machine; the per-ancestor version took ~1.8 s here.
    expect(elapsed).toBeLessThan(5_000);
  }, 15_000);
});
