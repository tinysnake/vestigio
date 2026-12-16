import { randomUUID } from "node:crypto";
import { openDaemon, VestigioClient, type Accepted, type Event } from "@vestigio/client";
import { loadConfigFile, resolveEnv, type VestigioEnv } from "@vestigio/config";

export type WebScope = { kind: "project"; project_id: string } | { kind: "global" };

export type AdminMemorySummary = {
  uri: string;
  memory_id: string;
  revision: number;
  scope: WebScope;
  title: string;
  state: "medium_ready" | "published" | "archived";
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
  projects: { project_id: string; memories: number; archived: number; pending: number; last_input_at: string | null }[];
  counts: { all: number; medium_ready: number; published: number; archived: number; pending: number; global: number };
  scopes: { scope_key: string; scope: WebScope; memories: number; archived: number; pending: number }[];
  memories: AdminMemorySummary[];
};

export type WebSourceRef = {
  provider: string;
  source_instance: string;
  session_id: string;
  message_id: string;
  parent_message_id: string | null;
  project_id: string;
  timestamp: string;
  content_hash: string;
  locator: string | null;
};

export type StaleEvent = {
  event_id: string;
  memory_id: string;
  observed_revision: number;
  reason: string;
  excerpt: string;
  excerpt_truncated: boolean;
  excerpt_char_count: number;
  sources: WebSourceRef[];
  source_count: number;
  sources_truncated: boolean;
  branch_ref: string | null;
  producer: "agent" | "detector";
  created_at: string;
  acknowledged_at: string | null;
  acknowledged_revision: number | null;
  dismissed_at: string | null;
  dismiss_reason: string | null;
};

export type WebMemory = {
  memory_id: string;
  uri: string;
  scope: WebScope;
  title: string;
  keywords: string[];
  revision: number;
  state: "medium_ready" | "published" | "archived";
  medium: { body: string; body_char_count: number; sources: WebSourceRef[] };
  nav: { text: string; char_count: number; source_revision: number } | null;
  hit_count: number;
  access_count: number;
  last_access_at: string | null;
  created_at: string;
  updated_at: string;
};

export type MemoryDetail = {
  memory: WebMemory;
  revisions: WebMemory[];
  pending_stale_events: StaleEvent[];
  stale_events: StaleEvent[];
  usage: {
    hit: number;
    access: number;
    by_channel: { kind: "hit" | "access"; channel: "hotspot" | "search" | "read"; count: number }[];
  };
  recent_access: { event_id: string; kind: string; channel: string; revision: number; session_id: string; input_id: string; at: string }[];
  receipts: { session_id: string; branch_ref: string; input_id: string; revision: number; committed_at: string }[];
  project_id: string | null;
};

export class WebError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "WebError";
    this.status = status;
  }
}

function envFromConfig(): VestigioEnv {
  const env = { ...process.env };
  try {
    const file = loadConfigFile(process.env);
    if (file !== null) Object.assign(env, resolveEnv(process.env));
  } catch {
    // Unreadable config: fall back to process env (explicit flags still win).
  }
  return env;
}

let cached: { storePath: string; client: VestigioClient } | null = null;

export function storePathForWeb(env: VestigioEnv = envFromConfig()): string {
  const flag = process.env["VESTIGIO_WEB_DB"] ?? process.env["VESTIGIO_DB"] ?? process.env["VESTIGIO_STORE"] ?? env["VESTIGIO_DB"] ?? env["VESTIGIO_STORE"];
  if (typeof flag !== "string" || flag.trim().length === 0) {
    throw new WebError(500, "No store configured: set VESTIGIO_DB or pass --db to `vestigio web`");
  }
  return flag.trim();
}

async function webClient(): Promise<VestigioClient> {
  const storePath = storePathForWeb();
  if (cached !== null && cached.storePath === storePath) return cached.client;
  const { endpoint } = await openDaemon(storePath);
  const client = new VestigioClient(storePath, endpoint);
  cached = { storePath, client };
  return client;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function eventOutcome(event: Event): { ok: boolean; result: unknown; error: string | null } {
  const state = event["state"];
  const result = event["result"];
  if (state === "succeeded") {
    const envelope = result as { result?: unknown } | null;
    const inner = envelope !== null && typeof envelope === "object" && "result" in envelope ? envelope.result : result;
    return { ok: true, result: inner ?? null, error: null };
  }
  const failure = result as { error?: string; resultCode?: string } | null;
  return { ok: false, result: null, error: failure?.error ?? String(event["resultCode"] ?? state ?? "job failed") };
}

export async function runOp<T>(kind: "search" | "maintenance", input: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
  const client = await webClient();
  const requestId = `web-${randomUUID()}`;
  const session = { source: "vestigio-web", sessionId: requestId };
  let sessionRef: number;
  let accepted: Accepted;
  try {
    sessionRef = (await client.session(session)).sessionRef;
    accepted = await client.submit({ session, requestId, kind, input });
  } catch (error) {
    cached = null;
    throw new WebError(502, error instanceof Error ? error.message : String(error));
  }
  const started = Date.now();
  for (;;) {
    let events: Event[];
    try {
      events = await client.receive(sessionRef, true);
    } catch (error) {
      cached = null;
      throw new WebError(502, error instanceof Error ? error.message : String(error));
    }
    const match = events.find((event) => event.jobId === accepted.jobId);
    if (match !== undefined) {
      await client.relayed(sessionRef, [match.eventId]).catch(() => undefined);
      const outcome = eventOutcome(match);
      if (!outcome.ok) throw new WebError(400, outcome.error ?? "job failed");
      return outcome.result as T;
    }
    if (Date.now() - started > timeoutMs) throw new WebError(504, "The daemon did not finish the operation in time");
    await sleep(60);
  }
}

export async function overview(): Promise<AdminOverview> {
  return await runOp<AdminOverview>("search", { op: "admin.overview" });
}

export async function memoryDetail(uri: string): Promise<MemoryDetail | null> {
  const result = await runOp<MemoryDetail | { status: "missing" }>("search", { op: "admin.memory", uri });
  if (result === null || (typeof result === "object" && "status" in result && result.status === "missing")) return null;
  return result as MemoryDetail;
}

export async function archiveMemory(uri: string): Promise<void> {
  await runOp("maintenance", { op: "admin.archive", uri }, 60_000);
}

export async function restoreMemory(uri: string): Promise<void> {
  await runOp("maintenance", { op: "admin.restore", uri }, 60_000);
}

export async function editMemory(input: {
  uri: string;
  expected_revision: number;
  title: string;
  keywords: string[];
  body: string;
  sources: WebSourceRef[];
  acknowledge_event_ids: string[];
}): Promise<{ revision: number; state: string }> {
  const result = { ...input, op: "admin.edit" };
  return await runOp<{ revision: number; state: string }>("maintenance", result, 120_000);
}

export async function dismissStale(uri: string, eventIds: string[], reason: string): Promise<{ dismissed_event_ids: string[] }> {
  return await runOp<{ dismissed_event_ids: string[] }>("maintenance", { op: "admin.dismiss_stale", uri, event_ids: eventIds, reason }, 60_000);
}

export async function deleteMemory(uri: string): Promise<{ memory_deleted: boolean; title: string }> {
  return await runOp("maintenance", { op: "admin.delete_memory", uri }, 60_000);
}

export async function deleteProject(projectId: string, confirmProjectId: string): Promise<{ deleted_memories: string[]; deleted_count: number }> {
  return await runOp("maintenance", { op: "admin.delete_project", project_id: projectId, confirm_project_id: confirmProjectId }, 120_000);
}

export async function runNav(limit = 20): Promise<{ claimed: number; completed: number; failed: number }> {
  return await runOp("maintenance", { op: "nav.run", limit }, 180_000);
}


