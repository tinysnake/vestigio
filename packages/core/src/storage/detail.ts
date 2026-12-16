/**
 * What the admin view needs to show one memory: every revision with its
 * stored sources, the full stale-event ledger (pending, acknowledged and
 * dismissed), usage broken down by channel and delivery receipts. Reads only.
 */

import type {
  InjectionReceipt,
  Memory,
  MemoryId,
  MemoryState,
  MemoryUri,
  Revision,
  StaleEventSummary,
  UsageChannel,
  UsageEvent,
} from "@vestigio/core";
import type { MemoryStore } from "./store.js";

export type MemoryDetail = {
  memory: Memory;
  revisions: Memory[];
  sources: { revision: Revision; sources: Memory["medium"]["sources"] }[];
  pending_stale_events: StaleEventSummary[];
  stale_events: StaleEventSummary[];
  usage: {
    hit: number;
    access: number;
    by_channel: { kind: "hit" | "access"; channel: UsageChannel; count: number }[];
  };
  recent_access: UsageEvent[];
  receipts: InjectionReceipt[];
};

export function readMemoryDetail(store: MemoryStore, uri: MemoryUri): MemoryDetail | null {
  const head = store.readMemory(uri);
  if (head === null) return null;
  const { memoryId } = split(uri);
  const revisions = store
    .listRevisions(uri)
    .map((revision) => store.readMemory(uri, revision))
    .filter((entry): entry is Memory => entry !== null);
  const stale_events = store.listStaleEvents(memoryId as MemoryId);
  return {
    memory: head,
    revisions,
    sources: revisions.map((entry) => ({ revision: entry.revision, sources: entry.medium.sources })),
    pending_stale_events: stale_events.filter((event) => event.acknowledged_at === null && event.dismissed_at === null),
    stale_events,
    usage: {
      hit: head.hit_count,
      access: head.access_count,
      by_channel: store.usageEventsForMemoryByChannel(memoryId as MemoryId),
    },
    recent_access: store.usageEventsForMemory(memoryId as MemoryId, 50),
    receipts: store.listInjectionReceipts(memoryId as MemoryId),
  };
}

function split(uri: MemoryUri): { memoryId: string } {
  const parts = uri.split("/");
  return { memoryId: parts[parts.length - 1] ?? "" };
}

export function scopeKeyOf(scope: Memory["scope"]): string {
  return scope.kind === "global" ? "global" : `project:${scope.project_id}`;
}

export function stateCounts(memories: readonly Memory[]): Record<MemoryState, number> {
  return {
    medium_ready: memories.filter((entry) => entry.state === "medium_ready").length,
    published: memories.filter((entry) => entry.state === "published").length,
    archived: memories.filter((entry) => entry.state === "archived").length,
  };
}
