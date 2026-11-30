/**
 * The search report: call volume, the zero-cost hit rate, and the read-through.
 *
 * The rates exist because `MemoryStore.searchEventTotals` returns sums only.
 * A store with no rows has no hit rate; that is `null`, not 0. Every rate here
 * carries its denominator so a caller can tell "nothing was called" from
 * "everything was called and nothing came back".
 */

import type { MemoryStore, SearchEventFilter } from "../storage/store.js";

/** One tool's call count and how many of those calls produced a card. */
export type SearchToolShare = {
  tool: string;
  calls: number;
  non_empty: number;
};

/** Search traffic over the rows a filter selects. */
export type SearchStats = {
  calls: number;
  /** Calls whose status was anything but `not_found`. */
  non_empty: number;
  /** `non_empty / calls`, or `null` when no call ran. */
  non_empty_rate: number | null;
  /** Cards the calls put in front of the agent. */
  cards: number;
  /** Cards the agent then opened with `memory_read` (matched within 15 minutes). */
  read_cards: number;
  /** `read_cards / cards`, or `null` when no card was returned. */
  read_rate: number | null;
  model_calls: number;
  /** `model_calls / calls`, or `null` when no call ran. */
  model_calls_per_call: number | null;
  bytes: number;
  /** `bytes / calls`, or `null`. */
  bytes_per_call: number | null;
  elapsed_ms: number;
  /** `elapsed_ms / calls`, or `null`. */
  elapsed_ms_per_call: number | null;
  by_tool: SearchToolShare[];
};

function divide(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

/** Read the search report for one project or the whole store. */
export function readSearchStats(store: MemoryStore, filter: SearchEventFilter = {}): SearchStats {
  const totals = store.searchEventTotals(filter);
  return {
    calls: totals.calls,
    non_empty: totals.non_empty,
    non_empty_rate: divide(totals.non_empty, totals.calls),
    cards: totals.cards,
    read_cards: totals.read_cards,
    read_rate: divide(totals.read_cards, totals.cards),
    model_calls: totals.model_calls,
    model_calls_per_call: divide(totals.model_calls, totals.calls),
    bytes: totals.bytes,
    bytes_per_call: divide(totals.bytes, totals.calls),
    elapsed_ms: totals.elapsed_ms,
    elapsed_ms_per_call: divide(totals.elapsed_ms, totals.calls),
    by_tool: totals.by_tool,
  };
}
