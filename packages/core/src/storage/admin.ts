/**
 * Read-only admin model for the web viewer: every project, every scope, and
 * every memory head with the counts the list needs. `readAdminMemoryDetail`
 * adds the per-memory ledger (revisions, sources, stale events, usage).
 */

import {
  nonWhitespaceCodePointCount,
  parseMemoryUri,
  type Memory,
  type MemoryId,
  type MemoryState,
  type MemoryUri,
  type Scope,
  type SourceRef,
} from "@vestigio/core";
import { StorageError } from "./errors.js";
import { readMemoryDetail, type MemoryDetail } from "./detail.js";
import type { MemoryStore } from "./store.js";

export type AdminProject = {
  project_id: string;
  memories: number;
  archived: number;
  pending: number;
  last_input_at: string | null;
};

export type AdminScope = {
  scope_key: string;
  scope: Scope;
  memories: number;
  archived: number;
  pending: number;
};

export type AdminMemorySummary = {
  uri: MemoryUri;
  memory_id: MemoryId;
  revision: number;
  scope: Scope;
  title: string;
  state: MemoryState;
  keywords: string[];
  revision_count: number;
  pending_stale_count: number;
  hit_count: number;
  access_count: number;
  last_access_at: string | null;
  created_at: string;
  updated_at: string;
};

export type AdminOverview = {
  projects: AdminProject[];
  counts: { all: number; medium_ready: number; published: number; archived: number; pending: number; global: number };
  scopes: AdminScope[];
  memories: AdminMemorySummary[];
};

const GLOBAL_KEY = "scope:global";
export function scopeKey(scope: Scope): string {
  return scope.kind === "global" ? GLOBAL_KEY : `project:${scope.project_id}`;
}

export function readAdminOverview(store: MemoryStore): AdminOverview {
  const heads = store.listHeads();
  const activity = new Map(store.listProjectActivity().map((entry) => [entry.project_id, entry.last_input_at]));
  const revisions = store.countRevisionsByMemory();
  const pending = store.countPendingStaleByMemory();
  const counts = { all: heads.length, medium_ready: 0, published: 0, archived: 0, pending: 0, global: 0 };
  const scopes = new Map<string, AdminScope>();
  const projects = new Map<string, AdminProject>();
  for (const projectId of store.listProjectIds()) {
    projects.set(projectId, {
      project_id: projectId,
      memories: 0,
      archived: 0,
      pending: 0,
      last_input_at: activity.get(projectId) ?? null,
    });
  }
  const touch = (scope: Scope): AdminScope => {
    const key = scopeKey(scope);
    let entry = scopes.get(key);
    if (entry === undefined) {
      entry = { scope_key: key, scope, memories: 0, archived: 0, pending: 0 };
      scopes.set(key, entry);
    }
    return entry;
  };
  const memories: AdminMemorySummary[] = [];
  for (const memory of heads) {
    const open = pending.get(memory.memory_id) ?? 0;
    counts[memory.state] += 1;
    if (open > 0) counts.pending += 1;
    const scopeEntry = touch(memory.scope);
    scopeEntry.memories += 1;
    if (memory.state === "archived") scopeEntry.archived += 1;
    if (open > 0) scopeEntry.pending += 1;
    if (memory.scope.kind === "global") {
      counts.global += 1;
    } else {
      const entry = projects.get(memory.scope.project_id);
      if (entry !== undefined) {
        entry.memories += 1;
        if (memory.state === "archived") entry.archived += 1;
        if (open > 0) entry.pending += 1;
      }
    }
    memories.push({
      uri: memory.uri,
      memory_id: memory.memory_id,
      revision: memory.revision,
      scope: memory.scope,
      title: memory.title,
      state: memory.state,
      keywords: memory.keywords,
      revision_count: revisions.get(memory.memory_id) ?? 1,
      pending_stale_count: open,
      hit_count: memory.hit_count,
      access_count: memory.access_count,
      last_access_at: memory.last_access_at,
      created_at: memory.created_at,
      updated_at: memory.updated_at,
    });
  }
  const scopeList: AdminScope[] = [];
  const globalEntry = scopes.get(GLOBAL_KEY);
  if (globalEntry !== undefined) scopeList.push(globalEntry);
  for (const project of projects.values()) {
    const entry = scopes.get(`project:${project.project_id}`);
    if (entry !== undefined) {
      entry.memories = project.memories;
      entry.archived = project.archived;
      entry.pending = project.pending;
      scopeList.push(entry);
    }
  }
  return { projects: [...projects.values()], counts, scopes: scopeList, memories };
}

export type AdminMemoryDetail = MemoryDetail & { project_id: string | null };

export function readAdminMemoryDetail(store: MemoryStore, rawUri: string): AdminMemoryDetail | null {
  const uri = parseMemoryUri(rawUri, "$.uri");
  const detail = readMemoryDetail(store, uri);
  if (detail === null) return null;
  return {
    ...detail,
    project_id: detail.memory.scope.kind === "project" ? detail.memory.scope.project_id : null,
  };
}

/**
 * Save a human edit as the next immutable revision. The new revision keeps the
 * memory's identity, scope, creation time and counters; it starts in
 * `medium_ready` so the daemon's nav job becomes due, and any pending stale
 * events the operator chose to absorb are acknowledged in the same commit.
 */
export function reviseMemory(
  store: MemoryStore,
  input: {
    uri: MemoryUri;
    expected_revision: number;
    title: string;
    keywords: string[];
    body: string;
    sources: SourceRef[];
    acknowledge_event_ids: string[];
    at: string;
  },
): Memory {
  const head = store.readMemory(input.uri);
  if (head === null) throw new StorageError("not_found", `memory ${input.uri} does not exist`);
  if (head.revision !== input.expected_revision) {
    throw new StorageError("stale_revision", `memory ${input.uri} is at revision ${head.revision}, not ${input.expected_revision}`);
  }
  if (input.sources.length === 0) throw new StorageError("invalid_input", "an edit must keep at least one source");
  const next: Memory = {
    ...head,
    revision: head.revision + 1,
    title: input.title,
    keywords: input.keywords,
    state: "medium_ready",
    medium: {
      body: input.body,
      body_char_count: nonWhitespaceCodePointCount(input.body),
      sources: input.sources,
    },
    nav: null,
    created_at: head.created_at,
    updated_at: input.at,
  };
  const saved = store.updateSummary({
    memory: next,
    expected_revision: input.expected_revision,
    acknowledge_event_ids: input.acknowledge_event_ids,
    at: input.at,
  });
  return saved.memory ?? next;
}

export type { Memory, MemoryState };
