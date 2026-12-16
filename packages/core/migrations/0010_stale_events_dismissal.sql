-- 0010: stale events can be dismissed without rewriting the memory.
--
-- A human dismissal records who-when-why in the same row instead of deleting
-- it, so the evidence stays auditable. Pending stays "acknowledged_at IS NULL
-- AND dismissed_at IS NULL": a dismissed event is terminal and no longer shows
-- as pending, and a later summary update cannot acknowledge it.

ALTER TABLE stale_events ADD COLUMN dismissed_at TEXT;
ALTER TABLE stale_events ADD COLUMN dismiss_reason TEXT;

CREATE INDEX stale_events_open ON stale_events (memory_id, created_at)
  WHERE acknowledged_at IS NULL AND dismissed_at IS NULL;
