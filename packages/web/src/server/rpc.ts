import { createServerFn } from "@tanstack/react-start";

export type RpcRequest = { op: string; payload?: unknown };
export type RpcResponse =
  | { ok: true; data: string }
  | { ok: false; error: string; status: number };

class RpcError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const rpc = createServerFn({ method: "POST" })
  .validator((data: unknown): RpcRequest => {
    if (typeof data !== "object" || data === null || typeof (data as RpcRequest).op !== "string") {
      throw new Error("Invalid RPC request");
    }
    return data as RpcRequest;
  })
  .handler(async ({ data }): Promise<RpcResponse> => {
    try {
      const daemon = await import("./daemon.js");
      const payload = (data.payload ?? {}) as Record<string, unknown>;
      const result = await dispatch(daemon, data.op, payload);
      return { ok: true, data: JSON.stringify(result ?? null) };
    } catch (error) {
      if (error instanceof RpcError) return { ok: false, error: error.message, status: error.status };
      if (typeof error === "object" && error !== null && "status" in error && "message" in error) {
        const status = Number((error as { status: unknown }).status);
        return { ok: false, error: String((error as { message: unknown }).message), status: Number.isFinite(status) ? status : 500 };
      }
      return { ok: false, error: error instanceof Error ? error.message : String(error), status: 500 };
    }
  });

async function dispatch(daemon: typeof import("./daemon.js"), op: string, p: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case "overview":
      return await daemon.overview();
    case "memory":
      return await daemon.memoryDetail(str(p, "uri"));
    case "archive":
      await daemon.archiveMemory(str(p, "uri"));
      return null;
    case "restore":
      await daemon.restoreMemory(str(p, "uri"));
      return null;
    case "edit":
      return await daemon.editMemory({
        uri: str(p, "uri"),
        expected_revision: int(p, "expected_revision"),
        title: str(p, "title"),
        keywords: stringList(p, "keywords"),
        body: str(p, "body"),
        sources: Array.isArray(p["sources"]) ? (p["sources"] as never[]) : [],
        acknowledge_event_ids: stringList(p, "acknowledge_event_ids"),
      });
    case "dismiss":
      return await daemon.dismissStale(str(p, "uri"), stringList(p, "event_ids"), str(p, "reason"));
    case "delete":
      return await daemon.deleteMemory(str(p, "uri"));
    case "deleteProject":
      return await daemon.deleteProject(str(p, "project_id"), str(p, "confirm_project_id"));
    case "runNav": {
      const runs = await daemon.runNav(typeof p["limit"] === "number" ? p["limit"] : 20);
      if (typeof runs === "object" && runs !== null && "claimed" in runs) return runs;
      return { claimed: 0, completed: 0, failed: 0, status: "ok" };
    }
    default:
      throw new RpcError(400, `Unknown operation ${op}`);
  }
}

function str(p: Record<string, unknown>, key: string): string {
  const value = p[key];
  if (typeof value !== "string") throw new RpcError(400, `${key} must be a string`);
  return value;
}

function int(p: Record<string, unknown>, key: string): number {
  const value = p[key];
  if (typeof value !== "number" || !Number.isInteger(value)) throw new RpcError(400, `${key} must be an integer`);
  return value;
}

function stringList(p: Record<string, unknown>, key: string): string[] {
  const value = p[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new RpcError(400, `${key} must be a string array`);
  return value as string[];
}
