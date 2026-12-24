/**
 * The daemon memory handler, at the layer the daemon actually calls it.
 *
 * Two kinds of test live here. The first drives `createMemoryJobHandler`
 * directly to pin the operation contract: which jobs write, which only report a
 * write as a dependency, and what the legacy tool text looks like. The second
 * runs the same handler through `JobService` and a real `JobStore`, so the
 * "defer a write into the maintenance slot" path is exercised as the daemon
 * schedules it — including the durable child job and the parent yielding.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Kind } from "../../src/protocol.js";
import { JobStore } from "../../src/jobs.js";
import { JobService, type Handler } from "../../src/service.js";
import { openStore, type MemoryStore } from "@vestigio/core/storage";
import type { ModelPort } from "@vestigio/core/resolver";
import type { HistoryPort } from "@vestigio/core/retrieval";
import type { Memory, MemoryId, MemoryUri, SourceRef } from "@vestigio/core";
import {
  MEMORY_OPS,
  MemoryContractError,
  OP_KINDS,
  kindOfOp,
  parseMemoryJobInput,
  type DeferredMemoryJob,
  type MemoryJobControl,
  type MemoryJobInput,
  type MemoryJobResult,
} from "../../src/memory/contract.js";
import { createMemoryJobHandler } from "../../src/memory/handler.js";
import { openMemoryRuntime } from "../../src/memory/runtime.js";

const PROJECT = "p-vestigio";
const SESSION = { source: "test", sessionId: "s-1" };

function sourceRef(overrides: Partial<SourceRef> = {}): SourceRef {
	return {
		provider: "pi",
		source_instance: "local",
		session_id: "s-1",
		message_id: "m-1",
		parent_message_id: null,
		project_id: PROJECT,
		timestamp: "2026-11-17T16:21:53Z",
		content_hash: "sha256:0",
		locator: null,
		...overrides,
	};
}

function seed(store: MemoryStore, id = "mem-1", overrides: Partial<Memory> = {}): Memory {
	const body = "部署脚本默认端口是 8080，改端口前先读这条记忆。".repeat(30);
	const navText = "部署配置与默认端口，改端口前值得读取。";
	const memory: Memory = {
		memory_id: id as MemoryId,
		uri: `memory://${store.storeId}/${id}` as MemoryUri,
		scope: { kind: "project", project_id: PROJECT },
		title: "部署脚本默认端口",
		keywords: ["部署", "端口", "8080"],
		revision: 1,
		state: "published",
		medium: { body, body_char_count: [...body.replace(/\s/gu, "")].length, sources: [sourceRef()] },
		nav: { text: navText, char_count: [...navText].length, source_revision: 1 },
		hit_count: 0,
		access_count: 0,
		last_access_at: null,
		created_at: "2026-11-17T16:21:53Z",
		updated_at: "2026-11-17T16:30:00Z",
		...overrides,
	};
	store.saveMemory(memory);
	return memory;
}

type CapturedControl = { calls: Array<{ kind: Kind; input: MemoryJobInput }> } & MemoryJobControl;

function captureControl(): CapturedControl {
	const calls: CapturedControl["calls"] = [];
	const control: CapturedControl = {
		calls,
		defer: async (kind, input, options) => {
			calls.push({ kind, input });
			return {
				key: options?.key ?? String(calls.length),
				kind,
				op: input.op,
				status: "enqueued",
				jobId: `child-${calls.length}`,
				input,
				mandatory: options?.mandatory !== false,
			} satisfies DeferredMemoryJob;
		},
	};
	return control;
}

async function harness(
	run: (store: MemoryStore, handler: ReturnType<typeof createMemoryJobHandler>) => Promise<void>,
	options: { model?: ModelPort | null; history?: HistoryPort | null; project_id?: string | null } = {},
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "vestigio-memory-"));
	const path = join(directory, "memory.sqlite");
	const store = openStore({ path });
	const project_id = options.project_id === undefined ? PROJECT : options.project_id;
	const runtime = openMemoryRuntime(path, { store, model: options.model ?? null, history: options.history ?? null, project_id, env: {} });
	try {
		await run(store, createMemoryJobHandler(runtime));
	} finally {
		runtime.close();
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
}

function call(
	handler: ReturnType<typeof createMemoryJobHandler>,
	kind: Kind,
	input: MemoryJobInput,
	control?: MemoryJobControl,
): Promise<MemoryJobResult> {
	return handler({ jobId: "job-1", kind, session: SESSION, input }, new AbortController().signal, control);
}

test("every operation maps to exactly one job kind", () => {
	expect(Object.keys(OP_KINDS).sort()).toEqual([...MEMORY_OPS].sort());
	for (const op of ["memory.search", "memory.read", "memory.resolve", "request.status", "hotspot.plan", "admin.overview", "admin.memory"] as const) {
		expect(kindOfOp(op)).toBe("search");
	}
	expect(kindOfOp("detector.run")).toBe("detector");
	for (const op of MEMORY_OPS.filter((candidate) => !["memory.search", "memory.read", "memory.resolve", "request.status", "hotspot.plan", "admin.overview", "admin.memory", "detector.run"].includes(candidate))) {
		expect(kindOfOp(op)).toBe("maintenance");
	}
});

test("the wire parser rejects an unknown operation and a malformed input", () => {
	expect(() => parseMemoryJobInput({ op: "memory.nope" })).toThrow(MemoryContractError);
	expect(() => parseMemoryJobInput({})).toThrow(MemoryContractError);
	expect(() => parseMemoryJobInput(null)).toThrow(MemoryContractError);
	expect(parseMemoryJobInput({ op: "memory.search", query: "x" }).op).toBe("memory.search");
	expect(parseMemoryJobInput({ op: "request.retract", uri: "memory://vestigio/mem-1" }).op).toBe("request.retract");
});

test("usage ops reject missing required fields with a contract error", async () => {
	await harness(
		async (_store, handler) => {
			const searchHits = {
				op: "usage.search_hits",
				session_id: "s-1",
				input_id: "in-1",
				hits: [{ memory_id: "mem-1" }],
			} as unknown as MemoryJobInput;
			const searchCall = {
				op: "usage.search_call",
				session_id: "s-1",
				input_id: "in-1",
				tool: "search",
				query: "部署",
				status: "not_found",
				cards: 0,
				card_ids: [],
			} as unknown as MemoryJobInput;
			const readMissingProject = {
				op: "usage.memory_read",
				session_id: "s-1",
				input_id: "in-1",
				memory_id: "mem-1",
				revision: 1,
			} as unknown as MemoryJobInput;
			const readMissingRevision = {
				op: "usage.memory_read",
				session_id: "s-1",
				input_id: "in-1",
				project_id: PROJECT,
				memory_id: "mem-1",
			} as unknown as MemoryJobInput;
			for (const input of [searchHits, searchCall, readMissingProject, readMissingRevision]) {
				await expect(call(handler, "maintenance", input)).rejects.toThrow(MemoryContractError);
			}
		},
		{ project_id: null },
	);
});

test("a handler refuses a job whose kind cannot carry its operation", async () => {
	await harness(async (_store, handler) => {
		await expect(call(handler, "maintenance", { op: "memory.search", query: "部署" })).rejects.toThrow(/cannot carry/);
		await expect(call(handler, "search", { op: "stale.publish", events: [] })).rejects.toThrow(/cannot carry/);
	});
});

test("a read reports its usage writes as dependencies instead of writing", async () => {
	await harness(async (store, handler) => {
		seed(store);
		const control = captureControl();
		const result = await call(handler, "search", { op: "memory.search", query: "部署 端口", session_id: "s-1", input_id: "in-1" }, control);
		expect(result.op).toBe("memory.search");
		expect(result.text).toMatch(/^memory_search\("部署 端口"\) -> /);
		expect(control.calls.map((entry) => entry.input.op)).toEqual(["usage.search_hits", "usage.search_call"]);
		expect(control.calls.every((entry) => entry.kind === "maintenance")).toBe(true);
		expect(result.deferred).toMatchObject([
			{ op: "usage.search_hits", kind: "maintenance", status: "enqueued" },
			{ op: "usage.search_call", kind: "maintenance", status: "enqueued" },
		]);
		expect(control.calls[1]!.input).toMatchObject({
			op: "usage.search_call",
			project_id: PROJECT,
			session_id: "s-1",
			input_id: "in-1",
			tool: "search",
			query: "部署 端口",
			status: "partial",
			cards: 1,
			card_ids: ["mem-1"],
			model_calls: 0,
		});
		// The read itself wrote nothing: the usage rows only exist once the children run.
		expect(store.countUsageEvents()).toBe(0);
		expect(store.searchEventTotals().calls).toBe(0);

		const recorded = await call(handler, "maintenance", control.calls[1]!.input);
		expect(recorded.result).toMatchObject({ status: "ok", event_id: "s-1:in-1" });
		expect(store.searchEventTotals()).toMatchObject({ calls: 1, non_empty: 1, cards: 1 });
	});
});

test("a search that matched no memory still records the zero-card call", async () => {
	await harness(async (store, handler) => {
		seed(store);
		const control = captureControl();
		const result = await call(
			handler,
			"search",
			{ op: "memory.search", query: "量子纠缠的退相干时间", session_id: "s-1", input_id: "in-11" },
			control,
		);
		expect((result.result as { status: string }).status).toBe("not_found");
		expect(control.calls.map((entry) => entry.input.op)).toEqual(["usage.search_call"]);
		expect(result.deferred).toMatchObject([{ op: "usage.search_call", kind: "maintenance", status: "enqueued" }]);
		expect(control.calls[0]!.input).toMatchObject({ op: "usage.search_call", tool: "search", cards: 0, card_ids: [] });
		expect(store.searchEventTotals().calls).toBe(0);

		await call(handler, "maintenance", control.calls[0]!.input);
		expect(store.searchEventTotals()).toMatchObject({ calls: 1, non_empty: 0, cards: 0 });
	});
});

test("without a control a read leaves the dependencies unscheduled but still reports them", async () => {
	await harness(async (store, handler) => {
		seed(store);
		const result = await call(handler, "search", { op: "memory.search", query: "部署 端口", session_id: "s-1", input_id: "in-1" });
		expect(result.deferred.map((entry) => [entry.op, entry.status, entry.jobId])).toEqual([
			["usage.search_hits", "pending", null],
			["usage.search_call", "pending", null],
		]);
		expect(store.countUsageEvents()).toBe(0);
		expect(store.searchEventTotals().calls).toBe(0);
	});
});

test("stale.publish writes the event and reports its freshness", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const input = {
			op: "stale.publish",
			events: [
				{
					memory_id: memory.memory_id,
					observed_revision: 1,
					reason: "the deployment notes changed",
					excerpt: "部署脚本的默认端口已经改了",
					sources: [sourceRef({ message_id: "m-9" })],
					producer: "agent",
				},
			],
		} satisfies MemoryJobInput;
		const result = await call(handler, "maintenance", input);
		expect(result.text).toMatch(/stale\.publish\(mem-1\) -> recorded/);
		expect(result.result).toMatchObject({ inserted: 1, events: [{ recorded: true, inserted: true }] });
		const repeated = await call(handler, "maintenance", input);
		expect(repeated.result).toMatchObject({ inserted: 0, events: [{ recorded: true, inserted: false }] });
		expect(store.countPendingStaleEvents(memory.memory_id)).toBe(1);
	});
});

test("stale.publish rejects an event whose reason names an unanchored value", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const result = await call(handler, "maintenance", {
			op: "stale.publish",
			events: [
				{
					memory_id: memory.memory_id,
					observed_revision: 1,
					reason: "the port is now 9999",
					excerpt: "unrelated text",
					sources: [sourceRef()],
					producer: "agent",
				},
			],
		});
		expect(result.result).toMatchObject({ events: [{ recorded: false, reason: "unanchored:9999" }] });
		expect(store.countPendingStaleEvents(memory.memory_id)).toBe(0);
	});
});

test("a repair pass publishes navigation for an already acknowledged revision", async () => {
	const model: ModelPort = {
		complete: async (input) => {
			expect(input.user_agent).toBe("vestigio/nav");
			return { ok: true, value: {
				text: JSON.stringify({ nav: "部署脚本的默认端口已经改为 18080，需要同步更新相关配置和启动说明。" }),
				usage: { tokens_in: 12, tokens_out: 8, cost_usd: null },
				model: "fake", finish_reason: "stop",
			} };
		},
	};
	await harness(async (store, handler) => {
		const memory = seed(store);
		const mark = store.markStale({
			memory_id: memory.memory_id, observed_revision: 1, producer: "agent",
			reason: "默认端口改为 18080", excerpt: "默认端口改为 18080", sources: [sourceRef()],
		});
		store.updateSummary({
			memory: { ...memory, revision: 2, state: "medium_ready", nav: null },
			expected_revision: 1, acknowledge_event_ids: [mark.event.event_id],
		});
		expect(store.readFreshness(memory.uri)?.pending_count).toBe(0);
		const result = await call(handler, "maintenance", {
			op: "repair.memories", project_id: PROJECT, memory_ids: [memory.memory_id],
		});
		expect(result.result).toMatchObject({ repaired: 1, entries: [{ revision: 2, status: "repaired" }] });
		expect(store.readMemory(memory.uri)).toMatchObject({ state: "published", revision: 2, nav: { source_revision: 2 } });
	}, { model });
});

test("the detector reports a publication dependency and never writes", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const control = captureControl();
		const result = await call(
			handler,
			"detector",
			{
				op: "detector.run",
				project_id: PROJECT,
				memory_ids: [memory.memory_id],
				evidence: [
					{
						id: "e-1",
						kind: "history",
						provider: "pi",
						source_instance: "local",
						session_id: "s-1",
						timestamp: "2026-11-17T16:40:00Z",
						text: "we changed the deployment port",
						source: sourceRef({ message_id: "m-2" }),
					},
				],
			},
			control,
		);
		// No model is configured, so the detector stops before any call and writes nothing.
		expect(result.result).toMatchObject({ status: "skipped", reason: "no_model" });
		expect(store.countPendingStaleEvents(memory.memory_id)).toBe(0);
		expect(control.calls).toHaveLength(0);
	});
});

test("a search job hands its usage write to the maintenance slot and the parent yields", async () => {
	const directory = await mkdtemp(join(tmpdir(), "vestigio-daemon-memory-"));
	const path = join(directory, "memory.sqlite");
	const store = openStore({ path });
	const runtime = openMemoryRuntime(path, { store, model: null, history: null, project_id: PROJECT, env: {} });
	const handler = createMemoryJobHandler(runtime);
	const jobs = new JobStore(join(directory, "jobs.sqlite"));
	const service = new JobService(jobs, handler);
	try {
		seed(store);
		const submitted = jobs.submit(SESSION, "req-1", "search", { op: "memory.search", query: "部署 端口", session_id: "s-1", input_id: "in-1" });
		service.pump();
		await expect.poll(() => jobs.get(submitted.jobId)?.state, { timeout: 4_000 }).toBe("succeeded");
		const record = jobs.get(submitted.jobId);
		expect(record).toMatchObject({ visibility: "full", resultCode: "ok" });
		const result = (record as { result: MemoryJobResult }).result;
		expect(result.op).toBe("memory.search");
		expect(result.deferred).toMatchObject([
			{ op: "usage.search_hits", kind: "maintenance", status: "enqueued" },
			{ op: "usage.search_call", kind: "maintenance", status: "enqueued" },
		]);
		// The children ran in the maintenance slot and recorded the hits and the call row.
		expect(store.countUsageEvents()).toBeGreaterThan(0);
		expect(store.searchEventTotals()).toMatchObject({ calls: 1, non_empty: 1, cards: 1 });
	} finally {
		service.stop();
		jobs.close();
		runtime.close();
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("a search prints the raw-history snippets it already fetched", async () => {
	const history: HistoryPort = {
		async probe() {
			return { available: true, reason: null };
		},
		async search() {
			return {
				ok: true,
				value: {
					hits: [
						{
							source_ref: sourceRef({ session_id: "s-old", message_id: "m-old", content_hash: "hash-old" }),
							text: "十周年的部署端口最后定成了 8080，验证方式是 curl 一次健康检查。",
							timestamp: "2026-11-10T09:00:00Z",
							role: "user",
							evidence_complete: true,
							project_resolved: true,
						},
					],
					evidence: "resolved",
					elapsed_ms: 1,
				},
			};
		},
		async readByAnchor() {
			return { ok: false, status: "failed", reason: "not used by search" };
		},
	};
	await harness(async (_store, handler) => {
		const result = await call(handler, "search", {
			op: "memory.search",
			query: "部署 端口",
			include_history: true,
			session_id: "s-1",
			input_id: "in-1",
		});
		// The layer already fetched and byte-capped this body. Printing it saves the
		// second tool call the agent used to spend on memory_resolve.
		expect(result.text).toContain("history snippets (1):");
		expect(result.text).toContain("十周年的部署端口最后定成了 8080");
	}, { history });
});

test("a search asks the index for the session path and scopes cards by the project id", async () => {
	let requested: { text: string; project_path: string; project_paths?: readonly string[] | undefined; limit: number } | null = null;
	const history: HistoryPort = {
		async probe() {
			return { available: true, reason: null };
		},
		async search(input) {
			requested = input;
			return {
				ok: true,
				value: {
					hits: [
						{
							source_ref: sourceRef({ session_id: "s-wt", message_id: "m-wt", content_hash: "hash-wt" }),
							text: "worktree 里的部署端口是 8080。",
							timestamp: "2026-11-10T09:00:00Z",
							role: "user",
							evidence_complete: true,
							project_resolved: true,
						},
					],
					evidence: "resolved",
					elapsed_ms: 1,
				},
			};
		},
		async readByAnchor() {
			return { ok: false, status: "failed", reason: "not used by search" };
		},
	};
	await harness(async (_store, handler) => {
		const result = await call(handler, "search", {
			op: "memory.search",
			project_id: PROJECT,
			project_path: "/worktrees/vestigio-wt",
			query: "部署 端口",
			include_history: true,
			session_id: "s-1",
			input_id: "in-1",
		});
		// The index keys sessions by the directory the agent ran in, while the card
		// scope stays the repository root. A hit sourced at the root still passes.
		expect(result.text).toContain("worktree 里的部署端口是 8080");
	}, { history });
	expect(requested).toEqual({
		text: "部署 端口",
		project_path: "/worktrees/vestigio-wt",
		project_paths: ["/worktrees/vestigio-wt", PROJECT],
		limit: 3,
	});
});

test("a search reads the worktree set the extension sent, session directory first", async () => {
	let requested: { project_path: string; project_paths?: readonly string[] | undefined } | null = null;
	const history: HistoryPort = {
		async probe() {
			return { available: true, reason: null };
		},
		async search(input) {
			requested = input;
			return { ok: true, value: { hits: [], evidence: "resolved", elapsed_ms: 1 } };
		},
		async readByAnchor() {
			return { ok: false, status: "failed", reason: "not used by search" };
		},
	};
	await harness(async (_store, handler) => {
		await call(handler, "search", {
			op: "memory.search",
			project_id: PROJECT,
			project_path: "/repo-wt-feature",
			history_paths: ["/repo-wt-feature", "/repo", "/repo"],
			query: "部署 端口",
			include_history: true,
		});
	}, { history });
	// The caller's own directory leads, the set is deduped, and the repository
	// root stays in scope because a card's project id is the root.
	expect(requested).toMatchObject({
		project_path: "/repo-wt-feature",
		project_paths: ["/repo-wt-feature", "/repo", PROJECT],
	});
});

test("a search reads a worktree set wider than the old bound instead of rejecting it", async () => {
	let requested: { project_path: string; project_paths?: readonly string[] | undefined } | null = null;
	const history: HistoryPort = {
		async probe() {
			return { available: true, reason: null };
		},
		async search(input) {
			requested = input;
			return { ok: true, value: { hits: [], evidence: "resolved", elapsed_ms: 1 } };
		},
		async readByAnchor() {
			return { ok: false, status: "failed", reason: "not used by search" };
		},
	};
	// Fifty worktrees are a normal repository, not an invalid request: the port
	// decides how many it can read and reports the coverage it reached.
	const many = Array.from({ length: 50 }, (_, index) => `/repo-wt-${index}`);
	await harness(async (_store, handler) => {
		await call(handler, "search", {
			op: "memory.search",
			project_id: PROJECT,
			project_path: "/repo-wt-7",
			history_paths: many,
			query: "部署 端口",
			include_history: true,
		});
	}, { history });
	expect(requested).toMatchObject({ project_paths: [...many, PROJECT] });
});

test("a search still rejects a path set no repository could have", async () => {
	const absurd = Array.from({ length: 513 }, (_, index) => `/repo-wt-${index}`);
	await harness(async (_store, handler) => {
		await expect(
			call(handler, "search", {
				op: "memory.search",
				project_id: PROJECT,
				history_paths: absurd,
				query: "部署",
				include_history: true,
			}),
		).rejects.toThrow(/at most 512 paths/);
	});
});

test("a search rejects a history path set that is not absolute", async () => {
	await harness(async (_store, handler) => {
		await expect(
			call(handler, "search", {
				op: "memory.search",
				project_id: PROJECT,
				history_paths: ["repo"],
				query: "部署",
				include_history: true,
			}),
		).rejects.toThrow(/absolute paths/);
	});
});

test("a resolve that matched no card still records the zero-card call", async () => {
	await harness(async (store, handler) => {
		seed(store);
		const control = captureControl();
		const result = await call(
			handler,
			"search",
			{ op: "memory.resolve", question: "量子纠缠的退相干时间", session_id: "s-1", input_id: "in-9" },
			control,
		);
		const body = result.result as { status: string; cards: unknown[] };
		expect(body.cards).toEqual([]);
		// `usage.search_hits` rejects an empty hit list, so a resolve with no card
		// must not defer it; the call row is what keeps the zero-card denominator.
		expect(control.calls.map((entry) => entry.input.op)).toEqual(["usage.search_call"]);
		expect(result.deferred).toMatchObject([{ op: "usage.search_call", kind: "maintenance", status: "enqueued" }]);
		expect(control.calls[0]!.input).toMatchObject({ op: "usage.search_call", tool: "resolve", cards: 0, card_ids: [] });
		await call(handler, "maintenance", control.calls[0]!.input);
		expect(store.searchEventTotals()).toMatchObject({ calls: 1, non_empty: 0, cards: 0 });
	});
});

test("a conflicted resolve still prints the answer the judge composed", async () => {
	const model: ModelPort = {
		complete: async () => ({
			ok: true,
			value: {
				text: JSON.stringify({
					sufficient: true,
					answer: "端口是 18080，但记忆里还写着 8080。",
					evidence_ids: ["mem-1"],
					read_uris: [],
					next_queries: [],
					conflicts: ["8080 vs 18080"],
					descend: false,
				}),
				usage: { tokens_in: 12, tokens_out: 8, cost_usd: null },
				model: "fake",
				finish_reason: "stop",
			},
		}),
	};
	await harness(
		async (store, handler) => {
			seed(store);
			const result = await call(handler, "search", {
				op: "memory.resolve",
				project_id: PROJECT,
				question: "部署 端口",
				session_id: "s-1",
				input_id: "in-10",
			});
			const body = result.result as { status: string; answer?: string | null };
			expect(body.status).toBe("conflicted");
			expect(body.answer).toBeUndefined();
			// The daemon payload carries no answer field; the rendered text is the
			// surface the extension and the CLI show, and it keeps the body.
			expect(result.text).toContain("conflicts: 8080 vs 18080");
			expect(result.text).toContain("answer (unresolved): 端口是 18080，但记忆里还写着 8080。");
		},
		{ model },
	);
});

test("a failed accounting child no longer fails the answer its parent produced", async () => {
	const directory = await mkdtemp(join(tmpdir(), "vestigio-memory-"));
	const jobs = new JobStore(join(directory, "jobs.sqlite"));
	const handler: Handler = async (job, _signal, control) => {
		if (job.kind === "maintenance") throw new Error("hits must be a non-empty array of at most 256 objects");
		const mandatory = (job.input as { mandatory_child?: boolean }).mandatory_child === true;
		await control?.defer(
			"maintenance",
			{ op: "usage.search_hits", session_id: "s-1", input_id: "in-1", hits: [] },
			{ key: "usage", ...(mandatory ? {} : { mandatory: false }) },
		);
		return { op: "memory.search", kind: "search", result: { status: "not_found", cards: [] }, text: null, deferred: [], notes: [] };
	};
	const service = new JobService(jobs, handler);
	try {
		const optional = jobs.submit(SESSION, "req-optional", "search", { op: "memory.search", query: "x" });
		const required = jobs.submit(SESSION, "req-required", "search", { op: "memory.search", query: "y", mandatory_child: true });
		service.pump();
		await expect.poll(() => jobs.get(optional.jobId)?.state, { timeout: 4_000 }).toBe("succeeded");
		await expect.poll(() => jobs.get(required.jobId)?.state, { timeout: 4_000 }).toBe("failed");

		const optionalRecord = jobs.get(optional.jobId) as { result: { children: Array<Record<string, unknown>> } };
		expect(optionalRecord).toMatchObject({ visibility: "full", resultCode: "ok" });
		expect(optionalRecord.result.children).toMatchObject([{ mandatory: false, status: "failed" }]);
		// The child's reason survives beside the answer instead of replacing it.
		expect(JSON.stringify(optionalRecord.result.children)).toContain("non-empty array");

		const requiredRecord = jobs.get(required.jobId) as { result: { children: Array<Record<string, unknown>> } };
		expect(requiredRecord).toMatchObject({ resultCode: "dependency_failed" });
		expect(requiredRecord.result.children).toMatchObject([{ mandatory: true, status: "failed" }]);
	} finally {
		service.stop();
		jobs.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("a request written in the maintenance slot is readable from the search slot", async () => {
	await harness(async (store, handler) => {
		const control = captureControl();
		const written = await call(
			handler,
			"maintenance",
			{
				op: "request.write",
				project_id: PROJECT,
				session_id: "s-1",
				intent: "remember the deployment port and how to change it",
				title: "deployment port",
				evidence: [
					{ source: sourceRef({ message_id: "m-3" }), excerpt: "the deploy script defaults to 8080" },
					{ source: sourceRef({ message_id: "m-4" }), excerpt: "changing it needs a restart" },
				],
			},
			control,
		);
		const request_id = (written.result as { request_id: string }).request_id;
		expect(written.result).toMatchObject({ status: "stored", inserted: true, request_status: "pending" });
		expect(store.countMemoryRequests()).toBe(1);

		const status = await call(handler, "search", { op: "request.status", request_id });
		expect(status.result).toMatchObject({ status: "ok", requests: [{ request_id, status: "pending" }] });
		expect(status.text).toContain(`${request_id} [pending] attempts=0 | no memory URI yet`);
		// Reading a request never writes; the maintenance write already happened above.
		expect(control.calls).toHaveLength(0);
	});
});

test("request.retract cancels a pending write and never claims it again", async () => {
	await harness(async (store, handler) => {
		const written = await call(handler, "maintenance", {
			op: "request.write",
			project_id: PROJECT,
			session_id: "s-1",
			intent: "remember the deployment port",
			title: "deployment port",
			evidence: [{ source: sourceRef({ message_id: "m-3" }), excerpt: "the deploy script defaults to 8080" }],
		});
		const request_id = (written.result as { request_id: string }).request_id;
		const result = await call(handler, "maintenance", { op: "request.retract", request_id });
		expect(result.result).toMatchObject({
			status: "retracted",
			request_id,
			requests: [{ request_id, previous_status: "pending", status: "retracted", memory_uri: null }],
			memory_uri: null,
			memory_deleted: false,
		});
		expect(result.text).toMatch(/^memory_request_retract: /);
		expect(result.text).toContain("canceled before any memory was written");
		expect(store.readMemoryRequest(request_id)?.status).toBe("retracted");
		expect(store.claimDueMemoryRequest({ now_ms: Date.parse("2030-01-01T00:00:00.000Z"), owner: "w" })).toBeNull();
		const status = await call(handler, "search", { op: "request.status", request_id });
		expect(status.result).toMatchObject({ status: "ok", requests: [{ request_id, status: "retracted" }] });
		expect(status.text).toContain(`${request_id} [retracted]`);
	});
});

test("request.retract deletes an already saved memory and reports a missing request", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const written = await call(handler, "maintenance", {
			op: "request.write",
			project_id: PROJECT,
			session_id: "s-1",
			intent: "remember the deployment port",
			title: "deployment port",
			evidence: [{ source: sourceRef({ message_id: "m-3" }), excerpt: "the deploy script defaults to 8080" }],
		});
		const request_id = (written.result as { request_id: string }).request_id;
		expect(store.claimDueMemoryRequest({ now_ms: Date.parse("2030-01-01T00:00:00.000Z"), owner: "w" })?.request_id).toBe(request_id);
		store.attachMemoryRequestTarget({ request_id, memory_uri: memory.uri, revision: 1, at: "2026-11-17T16:21:53Z" });
		store.completeMemoryRequest({
			request_id,
			outcome: "saved",
			memory_uri: memory.uri,
			revision: 1,
			navigation_status: "ready",
			at: "2026-11-17T16:21:53Z",
		});
		const result = await call(handler, "maintenance", { op: "request.retract", request_id });
		expect(result.result).toMatchObject({
			status: "retracted",
			request_id,
			requests: [{ request_id, previous_status: "saved", status: "retracted", memory_uri: memory.uri }],
			memory_uri: memory.uri,
			memory_deleted: true,
		});
		expect(result.text).toContain(`deleted ${memory.uri}`);
		expect(store.readMemory(memory.uri)).toBeNull();

		const status = await call(handler, "search", { op: "request.status", request_id });
		expect(status.result).toMatchObject({ status: "ok", requests: [{ request_id, status: "retracted" }] });

		const missing = await call(handler, "maintenance", { op: "request.retract", request_id: "req-missing" });
		expect(missing.result).toMatchObject({ status: "missing", request_id: "req-missing", requests: [], memory_deleted: false });
		expect(missing.text).toMatch(/^memory_request_retract: /);
		await expect(call(handler, "maintenance", { op: "request.retract" })).rejects.toThrow(/request_id or uri/);
	});
});

test("memory.read returns the legacy shape and defers its access write", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const control = captureControl();
		const result = await call(
			handler,
			"search",
			{ op: "memory.read", uri: memory.uri, session_id: "s-1", input_id: "in-2", project_id: PROJECT },
			control,
		);
		expect(result.text).toMatch(/^memory_read\(memory:\/\/vestigio\/mem-1\) -> resolved \| revision=1/);
		expect(control.calls.map((entry) => entry.input.op)).toEqual(["usage.memory_read"]);
		expect(control.calls[0]!.input).toMatchObject({ op: "usage.memory_read", memory_id: "mem-1", revision: 1 });
		expect(store.countUsageEvents()).toBe(0);
	});
});

test("memory.read for a missing memory defers no usage write", async () => {
	await harness(async (store, handler) => {
		const control = captureControl();
		const result = await call(
			handler,
			"search",
			{ op: "memory.read", uri: "memory://vestigio/mem-missing", session_id: "s-1", input_id: "in-missing", project_id: PROJECT },
			control,
		);
		expect((result.result as { status: string }).status).toBe("not_found");
		expect(control.calls).toEqual([]);
		expect(result.deferred).toEqual([]);
		expect(store.countUsageEvents()).toBe(0);
		expect(store.searchEventTotals().calls).toBe(0);
	});
});

test("a read after a search credits search_reads in the maintenance slot", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const searchControl = captureControl();
		await call(handler, "search", { op: "memory.search", query: "部署 端口", session_id: "s-1", input_id: "tool:search-1" }, searchControl);
		for (const entry of searchControl.calls) await call(handler, "maintenance", entry.input);

		const readControl = captureControl();
		await call(
			handler,
			"search",
			{ op: "memory.read", uri: memory.uri, session_id: "s-1", input_id: "tool:read-1", project_id: PROJECT },
			readControl,
		);
		const readChild = await call(handler, "maintenance", readControl.calls[0]!.input);
		expect(readChild.result).toMatchObject({ status: "ok", search_read_credited: 1 });
		expect(store.searchEventTotals()).toMatchObject({ calls: 1, cards: 1, read_cards: 1 });
	});
});

test("persistence and nav refuse to write without a model instead of half-writing", async () => {
	await harness(async (store, handler) => {
		const persisted = await call(handler, "maintenance", {
			op: "resolve.persist",
			request: {
				question: "how do we deploy?",
				scope: { kind: "project", project_id: PROJECT },
				answer: "run the script",
				evidence: [],
				excerpts: [],
				cards: [],
				call_index: 1,
			},
		});
		expect(persisted.result).toMatchObject({ status: "missing", reason: "model_not_configured" });
		const nav = await call(handler, "maintenance", { op: "nav.run" });
		expect(nav.result).toMatchObject({ status: "missing", reason: "model_not_configured" });
		expect(store.countMemories()).toBe(0);
	});
});

test("hotspot.plan is read-only and hotspot.commit is the write that follows it", async () => {
	await harness(async (store, handler) => {
		seed(store);
		const planned = await call(handler, "search", {
			op: "hotspot.plan",
			project_id: PROJECT,
			session_id: "s-1",
			input_id: "in-3",
			text: "改部署端口之前先看看",
		});
		const plan = planned.result as { status: string; input_id: string };
		expect(planned.text).toMatch(/^hotspot\.plan -> (injected|not_injected) /);
		expect(plan.input_id).toBe("in-3");
		expect(store.countInjectionReceipts()).toBe(0);

		const committed = await call(handler, "maintenance", {
			op: "hotspot.commit",
			project_id: PROJECT,
			session_id: "s-1",
			input_id: "in-3",
			plan,
			delivered: [],
		});
		expect(committed.text).toMatch(/^hotspot\.commit -> delivered=0\//);
	});
});

test("a detector finding becomes a publication dependency, never an inline write", async () => {
	const model: ModelPort = {
		complete: async () => ({
			ok: true,
			value: {
				text: JSON.stringify({
					findings: [
						{
							memory_id: "mem-1",
							reason: "the deployment notes changed",
							excerpt: "部署脚本的默认端口已经改了",
							evidence_ids: ["e-1"],
						},
					],
				}),
				usage: { tokens_in: 12, tokens_out: 8, cost_usd: null },
				model: "fake",
				finish_reason: "stop",
			},
		}),
	};
	await harness(
		async (store, handler) => {
			const memory = seed(store);
			const control = captureControl();
			const result = await call(
				handler,
				"detector",
				{
					op: "detector.run",
					project_id: PROJECT,
					memory_ids: [memory.memory_id],
					evidence: [
						{
							id: "e-1",
							kind: "history",
							provider: "pi",
							source_instance: "local",
							session_id: "s-1",
							timestamp: "2026-11-17T16:40:00Z",
							text: "the deployment script now defaults to 9090",
							source: sourceRef({ message_id: "m-2" }),
						},
					],
				},
				control,
			);
			expect(result.result).toMatchObject({ status: "ok", detected: 1 });
			expect(result.deferred).toMatchObject([{ op: "stale.publish", kind: "maintenance", status: "enqueued" }]);
			expect(control.calls).toHaveLength(1);
			expect(control.calls[0]!.kind).toBe("maintenance");
			expect(control.calls[0]!.input).toMatchObject({
				op: "stale.publish",
				events: [{ memory_id: "mem-1", producer: "detector", observed_revision: 1 }],
			});
			// The detector itself wrote nothing; publication is the child's job.
			expect(store.countPendingStaleEvents(memory.memory_id)).toBe(0);
		},
		{ model },
	);
});

test("admin ops archive, edit, restore and delete a memory through the maintenance slot", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const archived = await call(handler, "maintenance", { op: "admin.archive", uri: memory.uri });
		expect((archived.result as { state: string }).state).toBe("archived");
		expect(store.readMemory(memory.uri)?.state).toBe("archived");

		const body = "人工改写后的部署说明，端口改为 9090。".repeat(40);
		const edited = await call(handler, "maintenance", {
			op: "admin.edit",
			uri: memory.uri,
			expected_revision: 1,
			title: "部署端口",
			keywords: ["部署", "9090"],
			body,
			sources: [sourceRef()],
			acknowledge_event_ids: [],
		});
		expect(edited.result).toMatchObject({ status: "saved", revision: 2, state: "medium_ready" });
		expect(store.readMemory(memory.uri, 1)?.medium.body).toContain("8080");

		const restored = await call(handler, "maintenance", { op: "admin.restore", uri: memory.uri });
		expect((restored.result as { state: string }).state).toBe("medium_ready");
		expect(store.readMemory(memory.uri)?.state).toBe("medium_ready");

		const deleted = await call(handler, "maintenance", { op: "admin.delete_memory", uri: memory.uri });
		expect(deleted.result).toMatchObject({ status: "deleted", memory_deleted: true });
		expect(store.readMemory(memory.uri)).toBeNull();
	});
});

test("admin.dismiss_stale hides a pending event and admin.delete_project needs the matching confirmation", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const published = store.markStale({
			memory_id: memory.memory_id,
			observed_revision: 1,
			reason: "port moved",
			excerpt: "the port moved to 9090",
			sources: [sourceRef()],
			producer: "agent",
		});
		const dismissed = await call(handler, "maintenance", {
			op: "admin.dismiss_stale",
			uri: memory.uri,
			event_ids: [published.event.event_id],
			reason: "仍然正确的部署约束",
		});
		expect(dismissed.result).toMatchObject({ status: "dismissed", dismissed_event_ids: [published.event.event_id] });
		expect(store.countPendingStaleEvents(memory.memory_id)).toBe(0);

		await expect(
			call(handler, "maintenance", { op: "admin.delete_project", project_id: PROJECT, confirm_project_id: "other" }),
		).rejects.toThrow(/confirm_project_id/);
		expect(store.readMemory(memory.uri)).not.toBeNull();
		const removed = await call(handler, "maintenance", { op: "admin.delete_project", project_id: PROJECT, confirm_project_id: PROJECT });
		expect(removed.result).toMatchObject({ status: "deleted", project_id: PROJECT, deleted_count: 1 });
		expect(store.readMemory(memory.uri)).toBeNull();
	});
});

test("admin.overview and admin.memory answer from the read slot", async () => {
	await harness(async (store, handler) => {
		const memory = seed(store);
		const overview = await call(handler, "search", { op: "admin.overview" });
		expect(overview.result).toMatchObject({ counts: { all: 1, published: 1 } });
		const detail = await call(handler, "search", { op: "admin.memory", uri: memory.uri });
		expect(detail.result).toMatchObject({ memory: { uri: memory.uri, title: "部署脚本默认端口" } });
		const missing = await call(handler, "search", { op: "admin.memory", uri: "memory://vestigio/mem-nope" });
		expect(missing.result).toMatchObject({ status: "missing" });
	});
});
