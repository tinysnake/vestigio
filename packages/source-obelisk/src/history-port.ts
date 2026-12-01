import { statSync } from "node:fs";
import { join } from "node:path";
import type { HistoryHit, HistoryMessage, HistoryPort, HistoryResult } from "@vestigio/core/retrieval";
import { isObeliskError, isUnavailable } from "./errors.js";
import { INDEX_RELATIVE_PATH } from "./pinned.js";
import { ObeliskSource, type ObeliskSourceOptions } from "./source.js";
import type { SearchHit } from "./hit.js";
import type { ReadMessage } from "./read.js";
import { isToolTranscript } from "./noise.js";
import { orQuery, subjectTerm } from "./terms.js";

/**
 * The Obelisk adapter narrowed to the `HistoryPort` that `@vestigio/core`
 * defines, so a host injects the port instead of core importing this package.
 *
 * A port reports environment problems as `{ ok: false }` and never throws
 * (`packages/core/src/retrieval/types.ts`), which is what keeps a missing index
 * a degraded search instead of a failed tool call.
 */

export type ObeliskHistoryOptions = {
  /** Isolated Obelisk data directory. Never guessed. */
  readonly home: string;
  readonly cli_path?: string | undefined;
  readonly source_instance?: string | undefined;
  readonly timeout_ms?: number | undefined;
  /**
   * Wall-clock allowance for one search over the directory set. Each directory
   * is a separate index read, so a repository with many worktrees needs a
   * stopping point that is time, not a count nobody can justify. Default 15 s.
   */
  readonly search_budget_ms?: number | undefined;
};

function failureOf(error: unknown): HistoryResult<never> {
  if (isUnavailable(error)) {
    return {
      ok: false,
      status: "unavailable",
      reason: isObeliskError(error) ? `${error.kind}:${error.message}` : String(error),
    };
  }
  if (isObeliskError(error)) {
    return { ok: false, status: "failed", reason: `${error.kind}:${error.message}` };
  }
  return { ok: false, status: "failed", reason: error instanceof Error ? error.message : String(error) };
}

function toHistoryHit(hit: SearchHit): HistoryHit {
  return {
    source_ref: hit.source_ref,
    text: hit.text,
    timestamp: hit.timestamp,
    role: hit.role,
    evidence_complete: hit.evidence_complete,
    project_resolved: hit.project_resolved,
  };
}

/**
 * Merge per-directory results by rank, not by directory: a directory that
 * matched everything must not push another directory's best hit out of the
 * excerpt budget. Duplicates (same message, same content) collapse to the first.
 */
export function mergeByRank(results: readonly (readonly SearchHit[])[]): SearchHit[] {
  const seen = new Set<string>();
  const merged: SearchHit[] = [];
  const longest = Math.max(0, ...results.map((hits) => hits.length));
  for (let rank = 0; rank < longest; rank += 1) {
    for (const hits of results) {
      const hit = hits[rank];
      if (hit === undefined) continue;
      const key = `${hit.source_ref.message_id}|${hit.source_ref.content_hash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
  }
  return merged;
}

function toHistoryMessage(message: ReadMessage): HistoryMessage {
  return { source_ref: message.source_ref, text: message.text, role: message.role };
}

/**
 * True when a message is only the question coming back: the tool's own record of
 * a search quotes the query, so it matches every word of it and would otherwise
 * rank first for the very search it logged.
 */
function keepable(text: string, query: string): boolean {
  return !echoesQuery(text, query) && !isToolTranscript(text);
}

function echoesQuery(text: string, query: string): boolean {
  const flat = (value: string) => value.replace(/\s+/gu, " ").trim();
  const trimmed = flat(query);
  return trimmed.length > 0 && flat(text).includes(trimmed);
}

/** The most messages one history read may ask the index for. */
const MAX_FETCH_LIMIT = 100;

/**
 * How long one search may spend walking the directory set. Measured on the
 * user's 5.9 GB index: ~1.2 s per directory warm (and ~5 s when the first read
 * pays an index refresh), against ~105 ms per directory on the small eval
 * corpora. Fifteen seconds covers a repository of thirteen worktrees outright
 * (measured 12.5 s) and lets a fifty-worktree one answer from its most active
 * directories, stating the coverage it reached. A count would not: the same
 * count is generous on one machine and unusable on the next.
 */
const DEFAULT_SEARCH_BUDGET_MS = 15_000;

/** When the directory was last written; missing or unreadable sorts last. */
function modifiedAt(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

/**
 * The directory the session runs in first, then the rest by how recently they
 * changed. The caller already ordered the set by priority (checkout, repository
 * root, every worktree Git reports) and that order stays the tie-break, so a
 * set whose directories cannot be inspected is searched in the order given.
 */
export function orderHistoryPaths(paths: readonly string[]): string[] {
  const [first, ...rest] = paths;
  if (first === undefined) return [];
  const ranked = rest
    .map((path, index) => ({ path, index, at: modifiedAt(path) }))
    .sort((left, right) => (left.at === right.at ? left.index - right.index : right.at - left.at));
  return [first, ...ranked.map((entry) => entry.path)];
}

export function createObeliskHistoryPort(options: ObeliskHistoryOptions): HistoryPort {
  const adapterOptions: ObeliskSourceOptions = {
    home: options.home,
    cli_path: options.cli_path,
    source_instance: options.source_instance,
    timeout_ms: options.timeout_ms,
  };
  const source = new ObeliskSource(adapterOptions);

  return {
    async probe() {
      try {
        const probe = await source.probe();
        return { available: probe.available, reason: probe.reason };
      } catch (error) {
        return {
          available: false,
          reason: isObeliskError(error) ? `${error.kind}:${error.message}` : "probe_failed",
        };
      }
    },

    async search(input) {
      const paths = orderHistoryPaths(input.project_paths ?? [input.project_path]);
      const deadline = Date.now() + (options.search_budget_ms ?? DEFAULT_SEARCH_BUDGET_MS);
      const searched = new Set<string>();
      // Over-fetch: a message that only repeats the question is dropped below,
      // and a dropped hit must not leave a shorter answer than the caller asked
      // for. The bound keeps one call from turning into a page of context.
      const fetchLimit = Math.min(Math.max(input.limit * 3, 12), MAX_FETCH_LIMIT);

      // Read the directories in order, never at the same time: Obelisk's index
      // has a single writer, so concurrent searches each attempt the refresh and
      // serialize on its lock. On a large index that means minutes, not
      // milliseconds (measured on a 5.9 GB index: four concurrent searches
      // outlived a 180 s timeout, while a warm sequential read costs ~105 ms).
      // The deadline is what ends the walk when the repository has more
      // directories than one call can afford.
      const readAll = async (text: string) => {
        const answered: (readonly SearchHit[])[] = [];
        const failures: unknown[] = [];
        let every_path_resolved = true;
        let spent_ms = 0;
        for (const project_path of paths) {
          // The first directory is always read: an answer of "no matches" from
          // a deadline that expired before the call started would describe a
          // scope this search never looked at.
          if (searched.size > 0 && Date.now() >= deadline) break;
          searched.add(project_path);
          try {
            const found = await source.search({ text, project_path, limit: fetchLimit });
            answered.push(found.hits);
            if (found.evidence !== "resolved") every_path_resolved = false;
            spent_ms += found.timing.total_ms;
          } catch (error) {
            failures.push(error);
            every_path_resolved = false;
          }
        }
        return { answered, failures, every_path_resolved, spent_ms };
      };

      const subject = orQuery(input.text);
      try {
        // The question as asked first: when the index can already give a full
        // page for it, that page is the most precise answer available and
        // nothing else is asked. Only a short page is widened with the OR of
        // the subject terms, and the exact hits keep the top of that page.
        const exact = await readAll(input.text);
        if (exact.answered.length === 0) {
          return failureOf(exact.failures[0] ?? new Error("no history path answered"));
        }
        let pass = exact;
        let hits = mergeByRank(exact.answered).filter((hit) => keepable(hit.text, input.text));
        if (hits.length < input.limit && subject.text !== null) {
          const widened = await readAll(subject.text);
          pass = {
            answered: [...exact.answered, ...widened.answered],
            failures: [...exact.failures, ...widened.failures],
            every_path_resolved: exact.every_path_resolved && widened.every_path_resolved,
            spent_ms: exact.spent_ms + widened.spent_ms,
          };
          hits = mergeByRank([hits, mergeByRank(widened.answered)]).filter(
            (hit) => keepable(hit.text, input.text),
          );
        }
        if (hits.length === 0 && pass.failures.length === 0) {
          const again = subjectTerm(input.text);
          if (again !== null) {
            const narrowed = await readAll(again);
            pass = {
              answered: [...pass.answered, ...narrowed.answered],
              failures: [...pass.failures, ...narrowed.failures],
              every_path_resolved: pass.every_path_resolved && narrowed.every_path_resolved,
              spent_ms: pass.spent_ms + narrowed.spent_ms,
            };
            hits = mergeByRank([hits, mergeByRank(narrowed.answered)]).filter(
              (hit) => keepable(hit.text, input.text),
            );
          }
        }
        // A search that could not cover every directory must not report "no
        // matches": that is the incomplete-scope answer the callers measure.
        if (hits.length === 0 && pass.failures.length > 0) {
          return failureOf(pass.failures[0]);
        }
        return {
          ok: true,
          value: {
            hits: hits.slice(0, input.limit).map(toHistoryHit),
            evidence: pass.every_path_resolved ? "resolved" : "ids_only",
            elapsed_ms: pass.spent_ms,
            coverage: { searched: searched.size, total: paths.length },
          },
        };
      } catch (error) {
        return failureOf(error);
      }
    },

    /**
     * One bounded window. `parents` walks the causal chain; `timeline` walks the
     * conversation, which is where a reply to the anchor lives.
     */
    async readByAnchor(input) {
      try {
        const page = await source.read({
          anchor: input.anchor,
          relation: input.relation ?? "parents",
          before: input.before,
          after: input.after ?? 0,
          ...(input.timeout_ms === undefined ? {} : { timeout_ms: input.timeout_ms }),
        });
        return {
          ok: true,
          value: {
            anchor: page.anchor,
            messages: page.messages.map(toHistoryMessage),
            has_more: page.has_more,
            elapsed_ms: page.timing.total_ms,
          },
        };
      } catch (error) {
        return failureOf(error);
      }
    },
  };
}

/** The Obelisk index path the adapter will open for `home`. */
export function obeliskIndexPath(home: string): string {
  return join(home, INDEX_RELATIVE_PATH);
}
