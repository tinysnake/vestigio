import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, InputEvent, InputEventResult } from "@earendil-works/pi-coding-agent";
import type { TSchema, Static } from "typebox";
import { DaemonError, type Kind } from "@vestigio/client";
import { saveActivity } from "@vestigio/config";
import { splitMemoryUri } from "@vestigio/core";
import { resolveProjectId, resolveProjectMemorySwitch, worktreeHistoryPaths } from "@vestigio/core/project";
import { requestTitle } from "@vestigio/core/requests";
import type { TurnOutcome } from "@vestigio/core/storage";
import { ActivityPanel, clip, formatInjection, formatJobEvent, formatNotInjected, formatToolEvent, line } from "./activity.js";
import { ACTIVITY_ENV, type VestigioConfig } from "./config.js";
import { DecisionLog, hashQuery } from "./decision-log.js";
import { PiDaemon, sessionOf } from "./daemon-client.js";
import { sessionCwd } from "./state.js";
import { registerAgentRunRecorder } from "./run-log.js";
import { loadLedger, persistLedgerDelta } from "./ledger-store.js";
import { classifySaveDirective, requestedScope, resolveRequestEvidence } from "./request-consent.js";
import { evidenceFromEntries, sessionEntryText, sourceRefForEntry, stripInjectedNote } from "./session-source.js";
import { searchParameters, readParameters, resolveParameters, markStaleParameters, staleStatusParameters, writeParameters, statusParameters, retractParameters } from "./tool-parameters.js";
import { turnOutcome, TurnLog } from "./turn-log.js";
import type { CommitResult, InjectionPlan } from "@vestigio/core/hotspots";

type Result = { text: string | null; result: unknown; children?: { result: unknown }[] };
type Context = ReturnType<typeof capture>;
const STALE_JOB_HTTP_TIMEOUT_MS = 10_000;

function memoryEnabled(ctx: ExtensionContext, config: VestigioConfig): boolean {
	return resolveProjectMemorySwitch(sessionCwd(ctx), config.global_enabled).enabled;
}

function capture(ctx: ExtensionContext, config: VestigioConfig) {
	const session = ctx.sessionManager;
	const entries = session.getBranch();
	const cwd = config.project_id ?? ctx.cwd;
	const project_id = resolveProjectId(cwd);
	return {
		entries,
		session_id: sessionOf(ctx).sessionId,
		session_file: session.getSessionFile() ?? null,
		project_id,
		project_path: cwd,
		// A repository's sessions scatter over its worktrees, and the history
		// index records the directory each one ran in, not the root.
		history_paths: worktreeHistoryPaths(project_id, cwd),
		branch_ref: entries[0]?.id ?? "root",
		leaf: entries.at(-1)?.id ?? "root",
	};
}

function report(error: unknown): void {
	if (process.env.VESTIGIO_DEBUG) console.error(error);
}

export function connectPi(pi: ExtensionAPI, config: VestigioConfig, storePath: string) {
	const daemon = new PiDaemon(storePath);
	const log = new DecisionLog(config.decision_log);
	const panel = new ActivityPanel(config.activity_panel);
	const turnLog = new TurnLog({ storePath, report });
	const recorder = registerAgentRunRecorder(pi, {
		storePath, env: process.env, report, identity: (ctx) => {
			const identity = capture(ctx, config);
			return { session_id: identity.session_id, session_file: identity.session_file ?? "",
				project_id: identity.project_id, project_path: identity.project_path, branch_ref: identity.branch_ref };
		},
	});
	let currentInput: { text: string; id: string } | undefined;
	const seen = new Set<string>();
	const checkpoints = new Map<string, string>();
	const bind = (ctx: ExtensionContext) => {
		currentInput = undefined;
		seen.clear();
		panel.attach(ctx);
		daemon.bind(ctx, (event) => {
			const detail = event.result as { turnLeaf?: string; op?: string; result?: Record<string, unknown> } | null;
			if (!detail?.turnLeaf || !ctx.sessionManager.getBranch().some((entry) => entry.id === detail.turnLeaf)) return;
			panel.pushAll(ctx, formatJobEvent(String(detail.op ?? event.kind), String(event.state), detail.result));
			if (event.state === "failed" || event.state === "cancelled") {
				ctx.ui.notify(`Vestigio ${detail.op ?? event.kind}: ${event.state}`, "warning");
				return;
			}
			const repaired = Number(detail.result?.repaired ?? 0);
			const saved = Number(detail.result?.saved ?? 0) + Number(detail.result?.merged ?? 0);
			if (repaired > 0) ctx.ui.notify(`Vestigio repaired ${repaired} memory(ies)`, "info");
			if (saved > 0) ctx.ui.notify(`Vestigio processed ${saved} memory save request(s)`, "info");
		});
	};
	pi.on("session_start", (_event, ctx) => {
		panel.clear(ctx);
		bind(ctx);
	});
	pi.on("session_tree", (_event, ctx) => bind(ctx));
	pi.on("session_shutdown", () => daemon.close());

	async function input(event: InputEvent, ctx: ExtensionContext): Promise<InputEventResult> {
		const inputStarted = performance.now();
		const id = randomUUID();
		const context = capture(ctx, config);
		const base = { kind: "input", ts: new Date().toISOString(), source: event.source,
			streaming_behavior: event.streamingBehavior ?? null, session_id: context.session_id,
			branch_ref: context.branch_ref, input_id: id, project_id: context.project_id } as const;
		// One durable row per real input, delivered or not. The key is the session and
		// the input id, so a replayed turn rewrites its own row. Telemetry only: a
		// failed write is reported and never turns a delivery into a continue.
		const recordTurn = (outcome: TurnOutcome, fields: {
			reason?: string | null; matched?: number; delivered?: number;
			estimated_tokens?: number | null; block_bytes?: number | null; elapsed_ms?: number | null;
		} = {}): void => {
			turnLog.note({
				turn_key: `${context.session_id}#${id}`, project_id: context.project_id, session_id: context.session_id,
				branch_ref: context.branch_ref, input_id: id, at: base.ts, outcome,
				handler_ms: performance.now() - inputStarted, reason: fields.reason ?? null,
				matched: fields.matched ?? 0, delivered: fields.delivered ?? 0,
				estimated_tokens: fields.estimated_tokens ?? null, block_bytes: fields.block_bytes ?? null,
				elapsed_ms: fields.elapsed_ms ?? null,
			});
		};
		if (event.source === "extension" || event.text.startsWith("/")) {
			log.write({ ...base, status: "not_injected", reason: event.source === "extension" ? "extension_source" : "slash_command" });
			recorder.noteInjection("host_command");
			recordTurn(turnOutcome(null, true), { reason: event.source === "extension" ? "extension_source" : "slash_command" });
			return { action: "continue" };
		}
		if (!memoryEnabled(ctx, config)) {
			currentInput = undefined;
			log.write({ ...base, status: "not_injected", reason: "memory_disabled" });
			recorder.noteInjection("memory_disabled");
			recordTurn(turnOutcome("memory_disabled", false), { reason: "memory_disabled" });
			return { action: "continue" };
		}
		currentInput = { id, text: event.text };
		const ledger = loadLedger(ctx.sessionManager);
		try {
			const response = await daemon.run(ctx, "maintenance", `input:${id}`, {
				op: "session.input", project_id: context.project_id, session_id: context.session_id, input_id: id,
				branch_ref: context.branch_ref, source: event.source, text: event.text,
				delivered: ledger.ids(), freshness_sigs: Object.fromEntries(ledger.ids().map((id) => [id, ledger.freshnessSig(id)])),
				budget_bytes: config.budget_bytes, max_memories: config.max_memories, min_score: config.min_score,
				capacity: config.pool_capacity, timeout_ms: config.timeout_ms,
			}) as Result;
			const result = response.result as { action: "transform" | "continue"; text?: string; reason?: string;
				commit?: CommitResult; plan?: InjectionPlan };
			const delta = result.commit?.delta;
			if (delta) {
				persistLedgerDelta(pi, delta);
				for (const memoryId of delta.memory_ids) seen.add(memoryId);
			}
			const text = result.action === "transform" ? result.text : undefined;
			const plan = result.plan;
			const delivered = text === undefined ? [] : plan?.injected ?? [];
			log.write({ ...base, status: text === undefined ? "not_injected" : "injected", reason: result.reason ?? null,
				query_hash: hashQuery(event.text), query_chars: Array.from(event.text).length,
				injected: delivered.length, memory_ids: delivered.map((match) => match.memory_id),
				stale_ids: delivered.filter((match) => match.freshness.is_stale).map((match) => match.memory_id),
				...(plan === undefined ? {} : {
					matched: plan.matched.length, matched_ids: plan.matched.map((match) => match.memory_id), elapsed_ms: plan.elapsed_ms,
				}),
				...(text === undefined || plan === undefined ? {} : {
					block_bytes: plan.budget.used_bytes, estimated_tokens: plan.budget.estimated_tokens,
				}),
			});
			recorder.noteInjection(text === undefined ? (result.reason ?? "no_match") : "delivered", {
				injected: delivered.length, matched: plan?.matched.length ?? 0,
				stale: delivered.filter((match) => match.freshness.is_stale).length,
			});
			recordTurn(text === undefined ? turnOutcome(result.reason ?? null, false) : "delivered", {
				reason: text === undefined ? (result.reason ?? null) : null,
				matched: plan?.matched.length ?? 0, delivered: delivered.length,
				estimated_tokens: plan?.budget.estimated_tokens ?? null, block_bytes: plan?.budget.used_bytes ?? null,
				elapsed_ms: plan?.elapsed_ms ?? null,
			});
			if (text === undefined) {
				const skipped = formatNotInjected(result.reason ?? null);
				if (skipped !== null) panel.push(ctx, skipped);
			} else if (plan !== undefined) {
				panel.pushAll(ctx, formatInjection(plan));
			}
			return text === undefined ? { action: "continue" } : { action: "transform", text };
		} catch (error) {
			log.write({ ...base, status: "not_injected", reason: "store_error", error: String(error) });
			recorder.noteInjection("store_error");
			recordTurn(turnOutcome("store_error", false), { reason: "store_error" });
			panel.push(ctx, line("error", "injection failed · memory store unavailable"));
			report(error);
			return { action: "continue" };
		}
	}
	pi.on("input", input);

	pi.on("agent_end", async (_event, ctx) => {
		if (!memoryEnabled(ctx, config)) return;
		const context = capture(ctx, config);
		const key = `${context.session_id}:${context.branch_ref}`;
		const memoryIds = [...seen];
		const last = checkpoints.get(key);
		const lastIndex = context.entries.findIndex((entry) => entry.id === last);
		const fresh = new Set(context.entries.slice(lastIndex + 1).map((entry) => entry.id));
		const evidence = evidenceFromEntries(context.entries, context, 48).map((row) => ({
			id: row.entry_id, kind: row.kind, provider: row.source_ref.provider, source_instance: row.source_ref.source_instance,
			session_id: row.source_ref.session_id, timestamp: row.source_ref.timestamp, text: row.excerpt,
			source: row.source_ref, is_new: fresh.has(row.entry_id),
		}));
		currentInput = undefined;
		try {
			if (evidence.some((row) => row.is_new)) {
				await daemon.submit(ctx, "detector", `detector:${context.leaf}`, {
					op: "detector.run", project_id: context.project_id, session_id: context.session_id,
					branch_ref: context.branch_ref, turn_leaf: context.leaf, evidence, memory_ids: memoryIds,
				});
				checkpoints.set(key, context.leaf);
			}
			await daemon.submit(ctx, "maintenance", `maintenance:${context.leaf}`, {
				op: "repair.memories", project_id: context.project_id, turn_leaf: context.leaf, memory_ids: memoryIds,
			});
			await daemon.submit(ctx, "maintenance", `requests:${context.leaf}`, { op: "request.process", project_id: context.project_id, turn_leaf: context.leaf });
		} catch (error) {
			report(error);
		}
	});

	function tool<T extends TSchema>(name: string, description: string, parameters: T, kind: Kind,
		makeInput: (params: Static<T>, context: Context) => Record<string, unknown>) {
		pi.registerTool({ name, label: name, description, parameters, async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (!memoryEnabled(ctx, config)) {
				return {
					content: [{ type: "text", text: `${name}: Vestigio memory is disabled for this project.` }],
					details: { status: "disabled" },
				};
			}
			try {
				const context = capture(ctx, config);
				const payload = makeInput(params, context);
				const inputId = currentInput?.id;
				const result = await daemon.run(ctx, kind, `tool:${toolCallId}`, {
					project_id: context.project_id, project_path: context.project_path,
					history_paths: context.history_paths,
					session_id: context.session_id, input_id: inputId, ...payload,
				}, signal) as Result;
				const uri = typeof payload.uri === "string" ? splitMemoryUri(payload.uri) : null;
				if (uri?.memoryId) seen.add(uri.memoryId);
				if (payload.op === "memory.read") {
					const detail = result.result as { status: string };
					log.write({ ts: new Date().toISOString(), kind: "tool_read", status: detail.status,
						session_id: context.session_id, branch_ref: context.branch_ref, input_id: inputId ?? null, project_id: context.project_id,
						memory_ids: detail.status === "resolved" && uri !== null ? [uri.memoryId] : [],
					});
				}
				if (payload.op === "memory.search" || payload.op === "memory.resolve") {
					const search = payload.op === "memory.search";
					const query = (search ? payload.query : payload.question) as string;
					const detail = result.result as {
						status: string;
						cards: { memory_id: string }[];
						recovery?: { status: string; model_calls: number; cost_usd: number | null; elapsed_ms: number };
						measured?: { model_calls?: number; cost_usd?: number | null };
					};
					log.write({ ts: new Date().toISOString(), kind: search ? "tool_search" : "tool_resolve", status: detail.status,
						session_id: context.session_id, branch_ref: context.branch_ref, input_id: inputId ?? null, project_id: context.project_id,
						memory_ids: detail.cards.map((card) => card.memory_id), query_hash: hashQuery(query), query_chars: Array.from(query).length,
						...(detail.recovery === undefined ? {} : { recovery: detail.recovery }),
						model_calls: detail.recovery?.model_calls ?? detail.measured?.model_calls ?? 0,
						model_cost_usd: detail.recovery?.cost_usd ?? detail.measured?.cost_usd ?? null,
					});
				}
				panel.pushAll(ctx, formatToolEvent(String(payload["op"]), payload, result.result));
				return { content: [{ type: "text", text: result.text ?? JSON.stringify(result.result) }], details: result.result };
			} catch (error) {
				panel.push(ctx, line("error", `${name} failed · ${clip(error instanceof Error ? error.message : String(error), 48)}`));
				return { content: [{ type: "text", text: `${name}: ${error instanceof Error ? error.message : String(error)}` }], details: { status: "unavailable" } };
			}
		} });
	}
	tool("memory_search", "Search what you already know about this project and this machine: recorded memories plus, by default, the indexed past sessions. Use it before answering a recall question (a host, an account, a port, a config value, a past decision or fix) and before grepping files or session logs. If literal search is empty, a configured model checks rewritten and ranked partial matches against the current question.", searchParameters, "search", (params) => ({
		op: "memory.search", ...params, include_history: params.include_history !== false, question: currentInput?.text.trim().slice(0, 8192) || params.query,
	}));
	tool("memory_read", "Read a memory and its freshness evidence.", readParameters, "search", (params) => ({ op: "memory.read", ...params }));
	tool("memory_resolve", "Answer a recall question from the layered memory: recorded memories first, then the raw session history. Use it when one memory_search was not enough. Budgeted and model-backed.", resolveParameters, "search", (params, context) => ({ op: "memory.resolve", context_handle: context.branch_ref, ...params }));
	tool("memory_request_status", "Read whether a memory request is pending, saved, merged, failed, rejected, or retracted, with its URI and revision when available.", statusParameters, "search", (params) => ({ op: "request.status", ...params }));
	tool("memory_request_retract", "Retract or delete a memory written by an agent when the operator asks to undo, retract or delete it. Pass the request_id or the memory uri; a pending request is canceled before save, and an already saved memory is deleted. Then tell the operator what happened.", retractParameters, "maintenance", (params) => {
		if (params.request_id === undefined && params.uri === undefined) throw new Error("Provide request_id or uri to retract");
		return { op: "request.retract", ...params };
	});
	tool("memory_request_write", "Queue a durable memory on request or for new project guidance that changes a future action. Skip temporary settings, reused rules, and opt-outs. Cite the user's own words or entry IDs. Afterward, tell the user what you submitted and its status.", writeParameters, "maintenance", (params, context) => {
		const directive = classifySaveDirective(currentInput?.text ?? "");
		if (directive.kind === "negated" || directive.kind === "temporary") throw new Error("The operator declined or the preference is temporary");
		const resolved = resolveRequestEvidence({ entries: context.entries, context, ids: params.source_message_ids ?? [], quotes: params.quotes ?? [] });
		if (!resolved.ok) throw new Error(`Rejected evidence: ${resolved.reason}`);
		const intent = params.intent.replace(/\s+/gu, " ").trim();
		return { op: "request.write", intent, title: requestTitle(intent), evidence: resolved.evidence, branch_ref: context.branch_ref,
			scope: requestedScope({ requested: params.scope, directive, project_id: context.project_id }) };
	});
	pi.registerTool({
		name: "memory_mark_stale", label: "memory_mark_stale",
		description: "Queue a stale mark for a specific effective change backed by evidence on the active branch. Returns a job_id after durable acceptance. Use memory_mark_stale_status to confirm publication or inspect a rejection.",
		parameters: markStaleParameters,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			if (!memoryEnabled(ctx, config)) return staleToolResult({ status: "disabled" });
			const requestId = `tool:${toolCallId}`;
			let input: ReturnType<typeof staleInput>;
			try {
				input = staleInput(params, capture(ctx, config));
			} catch (error) {
				return staleToolResult({ status: "rejected", error: error instanceof Error ? error.message : String(error) });
			}
			if (signal?.aborted) return staleToolResult({ status: "cancelled" });
			try {
				const timeout = AbortSignal.timeout(STALE_JOB_HTTP_TIMEOUT_MS);
				const submission = signal ? AbortSignal.any([signal, timeout]) : timeout;
				const accepted = await daemon.submit(ctx, "maintenance", requestId, input, submission);
				seen.add(input.events[0].memory_id);
				return staleToolResult({ status: "submitted", job_id: accepted.jobId, request_id: requestId, deduplicated: accepted.deduplicated === true });
			} catch (error) {
				const rejected = error instanceof DaemonError && error.status >= 400 && error.status < 500;
				return staleToolResult({ status: rejected ? "rejected" : "submission_unknown", request_id: requestId,
					error: error instanceof Error ? error.message : String(error) });
			}
		},
	});
	pi.registerTool({
		name: "memory_mark_stale_status", label: "memory_mark_stale_status",
		description: "Look up a stale mark in this session by job_id, or by request_id when submission could not be confirmed. Shows progress, publication, duplicate events, guard rejection reasons, and failures.",
		parameters: staleStatusParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!memoryEnabled(ctx, config)) return staleToolResult({ status: "disabled" });
			const lookup = params.job_id !== undefined ? { job_id: params.job_id } :
				params.request_id !== undefined ? { request_id: params.request_id } : null;
			if (lookup === null) return staleToolResult({ status: "rejected", error: "Provide job_id or request_id" });
			try {
				const timeout = AbortSignal.timeout(STALE_JOB_HTTP_TIMEOUT_MS);
				return staleToolResult(await daemon.staleStatus(ctx, lookup, signal ? AbortSignal.any([signal, timeout]) : timeout));
			} catch (error) {
				return staleToolResult({ status: signal?.aborted ? "cancelled" : "unavailable", error: error instanceof Error ? error.message : String(error) });
			}
		},
	});
	pi.registerCommand("vestigio-log", {
		description: "Memory activity panel: on shows it, off hides it, clear empties it",
		handler: async (args: string, ctx: ExtensionContext) => {
			const action = args.trim().toLowerCase();
			if (action === "off" || action === "on") {
				const enabled = action === "on";
				panel.setEnabled(enabled, ctx);
				ctx.ui.notify(`Memory activity panel ${enabled ? "shown" : "hidden"}${persistenceNote(enabled)}`, "info");
				return;
			}
			if (action === "" || action === "clear") {
				panel.clear(ctx);
				ctx.ui.notify("Memory activity panel cleared", "info");
				return;
			}
			ctx.ui.notify("Usage: /vestigio-log on | off | clear", "warning");
		},
	});
}

function staleInput(params: Static<typeof markStaleParameters>, context: Context) {
	const uri = splitMemoryUri(params.uri);
	const ids = new Set(params.source_message_ids);
	const evidence = context.entries.flatMap((entry) => {
		if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "toolResult")) return [];
		const text = sessionEntryText(entry);
		return text === null ? [] : [{ entry, text: stripInjectedNote(text) }];
	});
	const cited = ids.size ? evidence.filter(({ entry }) => ids.has(entry.id)) :
		evidence.filter(({ text }) => text.includes(params.excerpt)).slice(-1);
	if (ids.size && cited.length !== ids.size) throw new Error("Cite user or tool-result entries with text on the active branch");
	if (!params.excerpt.trim() || !cited.some(({ text }) => text.includes(params.excerpt))) {
		throw new Error("The excerpt must appear verbatim in the cited evidence");
	}
	const sources = cited.flatMap(({ entry }) => sourceRefForEntry(entry, context) ?? []);
	return {
		op: "stale.publish", project_id: context.project_id, turn_leaf: cited.at(-1)?.entry.id,
		events: [{ memory_id: uri.memoryId, uri: params.uri, observed_revision: params.observed_revision,
			reason: params.reason, excerpt: params.excerpt, sources, producer: "agent", branch_ref: context.branch_ref }] as const,
	};
}

function staleToolResult<T extends object>(details: T) {
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

/**
 * The panel's state lives in `logging.activity`, so a toggle outlives the
 * session. An explicit `VESTIGIO_ACTIVITY` outranks the file, so writing then
 * would promise a change the next start would not honour.
 */
function persistenceNote(next: boolean): string {
	const override = process.env[ACTIVITY_ENV];
	if (override !== undefined && override.trim().length > 0) {
		return ", this session only (VESTIGIO_ACTIVITY takes priority)";
	}
	const saved = saveActivity(next);
	if (saved.status === "saved") return ", saved to config";
	if (saved.status === "no_file") return ", this session only (no config file)";
	return `, effective this session (config write failed: ${clip(saved.message, 60)})`;
}
