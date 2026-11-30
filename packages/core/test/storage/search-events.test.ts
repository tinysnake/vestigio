/**
 * Search traffic (`search_events`, `search_reads`) and the report that divides
 * it.
 *
 * The point of the table is the denominator: a zero-card call used to leave only
 * a per-session decision line, so no SQL could say "1 of 21 searches paid off".
 * These tests write rows through the store and check that an empty store has no
 * rate (null, not 0%), that a retried tool call cannot inflate the denominator,
 * and that a read is credited only to a recent search that showed that card.
 */

import { describe, expect, it } from "vitest";
import { readSearchStats } from "../../src/observability/search-stats.js";
import type { SearchEvent } from "../../src/storage/index.js";
import { openTempStore } from "./support.js";

const PROJECT = "/Users/snake/workspace/vestigio";
const NOW = "2026-11-30T10:00:00.000Z";

function search(overrides: Partial<SearchEvent> = {}): SearchEvent {
  return {
    event_id: "s-1:tool:call-1",
    project_id: PROJECT,
    session_id: "s-1",
    input_id: "tool:call-1",
    tool: "search",
    query: "PR 合并约定",
    status: "partial",
    cards: 2,
    card_ids: ["mem-a", "mem-b"],
    active_candidates: 2,
    active_emitted: 2,
    archived_candidates: 0,
    archived_emitted: 0,
    history_candidates: 3,
    history_emitted: 0,
    bytes: 900,
    elapsed_ms: 40,
    model_calls: 0,
    origin: "live",
    at: NOW,
    ...overrides,
  };
}

describe("search_events", () => {
  it("applies the 0008 migration once", () => {
    const store = openTempStore();
    expect(store.listMigrations().filter((migration) => migration.version === 8)).toHaveLength(1);
    store.close();
  });

  it("rewrites one event_id in place, so a replayed tool call adds no row", () => {
    const store = openTempStore();
    store.recordSearchEvent(search());
    store.recordSearchEvent(search({ status: "partial", cards: 1, card_ids: ["mem-a"] }));

    const totals = store.searchEventTotals();
    expect(totals.calls).toBe(1);
    expect(totals.cards).toBe(1);
    expect(totals.non_empty).toBe(1);
    store.close();
  });

  it("counts a zero-card call in the denominator", () => {
    const store = openTempStore();
    store.recordSearchEvent(search({ event_id: "s-1:tool:miss", status: "not_found", cards: 0, card_ids: [] }));
    store.recordSearchEvent(search({ event_id: "s-1:tool:hit", input_id: "tool:hit" }));

    const totals = store.searchEventTotals();
    expect(totals.calls).toBe(2);
    expect(totals.non_empty).toBe(1);
    expect(totals.cards).toBe(2);
    store.close();
  });

  it("credits a read only to a recent search that showed that card", () => {
    const store = openTempStore();
    store.recordSearchEvent(search({ at: "2026-11-30T10:00:00.000Z" }));

    expect(store.recordSearchRead({ session_id: "s-1", memory_id: "mem-a", at: "2026-11-30T10:05:00.000Z" })).toBe(1);
    // Another session, and a card that search never showed, are not credited.
    expect(store.recordSearchRead({ session_id: "s-2", memory_id: "mem-a", at: "2026-11-30T10:05:00.000Z" })).toBe(0);
    expect(store.recordSearchRead({ session_id: "s-1", memory_id: "mem-z", at: "2026-11-30T10:05:00.000Z" })).toBe(0);
    // A read 20 minutes after the search is outside the 15-minute window.
    expect(store.recordSearchRead({ session_id: "s-1", memory_id: "mem-b", at: "2026-11-30T10:20:00.000Z" })).toBe(0);
    // The same read twice is still one credited card.
    store.recordSearchRead({ session_id: "s-1", memory_id: "mem-a", at: "2026-11-30T10:06:00.000Z" });

    expect(store.searchEventTotals().read_cards).toBe(1);
    store.close();
  });

  it("filters by project, time and tool", () => {
    const store = openTempStore();
    store.recordSearchEvent(search({ event_id: "a", project_id: "p-a", at: "2026-11-20T00:00:00.000Z" }));
    store.recordSearchEvent(search({ event_id: "b", project_id: "p-b", at: "2026-11-29T00:00:00.000Z" }));
    store.recordSearchEvent(
      search({ event_id: "c", project_id: "p-b", at: "2026-11-29T00:00:00.000Z", tool: "resolve", model_calls: 2 }),
    );

    expect(store.searchEventTotals({ project_id: "p-a" }).calls).toBe(1);
    expect(store.searchEventTotals({ since: "2026-11-28T00:00:00.000Z" }).calls).toBe(2);
    expect(store.searchEventTotals({ tool: "resolve" }).model_calls).toBe(2);
    const byTool = store.searchEventTotals({ project_id: "p-b" }).by_tool;
    expect(byTool.map((entry) => [entry.tool, entry.calls, entry.non_empty])).toEqual([
      ["resolve", 1, 1],
      ["search", 1, 1],
    ]);
    store.close();
  });
});

describe("readSearchStats", () => {
  it("reports no rate at all when nothing ran", () => {
    const store = openTempStore();
    const stats = readSearchStats(store);
    expect(stats).toMatchObject({
      calls: 0,
      non_empty: 0,
      non_empty_rate: null,
      cards: 0,
      read_cards: 0,
      read_rate: null,
      model_calls_per_call: null,
      bytes_per_call: null,
      elapsed_ms_per_call: null,
    });
    store.close();
  });

  it("divides on hand-checked numbers and keeps read_rate on cards", () => {
    const store = openTempStore();
    // Three calls: one miss, two with cards (2 + 1 = 3 cards), one card read.
    store.recordSearchEvent(search({ event_id: "1", status: "not_found", cards: 0, card_ids: [], bytes: 100, elapsed_ms: 10 }));
    store.recordSearchEvent(search({ event_id: "2", bytes: 200, elapsed_ms: 20 }));
    store.recordSearchEvent(search({ event_id: "3", input_id: "tool:3", cards: 1, card_ids: ["mem-c"], bytes: 300, elapsed_ms: 30 }));
    store.recordSearchRead({ session_id: "s-1", memory_id: "mem-c", at: "2026-11-30T10:01:00.000Z" });

    const stats = readSearchStats(store);
    expect(stats.calls).toBe(3);
    expect(stats.non_empty).toBe(2);
    expect(stats.non_empty_rate).toBeCloseTo(2 / 3);
    expect(stats.cards).toBe(3);
    expect(stats.read_cards).toBe(1);
    expect(stats.read_rate).toBeCloseTo(1 / 3);
    expect(stats.bytes_per_call).toBeCloseTo(200);
    expect(stats.elapsed_ms_per_call).toBeCloseTo(20);
    expect(stats.model_calls_per_call).toBe(0);
    store.close();
  });
});
