import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import {
  deserializeSourceRef,
  fail,
  parseHotspotMembership,
  parseInjectionReceipt,
  parseMemory,
  parseMemoryId,
  parseMemoryState,
  parseMemoryUri,
  parseNavSummary,
  parseProjectActivity,
  parseRevision,
  parseScope,
  parseSourceRef,
  parseStaleProducer,
  parseStoreId,
  parseTimestamp,
  parseUsageChannel,
  parseUsageEvent,
  serializeSourceRef,
  splitMemoryUri,
  staleEventIdentity,
  type Freshness,
  type HotspotMembership,
  type InjectionReceipt,
  type Memory,
  type MemoryId,
  type MemoryState,
  type MemoryUri,
  type NavigationStatus,
  type NavSummary,
  type ProjectActivity,
  type Revision,
  type Scope,
  type SourceRef,
  type StaleEventSummary,
  type StaleProducer,
  type UsageChannel,
  type UsageEvent,
  type UsageEventKind,
} from "../contracts/index.js";
import { scopeProjectIds } from "../project/identity.js";
import { enqueueSummaryJob, type SummaryJob } from "../jobs/queue.js";
import {
  attachMemoryRequestTarget,
  claimDueMemoryRequest,
  completeMemoryRequest,
  countMemoryRequests,
  failMemoryRequest,
  insertMemoryRequest,
  listMemoryRequests,
  readMemoryRequest,
  setMemoryRequestNavigation,
  type CompleteMemoryRequestInput,
  type EnqueueMemoryRequestInput,
  type EnqueueMemoryRequestResult,
  type MemoryRequest,
  type MemoryRequestStatus,
} from "../requests/queue.js";
import {
  retractMemoryRequest,
  type RetractMemoryRequestInput,
  type RetractMemoryRequestResult,
} from "../requests/retract.js";
import { StorageError, isUniqueViolation } from "./errors.js";
import { applyMigrations, listAppliedMigrations, type AppliedMigration } from "./migrations.js";
import {
  memoryContentHash,
  memoryFromRow,
  num,
  real,
  sha256,
  str,
  strOrNull,
  type Row,
} from "./rows.js";
import { buildMatchQuery, normalizeForIndex, type MatchMode } from "./tokenize.js";

export const DEFAULT_STORE_ID = "vestigio";
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

type IndexName = "active" | "archived";

const FTS_TABLE: Record<IndexName, string> = {
  active: "memory_fts_active",
  archived: "memory_fts_archived",
};

export type OpenStoreOptions = {
  /** SQLite file path. Use a real file; `:memory:` cannot show restart behaviour. */
  path: string;
  /** Store identity. Must match a store that already owns the file. */
  storeId?: string;
  /** How long a failed write lock waits before giving up. Default 5000 ms. */
  busyTimeoutMs?: number;
};

export type SaveMemoryOptions = {
  /**
   * Fault-injection hook: runs inside the write transaction, after every row is
   * written and just before COMMIT. A live crash test kills the process here to
   * prove an interrupted write leaves the previous revision intact.
   */
  beforeCommit?: () => void;
};

export type SaveMemoryResult = {
  memory_id: MemoryId;
  revision: Revision;
  /** False when the exact same revision and content were already stored. */
  inserted: boolean;
};

export type SearchOptions = {
  scope?: Scope;
  limit?: number;
  offset?: number;
  mode?: MatchMode;
};

export type SearchHit = {
  memory_id: MemoryId;
  uri: MemoryUri;
  state: MemoryState;
  /** FTS5 bm25: lower is better, only comparable within one index. */
  score: number;
};

export type IntegrityReport = {
  ok: boolean;
  problems: string[];
  headCount: number;
  activeIndexCount: number;
  archivedIndexCount: number;
};

export const MAX_FRESHNESS_PENDING = 8;
export const MAX_FRESHNESS_SOURCES = 4;

export type MarkStaleInput = {
  memory_id: MemoryId;
  observed_revision: Revision;
  reason: string;
  excerpt: string;
  sources: readonly SourceRef[];
  producer: StaleProducer;
  at?: string;
  branch_ref?: string | null;
};

export type MarkStaleResult = {
  event: StaleEventSummary;
  /** False when the identical logical event was already stored. */
  inserted: boolean;
};

export type RecordInjectionReceiptOptions = {
  /** Freshness fingerprint at delivery time; empty when there was no pending event. */
  freshness_sig?: string;
};

export type UpdateSummaryInput = {
  /** The new summary revision. Must be exactly `expected_revision + 1`. */
  memory: Memory;
  expected_revision: Revision;
  acknowledge_event_ids: readonly string[];
  at?: string;
  /** Set false only for maintenance paths that own their navigation job. */
  enqueue_navigation?: boolean;
};

/**
 * The result of one summary-update transaction. `saved` is false only when the
 * exact revision already existed with the same content (an idempotent no-op).
 */
export type SummaryUpdateOutcome = {
  saved: boolean;
  memory?: Memory;
  job?: SummaryJob;
  acknowledged_event_ids?: string[];
};

function ftsValues(memory: Memory): { title: string; keywords: string; nav: string; body: string } {
  return {
    title: normalizeForIndex(memory.title).join(" "),
    keywords: normalizeForIndex(memory.keywords.join(" ")).join(" "),
    nav: memory.nav === null ? "" : normalizeForIndex(memory.nav.text).join(" "),
    body: normalizeForIndex(memory.medium.body).join(" "),
  };
}

/** Validate an API project id through the frozen scope boundary parser. */
function projectIdArgument(value: string, path: string): string {
  const scope = parseScope({ kind: "project", project_id: value }, path);
  if (scope.kind !== "project") {
    throw new StorageError("invariant_violation", `${path} is not a project scope`);
  }
  return scope.project_id;
}

/** The `WHERE` clause and parameters for a turn_events read, one AND per field. */
function turnEventWhere(filter: TurnEventFilter): { sql: string; parameters: SQLOutputValue[] } {
  const clauses: string[] = [];
  const parameters: SQLOutputValue[] = [];
  if (filter.project_id !== undefined) {
    clauses.push("project_id = ?");
    parameters.push(filter.project_id);
  }
  if (filter.session_id !== undefined) {
    clauses.push("session_id = ?");
    parameters.push(filter.session_id);
  }
  if (filter.outcome !== undefined) {
    clauses.push("outcome = ?");
    parameters.push(filter.outcome);
  }
  return { sql: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, parameters };
}

/** A `COUNT(*) AS n` row, or zero when the projection returned nothing. */
function countOf(row: Row | undefined): number {
  return row === undefined ? 0 : num(row, "n");
}

/** The filter a search read applies to `search_events`, optionally under a join alias. */
function searchEventWhere(
  filter: SearchEventFilter,
  alias = "",
): { sql: string; parameters: SQLOutputValue[] } {
  const prefix = alias === "" ? "" : `${alias}.`;
  const clauses: string[] = [];
  const parameters: SQLOutputValue[] = [];
  if (filter.project_id !== undefined) {
    clauses.push(`${prefix}project_id = ?`);
    parameters.push(filter.project_id);
  }
  if (filter.since !== undefined) {
    clauses.push(`${prefix}at >= ?`);
    parameters.push(filter.since);
  }
  if (filter.tool !== undefined) {
    clauses.push(`${prefix}tool = ?`);
    parameters.push(filter.tool);
  }
  return { sql: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, parameters };
}

/**
 * The card ids a row carries. A malformed array is read as empty: a search row
 * is telemetry, and one unreadable row must not fail the read matcher.
 */
function readCardIds(row: Row): string[] {
  const raw = row["card_ids"];
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * What a project-scope move changed. Returned instead of a boolean so a caller
 * can report the move and tell "nothing matched" from "already done".
 */
export type ProjectReassignment = {
  from: string;
  to: string;
  memory_ids: MemoryId[];
  revisions: number;
  sources: number;
  memberships: number;
  activity: boolean;
};

/** One stored project id and how many memories its head revisions own. */
export type ProjectMemoryCount = {
  project_id: string;
  memories: number;
};

/**
 * The coarse bucket a turn row records. `reason` keeps the fine-grained
 * injection reason when it differs, so this stays the set the audit counts.
 */
export type TurnOutcome =
  | "delivered"
  | "no_match"
  | "all_deduped"
  | "over_budget"
  | "timeout"
  | "host_command"
  | "disabled"
  | "store_unavailable"
  | "store_error";

/** One durable per-turn row, keyed by `turn_key` so a rewrite is idempotent. */
export type TurnEvent = {
  turn_key: string;
  project_id: string;
  session_id: string;
  branch_ref: string;
  input_id: string;
  at: string;
  outcome: TurnOutcome;
  reason: string | null;
  matched: number;
  delivered: number;
  estimated_tokens: number | null;
  block_bytes: number | null;
  handler_ms: number | null;
  elapsed_ms: number | null;
};

/** Which rows a turn_events read counts; every set field is an AND. */
export type TurnEventFilter = {
  project_id?: string;
  session_id?: string;
  outcome?: TurnOutcome;
};

/** One outcome bucket and how many turn rows landed in it. */
export type TurnOutcomeCount = {
  outcome: TurnOutcome;
  count: number;
};

/** Which tool produced one search row. */
export type SearchTool = "search" | "resolve";

/**
 * One `memory_search` or `memory_resolve` call, including the calls that found
 * nothing. `event_id` is the session id plus the tool-call id, so replaying one
 * call rewrites its row instead of appending a second one.
 *
 * `card_ids` is the JSON array of memory ids the call put in front of the
 * agent; a later `memory_read` of one of them lands in `search_reads`, which is
 * how the read-through rate is computed. `origin` marks the rows rebuilt from
 * transcript history, whose layer and byte fields are unknown.
 */
export type SearchEvent = {
  event_id: string;
  project_id: string;
  session_id: string;
  input_id: string;
  tool: SearchTool;
  query: string;
  status: string;
  cards: number;
  card_ids: readonly string[];
  active_candidates: number;
  active_emitted: number;
  archived_candidates: number;
  archived_emitted: number;
  history_candidates: number;
  history_emitted: number;
  bytes: number | null;
  elapsed_ms: number | null;
  model_calls: number;
  origin: "live" | "backfill";
  at: string;
};

/** Which rows a `search_events` read counts; every set field is an AND. */
export type SearchEventFilter = {
  project_id?: string;
  since?: string;
  tool?: SearchTool;
};

/** One tool's share of the counts, so the rates can be read apart from the total. */
export type SearchToolTotals = {
  tool: SearchTool;
  calls: number;
  non_empty: number;
};

/** The counts the search report divides; rates live in the observability reader. */
export type SearchEventTotals = {
  calls: number;
  non_empty: number;
  cards: number;
  read_cards: number;
  model_calls: number;
  bytes: number;
  elapsed_ms: number;
  by_tool: SearchToolTotals[];
};

/**
 * One SQLite file, its migrations, and every read/write path over them. No
 * caller writes SQL: all access goes through these methods, which keep the row
 * state and the disjoint Active/Archived FTS indexes in one transaction.
 */
/**
 * The turn-row upsert, as one statement. It sits at module scope so the write
 * on the turn hot path does not rebuild this SQL text on every turn.
 */
const TURN_EVENT_UPSERT_SQL = `INSERT INTO turn_events
  (turn_key, project_id, session_id, branch_ref, input_id, at, outcome, reason,
   matched, delivered, estimated_tokens, block_bytes, handler_ms, elapsed_ms)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(turn_key) DO UPDATE SET
  project_id = excluded.project_id,
  session_id = excluded.session_id,
  branch_ref = excluded.branch_ref,
  input_id = excluded.input_id,
  at = excluded.at,
  outcome = excluded.outcome,
  reason = excluded.reason,
  matched = excluded.matched,
  delivered = excluded.delivered,
  estimated_tokens = excluded.estimated_tokens,
  block_bytes = excluded.block_bytes,
  handler_ms = excluded.handler_ms,
  elapsed_ms = excluded.elapsed_ms`;

const SEARCH_EVENT_UPSERT_SQL = `INSERT INTO search_events
  (event_id, project_id, session_id, input_id, tool, query, status, cards, card_ids,
   active_candidates, active_emitted, archived_candidates, archived_emitted,
   history_candidates, history_emitted, bytes, elapsed_ms, model_calls, origin, at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(event_id) DO UPDATE SET
  project_id = excluded.project_id,
  session_id = excluded.session_id,
  input_id = excluded.input_id,
  tool = excluded.tool,
  query = excluded.query,
  status = excluded.status,
  cards = excluded.cards,
  card_ids = excluded.card_ids,
  active_candidates = excluded.active_candidates,
  active_emitted = excluded.active_emitted,
  archived_candidates = excluded.archived_candidates,
  archived_emitted = excluded.archived_emitted,
  history_candidates = excluded.history_candidates,
  history_emitted = excluded.history_emitted,
  bytes = excluded.bytes,
  elapsed_ms = excluded.elapsed_ms,
  model_calls = excluded.model_calls,
  origin = excluded.origin,
  at = excluded.at`;

/**
 * How far back a `memory_read` looks for the searches that carried the id. A
 * read lands seconds after the search that prompted it; a wide window would let
 * an unrelated re-read claim credit from an old call.
 */
const SEARCH_READ_WINDOW_MS = 15 * 60 * 1000;

/** Newest searches the read matcher scans in one session; older ones are never the source. */
const SEARCH_READ_MATCH_LIMIT = 200;

export class MemoryStore {
  readonly storeId: string;
  readonly path: string;
  private readonly db: DatabaseSync;
  private closed = false;
  /**
   * The turn upsert is the one write on the per-turn hot path, so it is compiled
   * once per store instead of on every turn. Nothing else is cached: the other
   * writes run far less often than the input path they sit behind.
   */
  private turnEventUpsert: StatementSync | null = null;
  private searchEventUpsert: StatementSync | null = null;
  private searchReadInsert: StatementSync | null = null;

  constructor(db: DatabaseSync, storeId: string, path: string) {
    this.db = db;
    this.storeId = storeId;
    this.path = path;
  }

  /** Recorded migrations, oldest first. */
  listMigrations(): AppliedMigration[] {
    this.assertOpen();
    return listAppliedMigrations(this.db);
  }

  saveMemory(memory: Memory, options: SaveMemoryOptions = {}): SaveMemoryResult {
    const parsed = parseMemory(memory);
    const { storeId } = splitMemoryUri(parsed.uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot write ${parsed.uri}`);
    }
    const hash = memoryContentHash(parsed);

    return this.write(() => {
      const result = this.insertRevisionInTransaction(parsed, hash);
      options.beforeCommit?.();
      return result;
    });
  }

  private insertRevisionInTransaction(parsed: Memory, hash: string): SaveMemoryResult {
    const { memoryId } = splitMemoryUri(parsed.uri);
    const existing = this.selectRevision(memoryId, parsed.revision);
      if (existing !== undefined) {
        if (str(existing, "content_hash") !== hash) {
          throw new StorageError(
            "uri_content_changed",
            `${parsed.uri} revision ${parsed.revision} already exists with different content`,
          );
        }
        return { memory_id: memoryId, revision: parsed.revision, inserted: false };
      }

      const head = this.selectHead(memoryId);
      if (head === undefined) {
        if (parsed.revision !== 1) {
          throw new StorageError(
            "first_revision_not_one",
            `${parsed.uri} has no revision yet; the first must be 1, got ${parsed.revision}`,
          );
        }
      } else {
        const headRevision = num(head, "revision");
        if (parsed.revision <= headRevision) {
          throw new StorageError(
            "stale_revision",
            `${parsed.uri} revision ${parsed.revision} is not newer than head ${headRevision}`,
          );
        }
        const headRow = this.selectRevision(memoryId, headRevision);
        if (headRow === undefined) {
          throw new StorageError("row_corrupt", `${parsed.uri} head ${headRevision} has no row`);
        }
        if (str(headRow, "created_at") !== parsed.created_at) {
          throw new StorageError(
            "created_at_mismatch",
            `${parsed.uri} revision ${parsed.revision} changed created_at (${parsed.created_at})`,
          );
        }
      }

      this.insertMemoryRow(parsed, hash);
      this.insertSources(parsed);
      this.upsertHead(parsed);
      this.rewriteFts(memoryId, parsed);
      return { memory_id: memoryId, revision: parsed.revision, inserted: true };
  }

  /**
   * Fill in the navigation summary for an already-saved revision
   * (medium_ready -> published) without touching the medium body or its
   * sources. The nav's source_revision must equal the revision it completes.
   */
  setNavigation(uri: MemoryUri, revision: Revision, nav: NavSummary): Memory {
    const { storeId, memoryId } = splitMemoryUri(uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot read ${uri}`);
    }
    const targetRevision = parseRevision(revision);
    const parsedNav = parseNavSummary(nav);
    if (parsedNav.source_revision !== targetRevision) {
      throw new StorageError(
        "nav_revision_mismatch",
        `nav.source_revision ${parsedNav.source_revision} must equal memory revision ${targetRevision}`,
      );
    }

    return this.write(() => {
      const head = this.selectHead(memoryId);
      if (head === undefined) {
        throw new StorageError("not_found", `${uri} is not stored`);
      }
      if (num(head, "revision") !== targetRevision) {
        throw new StorageError(
          "stale_revision",
          `nav can only complete the head revision ${num(head, "revision")}, got ${targetRevision}`,
        );
      }
      const row = this.selectRevision(memoryId, targetRevision);
      if (row === undefined) {
        throw new StorageError("not_found", `${uri} revision ${targetRevision} is not stored`);
      }
      if (strOrNull(row, "nav_text") !== null) {
        throw new StorageError("uri_content_changed", `${uri} revision ${targetRevision} already has nav`);
      }
      const state = str(row, "state") === "medium_ready" ? "published" : str(row, "state");
      const updatedAt = this.nowAfter(str(row, "created_at"));

      this.db
        .prepare(
          `UPDATE memories
             SET nav_text = ?, nav_char_count = ?, nav_source_revision = ?,
                 state = ?, updated_at = ?, content_hash = ?
           WHERE memory_id = ? AND revision = ?`,
        )
        .run(
          parsedNav.text,
          parsedNav.char_count,
          parsedNav.source_revision,
          state,
          updatedAt,
          "",
          memoryId,
          targetRevision,
        );
      const updated = this.selectRevision(memoryId, targetRevision);
      if (updated === undefined) {
        throw new StorageError("row_corrupt", `${uri} revision ${targetRevision} vanished`);
      }
      this.db
        .prepare("UPDATE memories SET content_hash = ? WHERE memory_id = ? AND revision = ?")
        .run(memoryContentHash(this.rowToMemory(updated)), memoryId, targetRevision);
      this.db
        .prepare("UPDATE memory_heads SET state = ?, updated_at = ? WHERE memory_id = ?")
        .run(state, updatedAt, memoryId);
      this.rewriteFts(memoryId, this.rowToMemory(this.selectRevision(memoryId, targetRevision) as Row));
      return this.readMemoryOrThrow(memoryId);
    });
  }

  /**
   * Move the head revision between Active and Archived. The row state, the head
   * state and the FTS membership change in one transaction, so a default query
   * can never see an archived memory and an archived query can never see it
   * before it is archived.
   */
  setMemoryState(uri: MemoryUri, state: MemoryState, at?: string): Memory {
    const { storeId, memoryId } = splitMemoryUri(uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot write ${uri}`);
    }
    const next = parseMemoryState(state);
    return this.write(() => {
      const head = this.selectHead(memoryId);
      if (head === undefined) {
        throw new StorageError("not_found", `${uri} is not stored`);
      }
      const revision = num(head, "revision");
      const row = this.selectRevision(memoryId, revision);
      if (row === undefined) {
        throw new StorageError("row_corrupt", `${uri} head ${revision} has no row`);
      }
      const updatedAt = this.nowAfter(str(row, "created_at"), at);
      this.db
        .prepare("UPDATE memories SET state = ?, updated_at = ? WHERE memory_id = ? AND revision = ?")
        .run(next, updatedAt, memoryId, revision);
      this.db
        .prepare("UPDATE memory_heads SET state = ?, updated_at = ? WHERE memory_id = ?")
        .run(next, updatedAt, memoryId);
      const updated = this.selectRevision(memoryId, revision);
      if (updated === undefined) {
        throw new StorageError("row_corrupt", `${uri} revision ${revision} vanished`);
      }
      this.rewriteFts(memoryId, this.rowToMemory(updated));
      return this.readMemoryOrThrow(memoryId);
    });
  }

  readMemory(uri: MemoryUri, revision?: Revision): Memory | null {
    const { storeId, memoryId } = splitMemoryUri(uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot read ${uri}`);
    }
    const target = revision === undefined ? undefined : parseRevision(revision);
    return this.read(() => {
      const resolved = target ?? this.headRevision(memoryId);
      if (resolved === undefined) {
        return null;
      }
      const row = this.selectRevision(memoryId, resolved);
      if (row === undefined) {
        return null;
      }
      return this.rowToMemory(row);
    });
  }

  listRevisions(uri: MemoryUri): Revision[] {
    const { storeId, memoryId } = splitMemoryUri(uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot read ${uri}`);
    }
    return this.db
      .prepare("SELECT revision FROM memories WHERE memory_id = ? ORDER BY revision ASC")
      .all(memoryId)
      .map((row) => num(row, "revision"));
  }

  /**
   * Every memory head in a scope. Used by the PR-07 subject-collision check,
   * which must see a memory the current query never matched; the FTS ranking
   * alone would miss it and silently create a duplicate subject.
   */
  listHeads(scope?: Scope): Memory[] {
    this.assertOpen();
    if (scope === undefined) {
      return this.db
        .prepare(
          `SELECT memories.* FROM memories
             JOIN memory_heads ON memory_heads.memory_id = memories.memory_id
                             AND memory_heads.revision = memories.revision
            ORDER BY memories.memory_id ASC`,
        )
        .all()
        .map((row) => this.rowToMemory(row));
    }
    if (scope.kind === "global") {
      return this.db
        .prepare(
          `SELECT memories.* FROM memories
             JOIN memory_heads ON memory_heads.memory_id = memories.memory_id
                             AND memory_heads.revision = memories.revision
            WHERE memories.scope_kind = 'global'
            ORDER BY memories.memory_id ASC`,
        )
        .all()
        .map((row) => this.rowToMemory(row));
    }
    const projectIds = scopeProjectIds(scope);
    const placeholders = projectIds.map(() => "?").join(", ");
    return this.db
      .prepare(
        `SELECT memories.* FROM memories
           JOIN memory_heads ON memory_heads.memory_id = memories.memory_id
                           AND memory_heads.revision = memories.revision
          WHERE memories.scope_kind = 'project' AND memories.project_id IN (${placeholders})
          ORDER BY memories.memory_id ASC`,
      )
      .all(...projectIds)
      .map((row) => this.rowToMemory(row));
  }

  /**
   * The store's own connection. Only for modules that own their own tables
   * (PR-07 `summary_jobs` / `resolve_versions`) and must write inside the
   * store's transaction, e.g. the job enqueued by `saveMemory`'s `beforeCommit`.
   * Ordinary callers keep using the typed methods above and never touch SQL.
   */
  database(): DatabaseSync {
    this.assertOpen();
    return this.db;
  }

  /** Default (Active) ranking. Archived rows live in a different index and cannot appear. */
  searchActive(query: string, options: SearchOptions = {}): SearchHit[] {
    return this.searchIndex("active", query, options);
  }

  /** Explicit Archived ranking, disjoint from the Active index. */
  searchArchived(query: string, options: SearchOptions = {}): SearchHit[] {
    return this.searchIndex("archived", query, options);
  }

  /**
   * Whether any memory head exists in `scope`. An existence probe for a caller
   * that must decide whether searching the scope can pay off at all; it never
   * materializes the heads the way `listHeads` does.
   */
  hasMemories(scope?: Scope): boolean {
    this.assertOpen();
    if (scope === undefined) {
      return this.db.prepare("SELECT 1 AS present FROM memory_heads LIMIT 1").get() !== undefined;
    }
    if (scope.kind === "global") {
      return (
        this.db
          .prepare(
            `SELECT 1 AS present FROM memories
               JOIN memory_heads ON memory_heads.memory_id = memories.memory_id
                               AND memory_heads.revision = memories.revision
              WHERE memories.scope_kind = 'global' LIMIT 1`,
          )
          .get() !== undefined
      );
    }
    const projectIds = scopeProjectIds(scope);
    const placeholders = projectIds.map(() => "?").join(", ");
    return (
      this.db
        .prepare(
          `SELECT 1 AS present FROM memories
             JOIN memory_heads ON memory_heads.memory_id = memories.memory_id
                             AND memory_heads.revision = memories.revision
            WHERE memories.scope_kind = 'project' AND memories.project_id IN (${placeholders}) LIMIT 1`,
        )
        .get(...projectIds) !== undefined
    );
  }

  /**
   * Every project id that owns at least one stored revision. Read-side callers
   * use it to build a scope's sibling-worktree aliases without knowing the
   * directories themselves.
   */
  listProjectIds(): string[] {
    this.assertOpen();
    return this.db
      .prepare("SELECT DISTINCT project_id FROM memories WHERE scope_kind = 'project' ORDER BY project_id ASC")
      .all()
      .map((row) => str(row, "project_id"));
  }

  countMemories(state?: MemoryState): number {
    this.assertOpen();
    const row =
      state === undefined
        ? this.db.prepare("SELECT COUNT(*) AS n FROM memory_heads").get()
        : this.db.prepare("SELECT COUNT(*) AS n FROM memory_heads WHERE state = ?").get(state);
    return row === undefined ? 0 : num(row, "n");
  }

  /**
   * Every state that has at least one head revision, with its count. States with
   * no head are absent rather than zero, so a caller that needs a fixed set of
   * buckets fills the gaps.
   */
  countMemoriesByState(): { state: MemoryState; memories: number }[] {
    this.assertOpen();
    return this.db
      .prepare("SELECT state, COUNT(*) AS memories FROM memory_heads GROUP BY state ORDER BY state ASC")
      .all()
      .map((row) => ({ state: parseMemoryState(str(row, "state")), memories: num(row, "memories") }));
  }

  /**
   * The heads each project id owns, counted without loading a single body. A
   * store that predates the repository-root identity holds one id per worktree,
   * so this is the list a migration starts from.
   */
  countMemoriesByProject(): ProjectMemoryCount[] {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT memories.project_id AS project_id, COUNT(*) AS memories
           FROM memory_heads
           JOIN memories
             ON memories.memory_id = memory_heads.memory_id
            AND memories.revision = memory_heads.revision
          WHERE memories.scope_kind = 'project'
          GROUP BY memories.project_id
          ORDER BY memories.project_id ASC`,
      )
      .all()
      .map((row) => ({ project_id: str(row, "project_id"), memories: num(row, "memories") }));
  }

  /**
   * Move every trace of one project id onto another, in one transaction. The id
   * is an absolute path, so one repository used to be several projects (one per
   * worktree); a store written before the repository-root identity needs this
   * durable repair rather than an ad-hoc UPDATE. Sources move first, because the
   * re-hash below reads them back: `memoryContentHash` covers the scope and the
   * serialized source refs together, and a revision whose hash no longer matches
   * its row reads as `uri_content_changed` on its next save.
   */
  reassignProjectScope(from: string, to: string): ProjectReassignment {
    this.assertOpen();
    const source = projectIdArgument(from, "from");
    const target = projectIdArgument(to, "to");
    if (source === target) {
      throw new StorageError("invariant_violation", "reassignProjectScope needs two different project ids");
    }
    return this.write(() => {
      const sources = this.moveSourceProjectIds(source, target);
      const memoryIds = this.selectProjectMemoryIds(source);
      if (memoryIds.length > 0) {
        this.db
          .prepare("UPDATE memories SET project_id = ? WHERE scope_kind = 'project' AND project_id = ?")
          .run(target, source);
      }
      const revisions = this.rehashProjectRevisions(memoryIds);
      const memberships = this.moveProjectMemberships(source, target);
      const activity = this.moveProjectActivity(source, target);
      return {
        from: source,
        to: target,
        memory_ids: memoryIds,
        revisions,
        sources,
        memberships,
        activity,
      };
    });
  }

  /** Rewrite one project id's source rows, keeping the column and ref_json in step. */
  private moveSourceProjectIds(from: string, to: string): number {
    const rows = this.db
      .prepare(
        `SELECT memory_id, revision, ordinal, ref_json FROM sources
          WHERE project_id = ?
          ORDER BY memory_id ASC, revision ASC, ordinal ASC`,
      )
      .all(from);
    const update = this.db.prepare(
      "UPDATE sources SET project_id = ?, ref_json = ? WHERE memory_id = ? AND revision = ? AND ordinal = ?",
    );
    for (const row of rows) {
      const ref = deserializeSourceRef(str(row, "ref_json"));
      const moved = ref.project_id === from;
      update.run(
        moved ? to : ref.project_id,
        moved ? serializeSourceRef({ ...ref, project_id: to }) : str(row, "ref_json"),
        str(row, "memory_id"),
        num(row, "revision"),
        num(row, "ordinal"),
      );
    }
    return rows.length;
  }

  private selectProjectMemoryIds(projectId: string): MemoryId[] {
    return this.db
      .prepare(
        `SELECT DISTINCT memory_id FROM memories
          WHERE scope_kind = 'project' AND project_id = ?
          ORDER BY memory_id ASC`,
      )
      .all(projectId)
      .map((row) => parseMemoryId(str(row, "memory_id")));
  }

  /** Recompute `content_hash` for every revision of the memories that moved. */
  private rehashProjectRevisions(memoryIds: readonly MemoryId[]): number {
    const selectRevisions = this.db.prepare(
      "SELECT revision FROM memories WHERE memory_id = ? ORDER BY revision ASC",
    );
    const setHash = this.db.prepare(
      "UPDATE memories SET content_hash = ? WHERE memory_id = ? AND revision = ?",
    );
    let revisions = 0;
    for (const memoryId of memoryIds) {
      for (const row of selectRevisions.all(memoryId)) {
        const revision = num(row, "revision");
        const full = this.selectRevision(memoryId, revision);
        if (full === undefined) {
          throw new StorageError(
            "row_corrupt",
            `${memoryId} revision ${revision} vanished while its project moved`,
          );
        }
        setHash.run(memoryContentHash(this.rowToMemory(full)), memoryId, revision);
        revisions += 1;
      }
    }
    return revisions;
  }

  /** Merge hotspot rows onto the target, keeping the larger of every counter. */
  private moveProjectMemberships(from: string, to: string): number {
    const rows = this.db
      .prepare(
        `SELECT memory_id, admitted_seq, last_hit_seq, last_access_seq,
                recent_hit_weight, recent_access_weight
           FROM hotspot_memberships WHERE project_id = ? ORDER BY memory_id ASC`,
      )
      .all(from);
    const select = this.db.prepare(
      `SELECT admitted_seq, last_hit_seq, last_access_seq, recent_hit_weight, recent_access_weight
         FROM hotspot_memberships WHERE project_id = ? AND memory_id = ?`,
    );
    const move = this.db.prepare(
      "UPDATE hotspot_memberships SET project_id = ? WHERE project_id = ? AND memory_id = ?",
    );
    const merge = this.db.prepare(
      `UPDATE hotspot_memberships
          SET admitted_seq = ?, last_hit_seq = ?, last_access_seq = ?,
              recent_hit_weight = ?, recent_access_weight = ?
        WHERE project_id = ? AND memory_id = ?`,
    );
    const drop = this.db.prepare("DELETE FROM hotspot_memberships WHERE project_id = ? AND memory_id = ?");
    for (const row of rows) {
      const memoryId = str(row, "memory_id");
      const existing = select.get(to, memoryId);
      if (existing === undefined) {
        move.run(to, from, memoryId);
        continue;
      }
      merge.run(
        Math.max(num(existing, "admitted_seq"), num(row, "admitted_seq")),
        Math.max(num(existing, "last_hit_seq"), num(row, "last_hit_seq")),
        Math.max(num(existing, "last_access_seq"), num(row, "last_access_seq")),
        Math.max(real(existing, "recent_hit_weight"), real(row, "recent_hit_weight")),
        Math.max(real(existing, "recent_access_weight"), real(row, "recent_access_weight")),
        to,
        memoryId,
      );
      drop.run(from, memoryId);
    }
    return rows.length;
  }

  /** Merge the source project's logical clock onto the target, keeping the later one. */
  private moveProjectActivity(from: string, to: string): boolean {
    const row = this.db
      .prepare("SELECT activity_seq, last_input_at FROM project_activity WHERE project_id = ?")
      .get(from);
    if (row === undefined) {
      return false;
    }
    this.db
      .prepare(
        `INSERT INTO project_activity (project_id, activity_seq, last_input_at) VALUES (?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             activity_seq = max(project_activity.activity_seq, excluded.activity_seq),
             last_input_at = max(project_activity.last_input_at, excluded.last_input_at)`,
      )
      .run(to, num(row, "activity_seq"), str(row, "last_input_at"));
    this.db.prepare("DELETE FROM project_activity WHERE project_id = ?").run(from);
    return true;
  }

  /** Revision count per memory id, for the admin list. */
  countRevisionsByMemory(): Map<string, number> {
    this.assertOpen();
    const counts = new Map<string, number>();
    for (const row of this.db.prepare("SELECT memory_id, COUNT(*) AS n FROM memories GROUP BY memory_id").all()) {
      counts.set(str(row, "memory_id"), num(row, "n"));
    }
    return counts;
  }

  /** Pending stale event count per memory id, for the admin list. */
  countPendingStaleByMemory(): Map<string, number> {
    this.assertOpen();
    const counts = new Map<string, number>();
    for (const row of this.db
      .prepare("SELECT memory_id, COUNT(*) AS n FROM stale_events WHERE acknowledged_at IS NULL AND dismissed_at IS NULL GROUP BY memory_id")
      .all()) {
      counts.set(str(row, "memory_id"), num(row, "n"));
    }
    return counts;
  }

  /** Every stored usage event for one memory, newest first. Admin read path only. */
  usageEventsForMemory(memoryId: MemoryId, limit = 500): UsageEvent[] {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT event_id, memory_id, revision, kind, channel, session_id, input_id, at, dedup_key
           FROM usage_events WHERE memory_id = ? ORDER BY at DESC, event_id DESC LIMIT ?`,
      )
      .all(memoryId, limit)
      .map(
        (row): UsageEvent => ({
          event_id: str(row, "event_id"),
          memory_id: str(row, "memory_id") as MemoryId,
          revision: num(row, "revision"),
          kind: str(row, "kind") as UsageEvent["kind"],
          channel: str(row, "channel") as UsageEvent["channel"],
          session_id: str(row, "session_id"),
          input_id: str(row, "input_id"),
          at: str(row, "at"),
          dedup_key: str(row, "dedup_key"),
        }),
      );
  }

  /** Usage totals per channel and kind for one memory. */
  usageEventsForMemoryByChannel(memoryId: MemoryId): { kind: UsageEvent["kind"]; channel: UsageEvent["channel"]; count: number }[] {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT kind, channel, COUNT(*) AS n FROM usage_events
          WHERE memory_id = ? GROUP BY kind, channel ORDER BY kind, channel`,
      )
      .all(memoryId)
      .map((row) => ({
        kind: str(row, "kind") as UsageEvent["kind"],
        channel: str(row, "channel") as UsageEvent["channel"],
        count: num(row, "n"),
      }));
  }

  /** Recent deliveries of one memory into model context, newest first. */
  listInjectionReceipts(memoryId: MemoryId, limit = 200): InjectionReceipt[] {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT store_id, session_id, branch_ref, input_id, memory_id, revision, committed_at
           FROM injection_receipts WHERE memory_id = ? ORDER BY committed_at DESC LIMIT ?`,
      )
      .all(memoryId, limit)
      .map((row) => ({
        store_id: str(row, "store_id") as InjectionReceipt["store_id"],
        session_id: str(row, "session_id"),
        branch_ref: str(row, "branch_ref"),
        input_id: str(row, "input_id"),
        memory_id: str(row, "memory_id") as MemoryId,
        revision: num(row, "revision"),
        committed_at: str(row, "committed_at"),
      }));
  }

  /** Insert a usage event. Returns false when the deterministic event_id was already stored. */
  recordUsageEvent(event: UsageEvent): boolean {
    const parsed = parseUsageEvent(event);
    return this.write(() => {
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO usage_events
             (event_id, memory_id, revision, kind, channel, session_id, input_id, at, dedup_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsed.event_id,
          parsed.memory_id,
          parsed.revision,
          parsed.kind,
          parsed.channel,
          parsed.session_id,
          parsed.input_id,
          parsed.at,
          parsed.dedup_key,
        );
      if (Number(result.changes) === 0) {
        return false;
      }
      this.applyUsageToCounters(parsed);
      return true;
    });
  }

  /**
   * Keep the head row's denormalised counters in step with the event log, in
   * the same transaction as the insert. Counters are memory-level aggregates
   * stored on the head revision because every read and ranking joins through
   * the head; per-revision history stays in `usage_events`. `event_id` dedup
   * already prevents a retried delivery from counting twice, and an access
   * only moves `last_access_at` forward so out-of-order delivery cannot
   * rewind it. An event for a memory this store does not hold stays in the log
   * without inventing a row to count against.
   */
  private applyUsageToCounters(event: UsageEvent): void {
    const head = this.selectHead(event.memory_id);
    if (head === undefined) {
      return;
    }
    const memoryId = str(head, "memory_id");
    const revision = num(head, "revision");
    if (event.kind === "hit") {
      this.db
        .prepare("UPDATE memories SET hit_count = hit_count + 1 WHERE memory_id = ? AND revision = ?")
        .run(memoryId, revision);
      return;
    }
    this.db
      .prepare(
        `UPDATE memories
            SET access_count = access_count + 1,
                last_access_at = CASE
                  WHEN last_access_at IS NULL OR last_access_at < ? THEN ?
                  ELSE last_access_at
                END
          WHERE memory_id = ? AND revision = ?`,
      )
      .run(event.at, event.at, memoryId, revision);
  }

  hasUsageEvent(eventId: string): boolean {
    this.assertOpen();
    return this.db.prepare("SELECT 1 AS present FROM usage_events WHERE event_id = ?").get(eventId) !== undefined;
  }

  countUsageEvents(): number {
    this.assertOpen();
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM usage_events").get();
    return row === undefined ? 0 : num(row, "n");
  }

  /**
   * Usage rows of one kind per channel. Injection counts are `kind = 'hit'`;
   * the channel split is what tells a hotspot delivery from a search one.
   */
  countUsageEventsByChannel(kind: UsageEventKind): { channel: UsageChannel; count: number }[] {
    this.assertOpen();
    return this.db
      .prepare(
        "SELECT channel, COUNT(*) AS n FROM usage_events WHERE kind = ? GROUP BY channel ORDER BY channel ASC",
      )
      .all(kind)
      .map((row) => ({ channel: parseUsageChannel(str(row, "channel")), count: num(row, "n") }));
  }

  /**
   * Record a delivered injection. The uniqueness key is
   * (store_id, session_id, branch_ref, input_id, memory_id): a duplicate at the
   * same freshness snapshot is a hard failure. When the memory's freshness
   * fingerprint changed, the stored receipt is refreshed instead, so a changed
   * pending-event set is still delivered while an unchanged set is not.
   */
  recordInjectionReceipt(
    receipt: InjectionReceipt,
    options: RecordInjectionReceiptOptions = {},
  ): void {
    const parsed = parseInjectionReceipt(receipt);
    if (parsed.store_id !== this.storeId) {
      throw new StorageError("store_mismatch", `receipt store ${parsed.store_id} != ${this.storeId}`);
    }
    const freshnessSig = options.freshness_sig ?? "";
    const key = [
      parsed.store_id,
      parsed.session_id,
      parsed.branch_ref,
      parsed.input_id,
      parsed.memory_id,
    ] as const;
    const duplicate = () =>
      new StorageError(
        "duplicate_injection_receipt",
        `${this.storeId}/${parsed.session_id}/${parsed.branch_ref}/${parsed.input_id}/${parsed.memory_id} was already recorded`,
      );
    try {
      this.write(() => {
        const existing = this.db
          .prepare(
            `SELECT freshness_sig FROM injection_receipts
              WHERE store_id = ? AND session_id = ? AND branch_ref = ? AND input_id = ? AND memory_id = ?`,
          )
          .get(...key);
        if (existing !== undefined) {
          if (str(existing, "freshness_sig") !== freshnessSig) {
            this.db
              .prepare(
                `UPDATE injection_receipts
                    SET revision = ?, committed_at = ?, freshness_sig = ?
                  WHERE store_id = ? AND session_id = ? AND branch_ref = ? AND input_id = ? AND memory_id = ?`,
              )
              .run(parsed.revision, parsed.committed_at, freshnessSig, ...key);
            return;
          }
          throw duplicate();
        }
        this.db
          .prepare(
            `INSERT INTO injection_receipts
               (store_id, session_id, branch_ref, input_id, memory_id, revision, committed_at, freshness_sig)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            parsed.store_id,
            parsed.session_id,
            parsed.branch_ref,
            parsed.input_id,
            parsed.memory_id,
            parsed.revision,
            parsed.committed_at,
            freshnessSig,
          );
      });
    } catch (error) {
      if (error instanceof StorageError) {
        throw error;
      }
      if (isUniqueViolation(error)) {
        throw duplicate();
      }
      throw error;
    }
  }

  hasInjectionReceipt(
    sessionId: string,
    branchRef: string,
    inputId: string,
    memoryId: MemoryId,
  ): boolean {
    this.assertOpen();
    return (
      this.db
        .prepare(
          `SELECT 1 AS present FROM injection_receipts
            WHERE store_id = ? AND session_id = ? AND branch_ref = ? AND input_id = ? AND memory_id = ?`,
        )
        .get(this.storeId, sessionId, branchRef, inputId, memoryId) !== undefined
    );
  }

  countInjectionReceipts(): number {
    this.assertOpen();
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM injection_receipts").get();
    return row === undefined ? 0 : num(row, "n");
  }

  /**
   * Distinct delivered inputs, the numerator's other denominator. One input may
   * deliver several memories (or a revised one), so the probability divides by
   * this rather than by the receipt count.
   */
  countInjectionReceiptInputs(): number {
    this.assertOpen();
    return countOf(this.db.prepare("SELECT COUNT(DISTINCT input_id) AS n FROM injection_receipts").get());
  }

  /**
   * Record the durable evidence that a memory's summary has not absorbed later
   * activity. The event belongs to the stable memory id, so it survives head
   * moves; `observed_revision` may be older than the head (accepted and
   * reported as a mismatch) but never ahead of it.
   *
   * Identity is deterministic: retrying the same logical change with a new
   * timestamp or producer is an idempotent no-op (`inserted: false`). Reusing
   * the same id with different evidence is a hard conflict, never a silent
   * replace.
   */
  markStale(input: MarkStaleInput): MarkStaleResult {
    const memoryId = parseMemoryId(input.memory_id);
    const observedRevision = parseRevision(input.observed_revision);
    const producer = parseStaleProducer(input.producer);
    if (input.sources.length === 0) {
      fail("$.sources", "invariant_violation", "a stale event needs at least one source anchor");
    }
    const identity = staleEventIdentity({
      memory_id: memoryId,
      observed_revision: observedRevision,
      reason: input.reason,
      excerpt: input.excerpt,
      sources: input.sources,
      branch_ref: input.branch_ref ?? null,
    });
    const createdAt = parseTimestamp(input.at ?? new Date().toISOString(), "$.at");

    return this.write(() => {
      const head = this.headRevision(memoryId);
      if (head === undefined) {
        throw new StorageError("not_found", `${memoryId} is not stored`);
      }
      if (observedRevision > head) {
        throw new StorageError(
          "stale_future_revision",
          `${memoryId} observed revision ${observedRevision} is ahead of head ${head}`,
        );
      }
      const existing = this.selectStaleEvent(identity.event_id);
      if (existing !== undefined) {
        if (str(existing, "content_hash") !== identity.content_hash) {
          throw new StorageError(
            "stale_event_conflict",
            `${identity.event_id} already exists with different evidence`,
          );
        }
        return { event: this.staleRowToSummary(existing), inserted: false };
      }
      this.db
        .prepare(
          `INSERT INTO stale_events
             (event_id, memory_id, observed_revision, reason, excerpt, excerpt_char_count,
              excerpt_truncated, branch_ref, producer, content_hash, created_at,
              acknowledged_at, acknowledged_revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
        )
        .run(
          identity.event_id,
          memoryId,
          observedRevision,
          identity.reason,
          identity.excerpt,
          identity.excerpt_char_count,
          identity.excerpt_truncated ? 1 : 0,
          identity.branch_ref,
          producer,
          identity.content_hash,
          createdAt,
        );
      this.insertStaleEventSources(identity.event_id, input.sources);
      const row = this.selectStaleEvent(identity.event_id);
      if (row === undefined) {
        throw new StorageError("row_corrupt", `${identity.event_id} vanished after insert`);
      }
      return { event: this.staleRowToSummary(row), inserted: true };
    });
  }

  /**
   * Current freshness for a memory as delivered to a caller. `revision` is the
   * revision the caller saw (defaults to head). Returns null when the memory or
   * the requested revision does not exist.
   */
  readFreshness(uri: MemoryUri, revision?: Revision): Freshness | null {
    const { storeId, memoryId } = splitMemoryUri(uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot read ${uri}`);
    }
    const requested = revision === undefined ? undefined : parseRevision(revision);
    return this.read(() => {
      const head = this.headRevision(memoryId);
      if (head === undefined) {
        return null;
      }
      const delivered = requested ?? head;
      if (delivered > head || this.selectRevision(memoryId, delivered) === undefined) {
        return null;
      }
      return this.buildFreshness(memoryId, head, delivered);
    });
  }

  listPendingStaleEvents(memoryId: MemoryId): StaleEventSummary[] {
    this.assertOpen();
    return this.selectPendingStaleEventRows(memoryId).map((row) => this.staleRowToSummary(row));
  }

  listStaleEvents(memoryId: MemoryId): StaleEventSummary[] {
    this.assertOpen();
    return this.db
      .prepare(
        "SELECT * FROM stale_events WHERE memory_id = ? ORDER BY created_at ASC, event_id ASC",
      )
      .all(memoryId)
      .map((row) => this.staleRowToSummary(row));
  }

  countPendingStaleEvents(memoryId: MemoryId): number {
    this.assertOpen();
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM stale_events WHERE memory_id = ? AND acknowledged_at IS NULL AND dismissed_at IS NULL",
      )
      .get(memoryId);
    return row === undefined ? 0 : num(row, "n");
  }

  /**
   * Save a summary revision, acknowledge exactly the listed pending events and
   * enqueue its navigation job in one transaction. A stale `expected_revision`
   * or an event id that is not pending for this memory aborts the whole write:
   * the old revision stays head and every event stays pending.
   */
  updateSummary(input: UpdateSummaryInput): SummaryUpdateOutcome {
    const memory = parseMemory(input.memory);
    const { storeId, memoryId } = splitMemoryUri(memory.uri);
    if (storeId !== this.storeId) {
      throw new StorageError("store_mismatch", `store ${this.storeId} cannot write ${memory.uri}`);
    }
    const expected = parseRevision(input.expected_revision);
    if (memory.state !== "medium_ready" || memory.nav !== null) {
      throw new StorageError("stale_revision", "a summary update must queue fresh navigation from a medium_ready revision with nav=null");
    }
    const ackIds = [...new Set(input.acknowledge_event_ids)];

    return this.write(() => {
      const head = this.headRevision(memoryId);
      if (head === undefined) {
        throw new StorageError("not_found", `${memory.uri} is not stored`);
      }
      if (head !== expected) {
        throw new StorageError(
          "stale_revision",
          `${memory.uri} head is ${head}, not the expected ${expected}`,
        );
      }
      if (memory.revision !== expected + 1) {
        throw new StorageError(
          "stale_revision",
          `a summary update must advance ${memory.uri} to revision ${expected + 1}, got ${memory.revision}`,
        );
      }
      const pending = this.selectPendingStaleEventRows(memoryId);
      const pendingIds = new Set(pending.map((row) => str(row, "event_id")));
      for (const eventId of ackIds) {
        if (!pendingIds.has(eventId)) {
          throw new StorageError(
            "stale_unknown_event",
            `${eventId} is not a pending stale event of ${memoryId}`,
          );
        }
      }

      const hash = memoryContentHash(memory);
      const saved = this.insertRevisionInTransaction(memory, hash);
      const at = parseTimestamp(input.at ?? new Date().toISOString(), "$.at");
      if (ackIds.length > 0) {
        const acknowledge = this.db.prepare(
          `UPDATE stale_events SET acknowledged_at = ?, acknowledged_revision = ?
            WHERE event_id = ? AND memory_id = ? AND acknowledged_at IS NULL AND dismissed_at IS NULL`,
        );
        for (const eventId of ackIds) {
          acknowledge.run(at, memory.revision, eventId, memoryId);
        }
      }
      const job =
        input.enqueue_navigation === false
          ? undefined
          : enqueueSummaryJob(this.db, { memory_id: memoryId, revision: memory.revision, at });
      const updated = this.readMemoryOrThrow(memoryId);
      return {
        saved: saved.inserted,
        memory: updated,
        ...(job === undefined ? {} : { job }),
        acknowledged_event_ids: ackIds,
      };
    });
  }

  /**
   * Dismiss pending stale events without rewriting the memory. Dismissal is
   * terminal: the row keeps its evidence for audit, leaves the pending set and
   * can no longer be acknowledged by a later summary update.
   */
  dismissStaleEvents(
    memoryId: MemoryId,
    eventIds: readonly string[],
    input: { reason: string; at: string },
  ): { dismissed_event_ids: string[] } {
    this.assertOpen();
    const reason = parseReasonText(input.reason);
    const at = parseTimestamp(input.at, "$.at");
    const wanted = [...new Set(eventIds)];
    if (wanted.length === 0) {
      throw new StorageError("invalid_input", "dismiss requires at least one event id");
    }
    return this.write(() => {
      const pending = new Set(this.selectPendingStaleEventRows(memoryId).map((row) => str(row, "event_id")));
      for (const eventId of wanted) {
        if (!pending.has(eventId)) {
          throw new StorageError(
            "stale_unknown_event",
            `${eventId} is not a pending stale event of ${memoryId}`,
          );
        }
      }
      const dismiss = this.db.prepare(
        `UPDATE stale_events SET dismissed_at = ?, dismiss_reason = ?
          WHERE event_id = ? AND memory_id = ? AND acknowledged_at IS NULL AND dismissed_at IS NULL`,
      );
      for (const eventId of wanted) dismiss.run(at, reason, eventId, memoryId);
      return { dismissed_event_ids: wanted };
    });
  }

  /**
   * One memory's rows, every revision, in the order the retraction path uses.
   * alsoRetractRequests closes memory_requests rows pointing at the memory.
   */
  private deleteMemoryRows(memoryId: string, at: string | null): void {
    if (at !== null) {
      const requests = this.db.prepare("SELECT request_id FROM memory_requests WHERE memory_uri IN (SELECT uri FROM memories WHERE memory_id = ?)").all(memoryId);
      const retract = this.db.prepare(
        `UPDATE memory_requests SET status = 'retracted', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE request_id = ? AND status != 'retracted'`,
      );
      for (const row of requests) retract.run(at, str(row, "request_id"));
    }
    for (const sql of [
      "DELETE FROM memory_fts_active WHERE memory_id = ?",
      "DELETE FROM memory_fts_archived WHERE memory_id = ?",
      "DELETE FROM sources WHERE memory_id = ?",
      "DELETE FROM memories WHERE memory_id = ?",
      "DELETE FROM memory_heads WHERE memory_id = ?",
      "DELETE FROM usage_events WHERE memory_id = ?",
      "DELETE FROM injection_receipts WHERE memory_id = ?",
      "DELETE FROM hotspot_memberships WHERE memory_id = ?",
      "DELETE FROM stale_event_sources WHERE event_id IN (SELECT event_id FROM stale_events WHERE memory_id = ?)",
      "DELETE FROM stale_events WHERE memory_id = ?",
      "DELETE FROM summary_jobs WHERE memory_id = ?",
      "DELETE FROM resolve_versions WHERE memory_id = ?",
      "DELETE FROM search_reads WHERE memory_id = ?",
    ]) {
      this.db.prepare(sql).run(memoryId);
    }
  }

  /**
   * Delete a project: every memory in its project scope (active and archived,
   * all revisions), the project activity clock, and any request still queued
   * for it. Session history and telemetry rows outside memory storage stay.
   */
  deleteProject(projectId: string, at: string): { project_id: string; deleted_memories: MemoryId[] } {
    this.assertOpen();
    const ts = parseTimestamp(at, "$.at");
    return this.write(() => {
      const rows = this.db
        .prepare(
          `SELECT memory_id FROM memories WHERE scope_kind = 'project' AND project_id = ?`,
        )
        .all(projectId);
      const ids = [...new Set(rows.map((row) => str(row, "memory_id")))] as MemoryId[];
      for (const id of ids) this.deleteMemoryRows(id, ts);
      this.db
        .prepare(
          `UPDATE memory_requests SET status = 'retracted', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
            WHERE project_id = ? AND memory_uri IS NULL AND status IN ('pending', 'processing')`,
        )
        .run(ts, projectId);
      this.db.prepare("DELETE FROM project_activity WHERE project_id = ?").run(projectId);
      return { project_id: projectId, deleted_memories: ids };
    });
  }

  /** Monotonic per-project logical clock: a lower or equal sequence never moves it back. */
  upsertProjectActivity(activity: ProjectActivity): ProjectActivity {
    const parsed = parseProjectActivity(activity);
    return this.write(() => {
      this.db
        .prepare(
          `INSERT INTO project_activity (project_id, activity_seq, last_input_at) VALUES (?, ?, ?)
             ON CONFLICT(project_id) DO UPDATE SET
               activity_seq = excluded.activity_seq,
               last_input_at = excluded.last_input_at
             WHERE excluded.activity_seq > project_activity.activity_seq`,
        )
        .run(parsed.project_id, parsed.activity_seq, parsed.last_input_at);
      const stored = this.readProjectActivity(parsed.project_id);
      if (stored === null) {
        throw new StorageError("row_corrupt", `project_activity ${parsed.project_id} vanished`);
      }
      return stored;
    });
  }

  readProjectActivity(projectId: string): ProjectActivity | null {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT project_id, activity_seq, last_input_at FROM project_activity WHERE project_id = ?")
      .get(projectId);
    if (row === undefined) {
      return null;
    }
    return {
      project_id: str(row, "project_id"),
      activity_seq: num(row, "activity_seq"),
      last_input_at: str(row, "last_input_at"),
    };
  }

  /**
   * Every project with a logical clock, for the activity denominator and for a
   * stats reader that has to look at projects the current one did not touch.
   */
  listProjectActivity(): ProjectActivity[] {
    this.assertOpen();
    return this.db
      .prepare("SELECT project_id, activity_seq, last_input_at FROM project_activity ORDER BY project_id ASC")
      .all()
      .map((row) => ({
        project_id: str(row, "project_id"),
        activity_seq: num(row, "activity_seq"),
        last_input_at: str(row, "last_input_at"),
      }));
  }

  /**
   * Write one turn row, or rewrite the row its `turn_key` already owns. The
   * upsert is what makes a replayed turn idempotent: the same session and input
   * id can only ever contribute one row, so the probability denominator cannot
   * be inflated by a retry.
   */
  recordTurnEvent(event: TurnEvent): void {
    this.assertOpen();
    this.write(() => {
      this.turnEventUpsert ??= this.db.prepare(TURN_EVENT_UPSERT_SQL);
      this.turnEventUpsert.run(
        event.turn_key,
        event.project_id,
        event.session_id,
        event.branch_ref,
        event.input_id,
        event.at,
        event.outcome,
        event.reason,
        event.matched,
        event.delivered,
        event.estimated_tokens,
        event.block_bytes,
        event.handler_ms,
        event.elapsed_ms,
      );
    });
  }

  /** How many turn rows match every field `filter` sets. */
  countTurnEvents(filter: TurnEventFilter = {}): number {
    this.assertOpen();
    const where = turnEventWhere(filter);
    return countOf(this.db.prepare(`SELECT COUNT(*) AS n FROM turn_events${where.sql}`).get(...where.parameters));
  }

  /**
   * Turn rows per outcome, for one project or for the whole store. This is the
   * injection probability's denominator: a caller divides the `delivered`
   * bucket by the total minus `host_command`, and the old activity_seq-based
   * denominator stays visible as the per-outcome split.
   */
  turnOutcomeCounts(projectId?: string): TurnOutcomeCount[] {
    this.assertOpen();
    const filter: TurnEventFilter = projectId === undefined ? {} : { project_id: projectId };
    const where = turnEventWhere(filter);
    return this.db
      .prepare(`SELECT outcome, COUNT(*) AS n FROM turn_events${where.sql} GROUP BY outcome ORDER BY outcome ASC`)
      .all(...where.parameters)
      .map((row) => ({ outcome: str(row, "outcome") as TurnOutcome, count: num(row, "n") }));
  }

  /**
   * Write one search row, or rewrite the row its `event_id` already owns. The
   * upsert is what makes a replayed tool call idempotent: the same session and
   * tool-call id can only ever contribute one row, so the denominator of the
   * hit rate cannot be inflated by a retry.
   */
  recordSearchEvent(event: SearchEvent): void {
    this.assertOpen();
    this.write(() => {
      this.searchEventUpsert ??= this.db.prepare(SEARCH_EVENT_UPSERT_SQL);
      this.searchEventUpsert.run(
        event.event_id,
        event.project_id,
        event.session_id,
        event.input_id,
        event.tool,
        event.query,
        event.status,
        event.cards,
        JSON.stringify(event.card_ids),
        event.active_candidates,
        event.active_emitted,
        event.archived_candidates,
        event.archived_emitted,
        event.history_candidates,
        event.history_emitted,
        event.bytes,
        event.elapsed_ms,
        event.model_calls,
        event.origin,
        event.at,
      );
    });
  }

  /**
   * Credit a read to every recent search in the session that carried this
   * memory. The read tool knows only the memory id, so the window is the honest
   * bound: a search older than `window_ms` cannot be what the agent followed.
   * The insert is idempotent on `(event_id, memory_id)`.
   */
  recordSearchRead(input: { session_id: string; memory_id: string; at: string; window_ms?: number }): number {
    this.assertOpen();
    const windowMs = input.window_ms ?? SEARCH_READ_WINDOW_MS;
    const since = new Date(Date.parse(input.at) - windowMs).toISOString();
    const candidates = this.db
      .prepare(
        "SELECT event_id, card_ids FROM search_events WHERE session_id = ? AND at >= ? ORDER BY at DESC LIMIT ?",
      )
      .all(input.session_id, since, SEARCH_READ_MATCH_LIMIT);
    const eventIds: string[] = [];
    for (const row of candidates) {
      if (!readCardIds(row).includes(input.memory_id)) continue;
      eventIds.push(str(row, "event_id"));
    }
    if (eventIds.length === 0) return 0;
    this.write(() => {
      this.searchReadInsert ??= this.db.prepare(
        "INSERT OR IGNORE INTO search_reads (event_id, memory_id, at) VALUES (?, ?, ?)",
      );
      for (const eventId of eventIds) {
        this.searchReadInsert.run(eventId, input.memory_id, input.at);
      }
    });
    return eventIds.length;
  }

  /**
   * Aggregate counts over the search rows a filter selects. The rates are the
   * observability reader's job: this returns sums only, so a `null` rate (no
   * rows to divide) cannot be confused with a zero one here.
   */
  searchEventTotals(filter: SearchEventFilter = {}): SearchEventTotals {
    this.assertOpen();
    const where = searchEventWhere(filter);
    const byTool = this.db
      .prepare(
        `SELECT tool, COUNT(*) AS n,
           SUM(CASE WHEN status <> 'not_found' THEN 1 ELSE 0 END) AS non_empty,
           SUM(cards) AS cards, SUM(model_calls) AS model_calls,
           SUM(COALESCE(bytes, 0)) AS bytes, SUM(COALESCE(elapsed_ms, 0)) AS elapsed_ms
         FROM search_events${where.sql} GROUP BY tool ORDER BY tool ASC`,
      )
      .all(...where.parameters)
      .map((row) => ({
        tool: str(row, "tool") as SearchTool,
        calls: countOf(row),
        non_empty: num(row, "non_empty"),
        cards: num(row, "cards"),
        model_calls: num(row, "model_calls"),
        bytes: num(row, "bytes"),
        elapsed_ms: num(row, "elapsed_ms"),
      }));
    const totals = byTool.reduce(
      (sum, entry) => ({
        calls: sum.calls + entry.calls,
        non_empty: sum.non_empty + entry.non_empty,
        cards: sum.cards + entry.cards,
        model_calls: sum.model_calls + entry.model_calls,
        bytes: sum.bytes + entry.bytes,
        elapsed_ms: sum.elapsed_ms + entry.elapsed_ms,
      }),
      { calls: 0, non_empty: 0, cards: 0, model_calls: 0, bytes: 0, elapsed_ms: 0 },
    );
    const readWhere = searchEventWhere(filter, "e");
    const readCards = countOf(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM search_reads r JOIN search_events e ON e.event_id = r.event_id${readWhere.sql}`,
        )
        .get(...readWhere.parameters),
    );
    return {
      ...totals,
      read_cards: readCards,
      by_tool: byTool.map(({ tool, calls, non_empty }) => ({ tool, calls, non_empty })),
    };
  }

  upsertHotspotMembership(membership: HotspotMembership): void {
    const parsed = parseHotspotMembership(membership);
    this.write(() => {
      this.db
        .prepare(
          `INSERT INTO hotspot_memberships
             (project_id, memory_id, admitted_seq, last_hit_seq, last_access_seq, recent_hit_weight, recent_access_weight)
           VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id, memory_id) DO UPDATE SET
               admitted_seq = excluded.admitted_seq,
               last_hit_seq = excluded.last_hit_seq,
               last_access_seq = excluded.last_access_seq,
               recent_hit_weight = excluded.recent_hit_weight,
               recent_access_weight = excluded.recent_access_weight`,
        )
        .run(
          parsed.project_id,
          parsed.memory_id,
          parsed.admitted_seq,
          parsed.last_hit_seq,
          parsed.last_access_seq,
          parsed.recent_hit_weight,
          parsed.recent_access_weight,
        );
    });
  }

  readHotspotMemberships(projectId: string): HotspotMembership[] {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT project_id, memory_id, admitted_seq, last_hit_seq, last_access_seq,
                recent_hit_weight, recent_access_weight
           FROM hotspot_memberships WHERE project_id = ? ORDER BY memory_id ASC`,
      )
      .all(projectId)
      .map((row) => ({
        project_id: str(row, "project_id"),
        memory_id: str(row, "memory_id"),
        admitted_seq: num(row, "admitted_seq"),
        last_hit_seq: num(row, "last_hit_seq"),
        last_access_seq: num(row, "last_access_seq"),
        recent_hit_weight: real(row, "recent_hit_weight"),
        recent_access_weight: real(row, "recent_access_weight"),
      }));
  }

  deleteHotspotMembership(projectId: string, memoryId: MemoryId): void {
    this.write(() => {
      this.db
        .prepare("DELETE FROM hotspot_memberships WHERE project_id = ? AND memory_id = ?")
        .run(projectId, memoryId);
    });
  }

  /**
   * The durable proactive-memory queue. Acceptance is separate from the save:
   * enqueueing is durable and deduped, and the background manager claims one
   * row at a time, so a crash or a failed model call retries the same row.
   */
  enqueueMemoryRequest(input: EnqueueMemoryRequestInput): EnqueueMemoryRequestResult {
    return this.write(() => insertMemoryRequest(this.db, input));
  }

  claimDueMemoryRequest(input: {
    now_ms: number;
    owner: string;
    lease_ms?: number | undefined;
    max_attempts?: number | undefined;
  }): MemoryRequest | null {
    return this.write(() => claimDueMemoryRequest(this.db, input));
  }

  readMemoryRequest(requestId: string): MemoryRequest | null {
    return this.read(() => readMemoryRequest(this.db, requestId));
  }

  listMemoryRequests(limit?: number): MemoryRequest[] {
    return this.read(() => listMemoryRequests(this.db, limit));
  }

  countMemoryRequests(status?: MemoryRequestStatus): number {
    return this.read(() => countMemoryRequests(this.db, status));
  }

  attachMemoryRequestTarget(input: {
    request_id: string;
    memory_uri: MemoryUri;
    revision: Revision;
    at: string;
  }): void {
    this.write(() => attachMemoryRequestTarget(this.db, input));
  }

  completeMemoryRequest(input: CompleteMemoryRequestInput): MemoryRequest {
    return this.write(() => completeMemoryRequest(this.db, input));
  }

  setMemoryRequestNavigation(input: {
    request_id: string;
    navigation_status: NavigationStatus;
    at: string;
  }): void {
    this.write(() => setMemoryRequestNavigation(this.db, input));
  }

  retractMemoryRequest(input: RetractMemoryRequestInput): RetractMemoryRequestResult {
    const uri = input.uri === undefined ? undefined : parseMemoryUri(input.uri, "$.uri");
    if (uri !== undefined) {
      const { storeId } = splitMemoryUri(uri);
      if (storeId !== this.storeId) {
        throw new StorageError("store_mismatch", `store ${this.storeId} cannot retract ${uri}`);
      }
    }
    return this.write(() => retractMemoryRequest(this.db, { request_id: input.request_id, uri, at: input.at }));
  }

  failMemoryRequest(input: {
    request: MemoryRequest;
    status: "pending" | "failed" | "rejected";
    reason: string;
    next_attempt_at: string;
    at: string;
    max_attempts?: number | undefined;
  }): MemoryRequest {
    return this.write(() => failMemoryRequest(this.db, input));
  }

  /**
   * Compare every head row with its FTS membership and token columns. A
   * mismatch (an index that disagrees with the row state) is reported, not
   * repaired.
   */
  integrityCheck(): IntegrityReport {
    this.assertOpen();
    const problems: string[] = [];
    const activeIndexCount =
      this.db.prepare("SELECT COUNT(*) AS n FROM memory_fts_active").get()?.["n"] ?? 0;
    const archivedIndexCount =
      this.db.prepare("SELECT COUNT(*) AS n FROM memory_fts_archived").get()?.["n"] ?? 0;
    const heads = this.db
      .prepare("SELECT memory_id, revision, state FROM memory_heads ORDER BY memory_id ASC")
      .all();

    for (const head of heads) {
      const memoryId = str(head, "memory_id");
      const revision = num(head, "revision");
      const state = str(head, "state");
      const row = this.selectRevision(memoryId, revision);
      if (row === undefined) {
        problems.push(`${memoryId}: head revision ${revision} has no memories row`);
        continue;
      }
      const memory = this.rowToMemory(row);
      if (memory.state !== state) {
        problems.push(`${memoryId}: head state ${state} != row state ${memory.state}`);
      }
      const expected = ftsValues(memory);
      const activeRows = this.ftsRows("active", memoryId);
      const archivedRows = this.ftsRows("archived", memoryId);
      if (activeRows.length + archivedRows.length !== 1) {
        problems.push(
          `${memoryId}: indexed ${activeRows.length + archivedRows.length} times, expected exactly once`,
        );
        continue;
      }
      const target = state === "archived" ? archivedRows : activeRows;
      const indexed = target[0];
      if (indexed === undefined) {
        problems.push(`${memoryId}: state ${state} but indexed in the other index`);
        continue;
      }
      for (const column of ["title", "keywords", "nav", "body"] as const) {
        if (str(indexed, column) !== expected[column]) {
          problems.push(`${memoryId}: ${column} index text does not match the row`);
        }
      }
    }

    for (const index of ["active", "archived"] as const) {
      const orphans = this.db
        .prepare(
          `SELECT memory_id FROM ${FTS_TABLE[index]}
             WHERE memory_id NOT IN (SELECT memory_id FROM memory_heads)`,
        )
        .all();
      for (const orphan of orphans) {
        problems.push(`${str(orphan, "memory_id")}: index row in ${index} with no head`);
      }
    }

    return {
      ok: problems.length === 0,
      problems,
      headCount: heads.length,
      activeIndexCount: Number(activeIndexCount),
      archivedIndexCount: Number(archivedIndexCount),
    };
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new StorageError("closed", "store is closed");
    }
  }

  private write<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private read<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec("BEGIN");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private nowAfter(createdAt: string, at?: string): string {
    const candidate = at ?? new Date().toISOString();
    return Date.parse(candidate) < Date.parse(createdAt) ? createdAt : candidate;
  }

  private selectStaleEvent(eventId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM stale_events WHERE event_id = ?").get(eventId);
  }

  private selectStaleEventSources(eventId: string): Row[] {
    return this.db
      .prepare("SELECT * FROM stale_event_sources WHERE event_id = ? ORDER BY ordinal ASC")
      .all(eventId);
  }

  private selectPendingStaleEventRows(memoryId: MemoryId): Row[] {
    return this.db
      .prepare(
        `SELECT * FROM stale_events
          WHERE memory_id = ? AND acknowledged_at IS NULL AND dismissed_at IS NULL
          ORDER BY created_at ASC, event_id ASC`,
      )
      .all(memoryId);
  }

  private insertStaleEventSources(eventId: string, sources: readonly SourceRef[]): void {
    const insert = this.db.prepare(
      `INSERT INTO stale_event_sources
         (event_id, ordinal, ref_json, content_hash, provider, source_instance,
          session_id, message_id, project_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    sources.forEach((source, ordinal) => {
      const ref = parseSourceRef(source);
      insert.run(
        eventId,
        ordinal,
        serializeSourceRef(ref),
        ref.content_hash,
        ref.provider,
        ref.source_instance,
        ref.session_id,
        ref.message_id,
        ref.project_id,
      );
    });
  }

  private staleRowToSummary(row: Row, maxSources = MAX_FRESHNESS_SOURCES): StaleEventSummary {
    const eventId = str(row, "event_id");
    const sourceRows = this.selectStaleEventSources(eventId);
    const sources = sourceRows
      .slice(0, maxSources)
      .map((source) => deserializeSourceRef(str(source, "ref_json")));
    return {
      event_id: eventId,
      memory_id: str(row, "memory_id"),
      observed_revision: num(row, "observed_revision"),
      reason: str(row, "reason"),
      excerpt: str(row, "excerpt"),
      excerpt_truncated: num(row, "excerpt_truncated") === 1,
      excerpt_char_count: num(row, "excerpt_char_count"),
      sources,
      source_count: sourceRows.length,
      sources_truncated: sourceRows.length > sources.length,
      branch_ref: strOrNull(row, "branch_ref"),
      producer: parseStaleProducer(str(row, "producer")),
      created_at: str(row, "created_at"),
      acknowledged_at: strOrNull(row, "acknowledged_at"),
      acknowledged_revision: row["acknowledged_revision"] === null || row["acknowledged_revision"] === undefined ? null : num(row, "acknowledged_revision"),
      dismissed_at: strOrNull(row, "dismissed_at"),
      dismiss_reason: strOrNull(row, "dismiss_reason"),
    };
  }

  private pendingFreshnessSig(memoryId: MemoryId, head: Revision): string {
    const ids = this.selectPendingStaleEventRows(memoryId)
      .map((row) => str(row, "event_id"))
      .sort();
    return sha256(JSON.stringify([memoryId, head, ids]));
  }

  private buildFreshness(memoryId: MemoryId, head: Revision, delivered: Revision): Freshness {
    const rows = this.selectPendingStaleEventRows(memoryId);
    const pending = rows.slice(0, MAX_FRESHNESS_PENDING).map((row) => this.staleRowToSummary(row));
    return {
      is_stale: rows.length > 0,
      head_revision: head,
      pending_count: rows.length,
      freshness_sig: this.pendingFreshnessSig(memoryId, head),
      memory_id: memoryId,
      delivered_revision: delivered,
      revision_mismatch: delivered < head,
      pending,
      pending_truncated: rows.length > pending.length,
    };
  }

  private headRevision(memoryId: MemoryId): Revision | undefined {
    const row = this.selectHead(memoryId);
    return row === undefined ? undefined : num(row, "revision");
  }

  private selectHead(memoryId: MemoryId): Row | undefined {
    return this.db
      .prepare("SELECT memory_id, revision, state, updated_at FROM memory_heads WHERE memory_id = ?")
      .get(memoryId);
  }

  private selectRevision(memoryId: MemoryId, revision: Revision): Row | undefined {
    return this.db
      .prepare("SELECT * FROM memories WHERE memory_id = ? AND revision = ?")
      .get(memoryId, revision);
  }

  private readMemoryOrThrow(memoryId: MemoryId): Memory {
    const revision = this.headRevision(memoryId);
    if (revision === undefined) {
      throw new StorageError("not_found", `${memoryId} is not stored`);
    }
    const row = this.selectRevision(memoryId, revision);
    if (row === undefined) {
      throw new StorageError("row_corrupt", `${memoryId} head ${revision} has no row`);
    }
    return this.rowToMemory(row);
  }

  private rowToMemory(row: Row): Memory {
    const memoryId = str(row, "memory_id");
    const revision = num(row, "revision");
    const sources = this.selectSources(memoryId, revision).map((source) =>
      deserializeSourceRef(str(source, "ref_json")),
    );
    return memoryFromRow(row, sources);
  }

  private selectSources(memoryId: MemoryId, revision: Revision): Row[] {
    return this.db
      .prepare(
        `SELECT ref_json FROM sources WHERE memory_id = ? AND revision = ? ORDER BY ordinal ASC`,
      )
      .all(memoryId, revision);
  }

  private insertMemoryRow(memory: Memory, hash: string): void {
    const scopeKind = memory.scope.kind;
    const projectId = memory.scope.kind === "project" ? memory.scope.project_id : null;
    this.db
      .prepare(
        `INSERT INTO memories (
           memory_id, revision, store_id, uri, scope_kind, project_id, title, keywords_json,
           state, medium_body, medium_body_char_count, nav_text, nav_char_count,
           nav_source_revision, hit_count, access_count, last_access_at, created_at,
           updated_at, content_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        memory.memory_id,
        memory.revision,
        splitMemoryUri(memory.uri).storeId,
        memory.uri,
        scopeKind,
        projectId,
        memory.title,
        JSON.stringify(memory.keywords),
        memory.state,
        memory.medium.body,
        memory.medium.body_char_count,
        memory.nav === null ? null : memory.nav.text,
        memory.nav === null ? null : memory.nav.char_count,
        memory.nav === null ? null : memory.nav.source_revision,
        memory.hit_count,
        memory.access_count,
        memory.last_access_at,
        memory.created_at,
        memory.updated_at,
        hash,
      );
  }

  private insertSources(memory: Memory): void {
    const statement = this.db.prepare(
      `INSERT INTO sources
         (memory_id, revision, ordinal, ref_json, content_hash, provider, source_instance, session_id, message_id, project_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    memory.medium.sources.forEach((source, ordinal) => {
      statement.run(
        memory.memory_id,
        memory.revision,
        ordinal,
        serializeSourceRef(source),
        source.content_hash,
        source.provider,
        source.source_instance,
        source.session_id,
        source.message_id,
        source.project_id,
      );
    });
  }

  private upsertHead(memory: Memory): void {
    this.db
      .prepare(
        `INSERT INTO memory_heads (memory_id, revision, state, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(memory_id) DO UPDATE SET
             revision = excluded.revision,
             state = excluded.state,
             updated_at = excluded.updated_at`,
      )
      .run(memory.memory_id, memory.revision, memory.state, memory.updated_at);
  }

  /** Delete every index row for a memory, then insert the one matching its state. */
  private rewriteFts(memoryId: MemoryId, memory: Memory): void {
    const values = ftsValues(memory);
    this.db.prepare("DELETE FROM memory_fts_active WHERE memory_id = ?").run(memoryId);
    this.db.prepare("DELETE FROM memory_fts_archived WHERE memory_id = ?").run(memoryId);
    const table = FTS_TABLE[memory.state === "archived" ? "archived" : "active"];
    this.db
      .prepare(
        `INSERT INTO ${table} (memory_id, title, keywords, nav, body) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(memoryId, values.title, values.keywords, values.nav, values.body);
  }

  private ftsRows(index: IndexName, memoryId: MemoryId): Row[] {
    return this.db
      .prepare(
        `SELECT memory_id, title, keywords, nav, body FROM ${FTS_TABLE[index]} WHERE memory_id = ?`,
      )
      .all(memoryId);
  }

  private searchIndex(index: IndexName, query: string, options: SearchOptions): SearchHit[] {
    this.assertOpen();
    const match = buildMatchQuery(query, options.mode ?? "all");
    if (match === null) {
      return [];
    }
    const table = FTS_TABLE[index];
    const stateSql = index === "archived" ? "memories.state = 'archived'" : "memories.state <> 'archived'";
    let scopeSql = "";
    const parameters: SQLOutputValue[] = [match];
    if (options.scope !== undefined) {
      if (options.scope.kind === "project") {
        const projectIds = scopeProjectIds(options.scope);
        const placeholders = projectIds.map(() => "?").join(", ");
        scopeSql = `AND memories.scope_kind = 'project' AND memories.project_id IN (${placeholders})`;
        parameters.push(...projectIds);
      } else {
        scopeSql = "AND memories.scope_kind = 'global'";
      }
    }
    parameters.push(options.limit ?? 5, options.offset ?? 0);

    return this.db
      .prepare(
        `SELECT ${table}.memory_id AS memory_id,
                memories.uri AS uri,
                memories.state AS state,
                bm25(${table}, 0.0, 5.0, 3.0, 2.0, 1.0) AS score
           FROM ${table}
           JOIN memory_heads ON memory_heads.memory_id = ${table}.memory_id
           JOIN memories ON memories.memory_id = memory_heads.memory_id
                        AND memories.revision = memory_heads.revision
          WHERE ${table} MATCH ? ${scopeSql} AND ${stateSql}
          ORDER BY score ASC, ${table}.memory_id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...parameters)
      .map((row) => ({
        memory_id: str(row, "memory_id"),
        uri: str(row, "uri") as MemoryUri,
        state: str(row, "state") as MemoryState,
        score: typeof row["score"] === "number" ? row["score"] : 0,
      }));
  }
}

/**
 * Open (or create) a store at `options.path`, run migrations, and resolve the
 * store identity. The file owns its migrations; re-opening a migrated file is a
 * no-op.
 */
export function openStore(options: OpenStoreOptions): MemoryStore {
  const db = new DatabaseSync(options.path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))}`);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  applyMigrations(db, new Date().toISOString());

  const requested =
    options.storeId === undefined ? undefined : parseStoreId(options.storeId);
  const existing = db.prepare("SELECT store_id FROM store_meta WHERE id = 1").get();
  let storeId: string;
  if (existing === undefined) {
    storeId = requested ?? DEFAULT_STORE_ID;
    db.prepare("INSERT INTO store_meta (id, store_id) VALUES (1, ?)").run(storeId);
  } else {
    storeId = str(existing, "store_id");
    if (requested !== undefined && requested !== storeId) {
      throw new StorageError(
        "store_identity_mismatch",
        `${options.path} belongs to store ${storeId}, not ${requested}`,
      );
    }
  }
  return new MemoryStore(db, storeId, options.path);
}

/** Non-empty dismiss reason, trimmed and bounded; invalid text is a contract error. */
function parseReasonText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) {
    throw new StorageError("invalid_input", "dismiss reason is required");
  }
  return text.slice(0, 2000);
}
