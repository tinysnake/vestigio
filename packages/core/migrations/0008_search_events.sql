-- 0008: one row per memory tool call, including the calls that found nothing.
--
-- Before this table the only durable trace of a search was a `usage_events`
-- hit row, written when a card came back. A call that returned zero cards left
-- nothing behind, so the hit rate -- the number the memory work is steered by
-- -- had no denominator anywhere except the per-session decision logs, which
-- are files, not a table.
--
-- `query` is the text the caller passed, verbatim. It is local-only data, and
-- without it a zero-card call cannot be turned back into a backlog item.
-- `card_ids` is the JSON array of the memory ids this call put in front of the
-- agent; `search_reads` then records which of those the agent actually opened.
-- A read is matched to every search in the same session that carried the id,
-- because the tool call itself does not know which search the agent was
-- following.
--
-- `origin` separates rows written live by the extension from the one-off
-- backfill of transcript history, whose layer and byte fields are unknown.

CREATE TABLE search_events (
  event_id            TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  input_id            TEXT NOT NULL,
  tool                TEXT NOT NULL CHECK (tool IN ('search', 'resolve')),
  query               TEXT NOT NULL,
  status              TEXT NOT NULL,
  cards               INTEGER NOT NULL CHECK (cards >= 0),
  card_ids            TEXT NOT NULL DEFAULT '[]',
  active_candidates   INTEGER NOT NULL DEFAULT 0,
  active_emitted      INTEGER NOT NULL DEFAULT 0,
  archived_candidates INTEGER NOT NULL DEFAULT 0,
  archived_emitted    INTEGER NOT NULL DEFAULT 0,
  history_candidates  INTEGER NOT NULL DEFAULT 0,
  history_emitted     INTEGER NOT NULL DEFAULT 0,
  bytes               INTEGER,
  elapsed_ms          REAL,
  model_calls         INTEGER NOT NULL DEFAULT 0,
  origin              TEXT NOT NULL DEFAULT 'live' CHECK (origin IN ('live', 'backfill')),
  at                  TEXT NOT NULL
);

CREATE INDEX search_events_project_at ON search_events (project_id, at);
CREATE INDEX search_events_session ON search_events (session_id, at);

CREATE TABLE search_reads (
  event_id   TEXT NOT NULL REFERENCES search_events (event_id) ON DELETE CASCADE,
  memory_id  TEXT NOT NULL,
  at         TEXT NOT NULL,
  PRIMARY KEY (event_id, memory_id)
);

CREATE INDEX search_reads_memory ON search_reads (memory_id);
