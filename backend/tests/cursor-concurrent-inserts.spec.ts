import { describe, it, expect } from "vitest";
import {
  deterministicSortService,
  type MixedRecordOrEvent,
} from "../src/services/deterministicSortService.js";

/**
 * Cursor pagination under concurrent inserts (#1270).
 *
 * The #997 suite proves keyset pagination over a *static* dataset. This suite
 * proves the stability property that keyset (not offset) pagination exists to
 * give: when rows are inserted between page fetches, an already-returned item is
 * never shown twice, an item that still sorts at/after the cursor is never
 * skipped, and newly-inserted rows that sort after the cursor appear on later
 * pages. A row inserted into the already-passed region (ahead of the cursor) is
 * correctly not resurfaced — the trade-off that makes keyset pagination stable.
 */

function rec(id: string, iso: string): MixedRecordOrEvent {
  return { id, status: "confirmed", createdAt: iso };
}

// Initial dataset, newest-first in the default descending order: r1 .. r6.
const r1 = rec("r1", "2026-01-06T00:00:00.000Z");
const r2 = rec("r2", "2026-01-05T00:00:00.000Z");
const r3 = rec("r3", "2026-01-04T00:00:00.000Z");
const r4 = rec("r4", "2026-01-03T00:00:00.000Z");
const r5 = rec("r5", "2026-01-02T00:00:00.000Z");
const r6 = rec("r6", "2026-01-01T00:00:00.000Z");
const D0 = [r1, r2, r3, r4, r5, r6];

// Concurrent inserts arriving after page 1 is served.
const top = rec("top", "2026-01-07T00:00:00.000Z"); // ahead of the cursor (already-passed region)
const mid = rec("mid", "2026-01-03T12:00:00.000Z"); // between r3 and r4 -> after the cursor
const bottom = rec("bottom", "2025-12-31T00:00:00.000Z"); // oldest -> after the cursor, last
const D1 = [top, ...D0, mid, bottom];

function drainFrom(records: MixedRecordOrEvent[], limit: number, startCursor: string | null = null): string[] {
  const seen: string[] = [];
  let cursor = startCursor;
  for (let guard = 0; guard < 100; guard++) {
    const p = deterministicSortService.paginate(records, { limit, cursor, direction: "desc" });
    seen.push(...p.items.map((i) => i.id));
    if (!p.hasMore || !p.nextCursor) break;
    cursor = p.nextCursor;
  }
  return seen;
}

describe("Cursor pagination under concurrent inserts (#1270)", () => {
  it("does not re-show page-1 items or skip items that remain at/after the cursor", () => {
    const page1 = deterministicSortService.paginate(D0, { limit: 3, direction: "desc" });
    expect(page1.items.map((i) => i.id)).toEqual(["r1", "r2", "r3"]);
    expect(typeof page1.nextCursor).toBe("string");

    // Inserts land, then page 2 is fetched with the same cursor over the new dataset.
    const page2 = deterministicSortService.paginate(D1, {
      limit: 3,
      cursor: page1.nextCursor,
      direction: "desc",
    });
    const ids = page2.items.map((i) => i.id);

    for (const id of ["r1", "r2", "r3"]) expect(ids).not.toContain(id); // no duplicates
    expect(ids).not.toContain("top"); // ahead-of-cursor insert not resurfaced
    expect(ids).toEqual(["mid", "r4", "r5"]); // after-cursor insert appears, in order
  });

  it("drains every remaining item exactly once across pages with inserts applied", () => {
    const page1 = deterministicSortService.paginate(D0, { limit: 3, direction: "desc" });
    const seenIds = [...page1.items.map((i) => i.id), ...drainFrom(D1, 3, page1.nextCursor)];

    expect(new Set(seenIds).size).toBe(seenIds.length); // no duplicates across the whole run
    for (const id of ["r1", "r2", "r3", "r4", "r5", "r6", "mid", "bottom"]) {
      expect(seenIds).toContain(id); // every original item + every after-cursor insert returned
    }
    expect(seenIds).not.toContain("top"); // the ahead-of-cursor insert is intentionally not shown
  });

  it("a fresh full pagination over the post-insert dataset matches the total order with no gaps", () => {
    const sorted = deterministicSortService.sort(D1, "desc").map((i) => i.id);
    const drained = drainFrom(D1, 4);
    expect(drained).toEqual(sorted); // same order, every item once, no skip/dup
    expect(new Set(drained).size).toBe(D1.length);
  });
});
