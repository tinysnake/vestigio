import { describe, expect, it } from "vitest";
import type { Memory, SourceRef } from "../../src/contracts/index.js";
import { StorageError, readAdminOverview, readAdminMemoryDetail, reviseMemory } from "../../src/storage/index.js";
import { bodyWith, openTempStore, storedMemory } from "./support.js";
import { makeSourceRef, measuredNonWhitespace } from "../support.js";

function anchor(overrides: Partial<SourceRef> = {}): SourceRef {
  return makeSourceRef({ message_id: `m-${Math.random().toString(16).slice(2, 10)}`, ...overrides });
}

function repairableBody(prefix: string, source: SourceRef): string {
  return bodyWith(`${prefix} [来源:${source.message_id}]`);
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof StorageError) return error.code;
    throw error;
  }
  throw new Error("expected the call to throw");
}

const AT = "2026-12-16T03:00:00Z";

describe("admin: stale dismissal", () => {
  it("hides a dismissed event from pending counts and keeps the reason", () => {
    const store = openTempStore();
    try {
      const memory = storedMemory({ body: repairableBody("忽略", anchor()) });
      store.saveMemory(memory);
      const stale = store.markStale({
        memory_id: memory.memory_id,
        observed_revision: memory.revision,
        reason: "port moved",
        excerpt: "the port moved to 8080",
        sources: [anchor()],
        producer: "agent",
        at: "2026-12-15T00:00:00Z",
      });
      expect(store.countPendingStaleEvents(memory.memory_id)).toBe(1);
      const result = store.dismissStaleEvents(memory.memory_id, [stale.event.event_id], { reason: "  same rule, new port  ", at: AT });
      expect(result.dismissed_event_ids).toEqual([stale.event.event_id]);
      expect(store.countPendingStaleEvents(memory.memory_id)).toBe(0);
      const [event] = store.listStaleEvents(memory.memory_id);
      expect(event?.dismissed_at).toBe(AT);
      expect(event?.dismiss_reason).toBe("same rule, new port");
      expect(event?.acknowledged_at).toBeNull();
      // Dismissing twice or acking a dismissed event both fail loudly.
      expect(codeOf(() => store.dismissStaleEvents(memory.memory_id, [stale.event.event_id], { reason: "again", at: AT }))).toBe("stale_unknown_event");
      expect(codeOf(() => store.dismissStaleEvents(memory.memory_id, [stale.event.event_id], { reason: "   ", at: AT }))).toBe("invalid_input");
    } finally {
      store.close();
    }
  });

  it("refuses to acknowledge a dismissed event when a revision lands", () => {
    const store = openTempStore();
    try {
      const memory = storedMemory({ body: repairableBody("修订", anchor()) });
      store.saveMemory(memory);
      const stale = store.markStale({
        memory_id: memory.memory_id,
        observed_revision: memory.revision,
        reason: "port moved",
        excerpt: "the port moved to 8080",
        sources: [anchor()],
        producer: "agent",
      });
      store.dismissStaleEvents(memory.memory_id, [stale.event.event_id], { reason: "stale report was about the old host", at: AT });
      const body = repairableBody("修订后的正文", anchor());
      const next: Memory = {
        ...memory,
        revision: memory.revision + 1,
        state: "medium_ready",
        nav: null,
        medium: { body, body_char_count: measuredNonWhitespace(body), sources: memory.medium.sources },
      };
      expect(
        codeOf(() =>
          store.updateSummary({ memory: next, expected_revision: memory.revision, acknowledge_event_ids: [stale.event.event_id], at: AT }),
        ),
      ).toBe("stale_unknown_event");
    } finally {
      store.close();
    }
  });
});

describe("admin: reviseMemory", () => {
  it("writes a new medium_ready revision and leaves the old one untouched", () => {
    const store = openTempStore();
    try {
      const memory = storedMemory({ body: repairableBody("原始", anchor()) });
      store.saveMemory(memory);
      const body = repairableBody("人工改写后的正文", anchor());
      const revised = reviseMemory(store, {
        uri: memory.uri,
        expected_revision: memory.revision,
        title: "人工标题",
        keywords: ["alpha", "beta"],
        body,
        sources: memory.medium.sources,
        acknowledge_event_ids: [],
        at: AT,
      });
      expect(revised.revision).toBe(2);
      expect(revised.state).toBe("medium_ready");
      expect(revised.nav).toBeNull();
      expect(revised.title).toBe("人工标题");
      expect(revised.keywords).toEqual(["alpha", "beta"]);
      expect(revised.medium.body).toBe(body);
      expect(revised.created_at).toBe(memory.created_at);
      expect(store.readMemory(memory.uri, 1)?.medium.body).toBe(memory.medium.body);
      expect(store.listRevisions(memory.uri)).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("rejects a stale expected revision and an empty source list", () => {
    const store = openTempStore();
    try {
      const memory = storedMemory({ body: repairableBody("并发", anchor()) });
      store.saveMemory(memory);
      const base = {
        uri: memory.uri,
        title: "t",
        keywords: ["k"],
        body: repairableBody("新", anchor()),
        sources: memory.medium.sources,
        acknowledge_event_ids: [],
        at: AT,
      };
      expect(codeOf(() => reviseMemory(store, { ...base, expected_revision: 7 }))).toBe("stale_revision");
      expect(codeOf(() => reviseMemory(store, { ...base, expected_revision: 1, sources: [] }))).toBe("invalid_input");
    } finally {
      store.close();
    }
  });
});

describe("admin: deleteProject", () => {
  it("removes every memory of the project in both states and keeps other scopes", () => {
    const store = openTempStore();
    try {
      const a = storedMemory({ memory_id: "mem-p1", body: repairableBody("项目一", anchor()), scope: { kind: "project", project_id: "/work/one" } });
      const b = storedMemory({ memory_id: "mem-p2", body: repairableBody("项目一归档", anchor()), scope: { kind: "project", project_id: "/work/one" } });
      const c = storedMemory({ memory_id: "mem-q1", body: repairableBody("项目二", anchor()), scope: { kind: "project", project_id: "/work/two" } });
      const d = storedMemory({ memory_id: "mem-g1", body: repairableBody("全局", anchor()), scope: { kind: "global" } });
      for (const memory of [a, b, c, d]) store.saveMemory(memory);
      store.setMemoryState(b.uri, "archived", AT);
      store.markStale({ memory_id: a.memory_id, observed_revision: 1, reason: "r", excerpt: "e", sources: [anchor()], producer: "agent" });

      const result = store.deleteProject("/work/one", AT);
      expect(result.project_id).toBe("/work/one");
      expect([...result.deleted_memories].sort()).toEqual(["mem-p1", "mem-p2"]);
      expect(store.readMemory(a.uri)).toBeNull();
      expect(store.readMemory(b.uri)).toBeNull();
      expect(store.listRevisions(a.uri)).toHaveLength(0);
      expect(store.listStaleEvents(a.memory_id)).toHaveLength(0);
      expect(store.readMemory(c.uri)?.memory_id).toBe("mem-q1");
      expect(store.readMemory(d.uri)?.memory_id).toBe("mem-g1");
      const overview = readAdminOverview(store);
      expect(overview.projects.map((project) => project.project_id)).toEqual(["/work/two"]);
      expect(overview.counts.all).toBe(2);
      expect(readAdminMemoryDetail(store, a.uri)).toBeNull();
    } finally {
      store.close();
    }
  });
});
