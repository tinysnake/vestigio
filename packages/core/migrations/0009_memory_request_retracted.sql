-- 0009: a human retraction is a durable terminal request state.
--
-- The request row stays for audit (its memory_uri/revision remain visible),
-- but a retracted request must never be claimed again. Rebuild the table to
-- widen the status CHECK; SQLite cannot alter a CHECK in place.

CREATE TABLE memory_requests_new (
  request_id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,
  scope_json TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  branch_ref TEXT NOT NULL,
  intent TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'saved', 'merged', 'failed', 'rejected', 'retracted')),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  next_attempt_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  memory_uri TEXT,
  revision INTEGER,
  navigation_status TEXT CHECK (navigation_status IN ('pending', 'ready', 'failed')),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((memory_uri IS NULL) = (revision IS NULL))
);

INSERT INTO memory_requests_new (
  request_id, dedup_key, scope_json, project_id, session_id, branch_ref,
  intent, title, evidence_json, status, attempts, next_attempt_at,
  lease_owner, lease_expires_at, memory_uri, revision, navigation_status,
  reason, created_at, updated_at
)
SELECT
  request_id, dedup_key, scope_json, project_id, session_id, branch_ref,
  intent, title, evidence_json, status, attempts, next_attempt_at,
  lease_owner, lease_expires_at, memory_uri, revision, navigation_status,
  reason, created_at, updated_at
FROM memory_requests;

DROP TABLE memory_requests;
ALTER TABLE memory_requests_new RENAME TO memory_requests;

CREATE INDEX memory_requests_due ON memory_requests (status, next_attempt_at, created_at);
CREATE INDEX memory_requests_scope ON memory_requests (project_id, created_at);
