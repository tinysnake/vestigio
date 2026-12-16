import { afterEach, describe, expect, it } from "vitest";
import type { EnqueueMemoryRequestInput } from "../../src/requests/index.js";
import { StorageError, type MemoryStore } from "../../src/storage/index.js";
import { makeInjectionReceipt, makeSourceRef, makeUsageEvent } from "../support.js";
import { bodyWith, memoryAtRevision, openTempStore, storedMemory } from "./support.js";

const stores: MemoryStore[] = [];
function newStore(): MemoryStore {
  const store = openTempStore();
  stores.push(store);
  return store;
}
afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
});

const AT = "2026-11-19T10:00:00.000Z";
const T0 = Date.parse(AT);
const URI = "memory://vestigio/mem-0001" as const;

function requestInput(tag = "1"): EnqueueMemoryRequestInput {
  return {
    scope: { kind: "project", project_id: "p-vestigio" },
    project_id: "p-vestigio",
    session_id: "s-1",
    branch_ref: "root",
    intent: `统一部署端口 ${tag}`,
    title: "部署端口",
    evidence: [{ source: makeSourceRef({ message_id: `m-${tag}` }), excerpt: `以后部署端口用 8787 ${tag}` }],
    at: AT,
  };
}

function seedSaved(store: MemoryStore, tag = "1", outcome: "saved" | "merged" = "saved") {
  const request = store.enqueueMemoryRequest(requestInput(tag)).request;
  expect(store.claimDueMemoryRequest({ now_ms: T0, owner: "w1" })?.request_id).toBe(request.request_id);
  const memory = tag === "1" ? storedMemory({ body: bodyWith("部署脚本默认端口是 8787，回滚步骤先停服务。") }) : memoryAtRevision(2, {
    body: bodyWith("部署脚本默认端口是 8787，回滚步骤先停服务。第二版补充。"),
    title: "部署端口第二版",
  });
  store.saveMemory(memory);
  store.attachMemoryRequestTarget({
    request_id: request.request_id,
    memory_uri: URI,
    revision: memory.revision,
    at: AT,
  });
  store.completeMemoryRequest({
    request_id: request.request_id,
    outcome,
    memory_uri: URI,
    revision: memory.revision,
    navigation_status: "ready",
    at: AT,
  });
  return request.request_id;
}

function seedLinks(store: MemoryStore): void {
  store.markStale({
    memory_id: "mem-0001",
    observed_revision: 1,
    reason: "端口已改变",
    excerpt: "端口改为 9090",
    sources: [makeSourceRef({ message_id: "stale-1" })],
    producer: "agent",
    at: AT,
  });
  store.recordUsageEvent(makeUsageEvent({ memory_id: "mem-0001", revision: 1, dedup_key: "link-1" }));
  store.recordInjectionReceipt(makeInjectionReceipt({ memory_id: "mem-0001", revision: 1 }));
  store.upsertHotspotMembership({
    project_id: "p-vestigio",
    memory_id: "mem-0001",
    admitted_seq: 1,
    last_hit_seq: 1,
    last_access_seq: 1,
    recent_hit_weight: 0.5,
    recent_access_weight: 0.25,
  });
  store.database().prepare(
    `INSERT INTO resolve_versions
       (version_key, memory_id, revision, stage, request_key, answer, created_at, updated_at)
     VALUES ('vk-1', 'mem-0001', 1, 'saved', 'rk-1', 'answer', ?, ?)`,
  ).run(AT, AT);
  store.recordSearchEvent({
    event_id: "search-1",
    project_id: "p-vestigio",
    session_id: "s-1",
    input_id: "input-1",
    tool: "search",
    query: "部署端口",
    status: "ok",
    cards: 1,
    card_ids: ["mem-0001"],
    active_candidates: 1,
    active_emitted: 1,
    archived_candidates: 0,
    archived_emitted: 0,
    history_candidates: 0,
    history_emitted: 0,
    bytes: 100,
    elapsed_ms: 10,
    model_calls: 0,
    origin: "live",
    at: AT,
  });
  store.recordSearchRead({ session_id: "s-1", memory_id: "mem-0001", at: AT });
  store.database().prepare(
    `INSERT INTO summary_jobs
       (job_id, memory_id, revision, state, attempts, lease_owner, lease_expires_at,
        last_error, created_at, updated_at)
     VALUES ('job-1', 'mem-0001', 1, 'pending', 0, NULL, NULL, NULL, ?, ?)`,
  ).run(AT, AT);
  store.database().prepare(
    `INSERT INTO turn_events
       (turn_key, project_id, session_id, branch_ref, input_id, at, outcome, reason, matched, delivered)
     VALUES ('turn-1', 'p-vestigio', 's-1', 'root', 'input-1', ?, 'injected', NULL, 1, 1)`,
  ).run(AT);
}

function count(store: MemoryStore, table: string, column = "memory_id", value = "mem-0001"): number {
  const row = store.database().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value) as { n: number };
  return row.n;
}

function total(store: MemoryStore, table: string): number {
  return (store.database().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("memory request retraction", () => {
  it("cancels a pending request so it is never claimed", () => {
    const store = newStore();
    const pending = store.enqueueMemoryRequest(requestInput()).request;
    const result = store.retractMemoryRequest({ request_id: pending.request_id, at: AT });
    expect(result.status).toBe("retracted");
    expect(result.memory_deleted).toBe(false);
    expect(result.memory_uri).toBeNull();
    expect(result.requests).toEqual([
      { request_id: pending.request_id, previous_status: "pending", status: "retracted", memory_uri: null },
    ]);
    expect(store.readMemoryRequest(pending.request_id)?.status).toBe("retracted");
    expect(store.readMemoryRequest(pending.request_id)?.lease_owner).toBeNull();
    expect(store.claimDueMemoryRequest({ now_ms: T0 + 1_000_000, owner: "w2" })).toBeNull();
    expect(store.countMemoryRequests("retracted")).toBe(1);
  });

  it("deletes a saved memory and all memory-keyed rows when retracted by request id", () => {
    const store = newStore();
    const requestId = seedSaved(store);
    seedLinks(store);
    expect(store.searchActive("回滚步骤")).toHaveLength(1);
    const linked = ["memories", "memory_heads", "sources", "usage_events", "injection_receipts", "hotspot_memberships", "summary_jobs", "resolve_versions", "search_reads", "memory_fts_active"];
    for (const table of linked) expect(count(store, table), table).toBeGreaterThan(0);
    expect(count(store, "memory_fts_archived")).toBe(0);
    expect(count(store, "stale_events")).toBeGreaterThan(0);
    expect(total(store, "stale_event_sources")).toBeGreaterThan(0);

    const result = store.retractMemoryRequest({ request_id: requestId, at: AT });
    expect(result).toMatchObject({ status: "retracted", memory_uri: URI, memory_deleted: true });
    expect(result.requests[0]).toMatchObject({ request_id: requestId, previous_status: "saved", status: "retracted" });
    expect(store.readMemoryRequest(requestId)?.status).toBe("retracted");
    expect(store.readMemory(URI)).toBeNull();
    expect(store.searchActive("回滚步骤")).toHaveLength(0);
    for (const table of [...linked, "memory_fts_archived"]) expect(count(store, table), table).toBe(0);
    expect(count(store, "stale_events")).toBe(0);
    expect(total(store, "stale_event_sources")).toBe(0);
    expect(total(store, "search_events")).toBe(1);
    expect(total(store, "turn_events")).toBe(1);
    expect(store.integrityCheck().ok).toBe(true);

    const again = store.retractMemoryRequest({ request_id: requestId, at: AT });
    expect(again).toMatchObject({ status: "retracted", memory_uri: URI, memory_deleted: false });
    expect(again.requests).toEqual([
      { request_id: requestId, previous_status: "retracted", status: "retracted", memory_uri: URI },
    ]);
    expect(store.readMemoryRequest(requestId)?.status).toBe("retracted");
  });

  it("deletes every revision and marks linked saved and merged requests retracted", () => {
    const store = newStore();
    const first = seedSaved(store, "1", "saved");
    const second = seedSaved(store, "2", "merged");
    expect(store.listRevisions(URI)).toHaveLength(2);
    const result = store.retractMemoryRequest({ request_id: second, at: AT });
    expect(result.status).toBe("retracted");
    expect(result.memory_deleted).toBe(true);
    expect(result.memory_uri).toBe(URI);
    expect(result.requests.map((request) => request.request_id).sort()).toEqual([first, second].sort());
    expect(result.requests.find((request) => request.request_id === first)?.previous_status).toBe("saved");
    expect(result.requests.find((request) => request.request_id === second)?.previous_status).toBe("merged");
    expect(store.readMemoryRequest(first)?.status).toBe("retracted");
    expect(store.readMemoryRequest(second)?.status).toBe("retracted");
    expect(store.readMemory(URI)).toBeNull();
    expect(count(store, "memories")).toBe(0);
    expect(count(store, "sources")).toBe(0);
    expect(count(store, "summary_jobs")).toBe(0);
    expect(store.integrityCheck().ok).toBe(true);
  });

  it("retracts by uri, marking every linked request, and deletes a memory with no request row", () => {
    const store = newStore();
    const requestId = seedSaved(store);
    const result = store.retractMemoryRequest({ uri: URI, at: AT });
    expect(result.status).toBe("retracted");
    expect(result.memory_deleted).toBe(true);
    expect(result.requests).toEqual([
      { request_id: requestId, previous_status: "saved", status: "retracted", memory_uri: URI },
    ]);
    expect(store.readMemory(URI)).toBeNull();

    store.saveMemory(storedMemory({ memory_id: "mem-0002", uri: "memory://vestigio/mem-0002" }));
    const noRequest = store.retractMemoryRequest({ uri: "memory://vestigio/mem-0002", at: AT });
    expect(noRequest).toMatchObject({ status: "retracted", memory_uri: "memory://vestigio/mem-0002", memory_deleted: true });
    expect(noRequest.requests).toEqual([]);
    expect(store.readMemory("memory://vestigio/mem-0002")).toBeNull();
  });

  it("deletes a memory saved by a processing request that crashed before attach", () => {
    const store = newStore();
    const request = store.enqueueMemoryRequest(requestInput("crash")).request;
    expect(store.claimDueMemoryRequest({ now_ms: T0, owner: "w1" })?.request_id).toBe(request.request_id);
    const memoryId = `mem-${request.dedup_key.slice(0, 16)}`;
    const uri = `memory://vestigio/${memoryId}` as const;
    store.saveMemory(storedMemory({ memory_id: memoryId, uri, body: bodyWith("崩溃前已写入的新记忆。") }));

    const result = store.retractMemoryRequest({ request_id: request.request_id, at: AT });
    expect(result).toMatchObject({ status: "retracted", memory_uri: uri, memory_deleted: true });
    expect(store.readMemory(uri)).toBeNull();
    expect(store.readMemoryRequest(request.request_id)?.status).toBe("retracted");
    expect(store.integrityCheck().ok).toBe(true);
  });

  it("reports an unknown request as missing without touching memories", () => {
    const store = newStore();
    seedSaved(store);
    const result = store.retractMemoryRequest({ request_id: "req-missing", at: AT });
    expect(result).toEqual({ status: "missing", requests: [], memory_uri: null, memory_deleted: false });
    expect(store.readMemory(URI)).not.toBeNull();
  });

  it("rejects a mismatched request id and uri without writing", () => {
    const store = newStore();
    const requestId = seedSaved(store);
    expect(() => store.retractMemoryRequest({ request_id: requestId, uri: "memory://vestigio/mem-9999", at: AT })).toThrow(StorageError);
    expect(store.readMemoryRequest(requestId)?.status).toBe("saved");
    expect(store.readMemory(URI)).not.toBeNull();
  });
});
