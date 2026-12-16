import type { DatabaseSync } from "node:sqlite";
import { parseMemoryUri, parseTimestamp, splitMemoryUri, type MemoryUri } from "../contracts/index.js";
import { StorageError } from "../storage/errors.js";
import { listMemoryRequests, readMemoryRequest, type MemoryRequest, type MemoryRequestStatus } from "./queue.js";

export type MemoryRequestRetraction = {
  request_id: string;
  previous_status: MemoryRequestStatus;
  status: "retracted";
  memory_uri: MemoryUri | null;
};

export type RetractMemoryRequestInput = {
  request_id?: string | undefined;
  uri?: MemoryUri | undefined;
  at: string;
};

export type RetractMemoryRequestResult = {
  status: "retracted" | "missing";
  requests: MemoryRequestRetraction[];
  memory_uri: MemoryUri | null;
  memory_deleted: boolean;
};

function recoverProcessingMemoryUri(db: DatabaseSync, request: MemoryRequest): MemoryUri | null {
  if (request.status !== "processing" || request.memory_uri !== null) return null;
  const candidateId = `mem-${request.dedup_key.slice(0, 16)}`;
  const row = db.prepare("SELECT store_id FROM memories WHERE memory_id = ? LIMIT 1").get(candidateId) as
    | { store_id?: unknown }
    | undefined;
  if (row === undefined || typeof row.store_id !== "string") return null;
  return parseMemoryUri(`memory://${row.store_id}/${candidateId}`, "$.uri");
}

const DELETE_STATEMENTS = [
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
] as const;

/**
 * Retract requests and delete the memories they target, inside the caller's
 * write transaction. Request rows stay for audit; memories are removed across
 * every revision and every table keyed by memory_id, while historical turn and
 * search event rows are left untouched.
 */
export function retractMemoryRequest(
  db: DatabaseSync,
  input: RetractMemoryRequestInput,
): RetractMemoryRequestResult {
  const at = parseTimestamp(input.at, "$.at");
  const explicitUri = input.uri === undefined ? null : parseMemoryUri(input.uri, "$.uri");
  let explicitRequest: MemoryRequest | null = null;
  if (input.request_id !== undefined) {
    explicitRequest = readMemoryRequest(db, input.request_id);
    if (explicitRequest === null) {
      return { status: "missing", requests: [], memory_uri: explicitUri, memory_deleted: false };
    }
    if (explicitUri !== null && explicitRequest.memory_uri !== null && explicitRequest.memory_uri !== explicitUri) {
      throw new StorageError(
        "invariant_violation",
        `request ${explicitRequest.request_id} targets ${explicitRequest.memory_uri}, not ${explicitUri}`,
      );
    }
  }

  const targetIds = new Map<string, MemoryRequest>();
  if (explicitRequest !== null) targetIds.set(explicitRequest.request_id, explicitRequest);
  const allRequests = listMemoryRequests(db, Number.MAX_SAFE_INTEGER);
  if (explicitUri !== null) {
    for (const request of allRequests) {
      if (request.memory_uri === explicitUri) targetIds.set(request.request_id, request);
    }
  }

  const targetUris = new Set<MemoryUri>();
  if (explicitUri !== null) targetUris.add(explicitUri);
  for (const request of targetIds.values()) {
    if (request.memory_uri !== null) targetUris.add(request.memory_uri);
  }
  for (const request of allRequests) {
    if (request.memory_uri !== null && targetUris.has(request.memory_uri)) {
      targetIds.set(request.request_id, request);
    }
  }
  for (const request of targetIds.values()) {
    const recoveredUri = recoverProcessingMemoryUri(db, request);
    if (recoveredUri !== null) targetUris.add(recoveredUri);
  }

  const update = db.prepare(
    `UPDATE memory_requests
        SET status = 'retracted', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE request_id = ? AND status != 'retracted'`,
  );
  const requests: MemoryRequestRetraction[] = [];
  for (const request of [...targetIds.values()].sort((left, right) => left.request_id.localeCompare(right.request_id))) {
    if (request.status !== "retracted") update.run(at, request.request_id);
    requests.push({
      request_id: request.request_id,
      previous_status: request.status,
      status: "retracted",
      memory_uri: request.memory_uri,
    });
  }

  const memoryIds = new Set<string>();
  for (const uri of targetUris) memoryIds.add(splitMemoryUri(uri, "$.uri").memoryId);
  let memoryDeleted = false;
  const exists = db.prepare(
    "SELECT 1 AS present FROM memories WHERE memory_id = ? UNION ALL SELECT 1 AS present FROM memory_heads WHERE memory_id = ? LIMIT 1",
  );
  for (const memoryId of memoryIds) {
    if (exists.get(memoryId, memoryId) !== undefined) memoryDeleted = true;
    for (const sql of DELETE_STATEMENTS) db.prepare(sql).run(memoryId);
  }

  const memoryUri = explicitUri ?? (targetUris.size > 0 ? [...targetUris][0]! : null);
  return { status: "retracted", requests, memory_uri: memoryUri, memory_deleted: memoryDeleted };
}
