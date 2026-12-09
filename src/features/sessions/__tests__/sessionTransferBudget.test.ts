import { describe, expect, it } from "vitest";
import { boundSessionsForTransfer } from "../sessionTransferBudget";
import type { Session } from "../types";

const session = (id: string, haystack: string, prompts: string[] = []): Session =>
  ({ id, name: id, searchHaystack: haystack, prompts }) as unknown as Session;

describe("boundSessionsForTransfer", () => {
  it("keeps older sessions searchable after newer ones use the budget (S1)", () => {
    const budget = 64 * 1024;
    // 20 newest sessions with long transcripts, then 200 older ones.
    const newest = Array.from({ length: 20 }, (_, i) =>
      session(`new-${i}`, `new-${i}\n${"x".repeat(20_000)}`, ["y".repeat(5_000)]),
    );
    const older = Array.from({ length: 200 }, (_, i) =>
      session(`old-${i}`, `old-${i}\nproj\nmain\nfix the parser`, ["fix the parser"]),
    );
    const all = [...newest, ...older];
    boundSessionsForTransfer(all, budget);

    for (const s of older) {
      expect(s.searchHaystack).toContain(s.id);
      expect(s.searchHaystack).toContain("fix the parser");
      expect(s.prompts).toEqual(["fix the parser"]);
    }
  });

  it.each([300, 5_000])("never exceeds the budget, even with %i sessions", (count) => {
    const budget = 64 * 1024;
    const all = Array.from({ length: count }, (_, i) =>
      session(`s-${i}`, `s-${i}\n${"h".repeat(30_000)}`, ["p".repeat(3_000), "q".repeat(3_000)]),
    );
    boundSessionsForTransfer(all, budget);
    const total = all.reduce(
      (n, s) => n + s.searchHaystack.length + s.prompts.reduce((m, p) => m + p.length, 0),
      0,
    );
    expect(total).toBeLessThanOrEqual(budget);
    // Every session still keeps the start of its haystack.
    expect(all.every((s) => s.searchHaystack.length > 0)).toBe(true);
  });

  it("leaves small sessions untouched and caps each field", () => {
    const small = session("a", "short", ["hi"]);
    const big = session("b", "z".repeat(40_000), Array.from({ length: 1200 }, () => "w".repeat(2_000)));
    boundSessionsForTransfer([small, null, big]);
    expect(small.searchHaystack).toBe("short");
    expect(small.prompts).toEqual(["hi"]);
    expect(big.searchHaystack.length).toBe(16 * 1024);
    expect(big.prompts).toHaveLength(1000);
    expect(Math.max(...big.prompts.map((p) => p.length))).toBe(1024);
  });
});
