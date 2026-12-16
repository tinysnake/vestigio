import { rpc } from "@/server/rpc";

import type {
  AdminMemorySummary,
  AdminOverview,
  MemoryDetail,
  WebScope,
  WebSourceRef,
} from "@/server/daemon";

export type { AdminMemorySummary, AdminOverview, MemoryDetail, WebScope, WebSourceRef };

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function callOp<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
  let response;
  try {
    response = await rpc({ data: { op, payload } });
  } catch (error) {
    throw new ApiError(0, error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) throw new ApiError(response.status, response.error);
  return JSON.parse(response.data) as T;
}

export const api = {
  overview: () => callOp<AdminOverview>("overview"),
  memory: (uri: string) => callOp<MemoryDetail | null>("memory", { uri }),
  archive: (uri: string) => callOp<null>("archive", { uri }),
  restore: (uri: string) => callOp<null>("restore", { uri }),
  edit: (payload: {
    uri: string;
    expected_revision: number;
    title: string;
    keywords: string[];
    body: string;
    sources: WebSourceRef[];
    acknowledge_event_ids: string[];
  }) => callOp<{ revision: number; state: string }>("edit", payload),
  dismiss: (uri: string, event_ids: string[], reason: string) =>
    callOp<{ dismissed_event_ids: string[] }>("dismiss", { uri, event_ids, reason }),
  deleteMemory: (uri: string) => callOp<{ memory_deleted: boolean; title: string }>("delete", { uri }),
  deleteProject: (project_id: string, confirm_project_id: string) =>
    callOp<{ deleted_memories: string[]; deleted_count: number }>("deleteProject", { project_id, confirm_project_id }),
  runNav: (limit = 20) => callOp<{ claimed: number; completed: number; failed: number; status?: string }>("runNav", { limit }),
};
