/**
 * Exercise explicit and proactive memory writes, background publication,
 * merging a seeded topic, and refusal of negated or temporary requests.
 * The mock provider and SQLite store are isolated from the operator's data.
 */

import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { openStore } from "@vestigio/core/storage";

const DIRECT = "记住：项目统一使用 pnpm，部署脚本默认端口改为 18080";
const CONTEXT = "发布前必须跑完全量测试。";
const OVERLAP = "记住：部署脚本默认端口保持 18080";
const OVERLAP_QUOTE = "部署脚本默认端口改为 18080";
const PROACTIVE_INTENT = "发布前必须运行全量测试";
const PROACTIVE_NOTICE = "已提交到项目记忆，后台保存中：发布前必须运行全量测试。";

function mediumBody(ids, topic) {
	let text = `${topic}。`;
	for (const id of ids) text += ` [来源:${id}]`;
	while ([...text].filter((character) => !/\s/u.test(character)).length < 600) {
		text += "这条约定来自操作者提供的证据，后续遇到同类工作时按此执行。";
	}
	return text;
}

function assistantText(events) {
	let streamed = "";
	let final = "";
	for (const event of events) {
		if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
			streamed += event.assistantMessageEvent.delta ?? "";
		} else if (event.type === "message_end" && event.message?.role === "assistant") {
			const content = event.message.content;
			final = Array.isArray(content)
				? content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("")
				: typeof content === "string"
					? content
					: final;
		}
	}
	return final.length > 0 ? final : streamed;
}

function systemOf(body) {
	return (body?.messages ?? [])
		.filter((message) => message.role === "system")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: (message.content ?? []).filter((part) => part?.type === "text").map((part) => part.text ?? "").join(""),
		)
		.join("\n");
}

export async function scenarioRequest({ mock, spawnPi, check, storePath, port }) {
	const env = {
		VESTIGIO_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
		VESTIGIO_MODEL_ID: "mock-1",
		VESTIGIO_MODEL_API_KEY: "mock",
	};
	const inspect = (fn) => {
		const store = openStore({ path: storePath });
		try {
			return fn(store);
		} finally {
			store.close();
		}
	};
	// The daemon owns the write. The old 5 s window read the row mid-flight under
	// CI load, so wait long enough for the compose and publish jobs to finish.
	// The predicate must also identify the row this step is waiting for: an
	// earlier request that already reached the target status would satisfy a
	// status-only predicate and return before the new row is claimed.
	const waitForRequest = async (predicate) => {
		const end = Date.now() + 30_000;
		while (!inspect((store) => store.listMemoryRequests().some(predicate)) && Date.now() < end) await delay(25);
	};

	let phase = "context";
	let step = 0;
	const toolCall = (name, args) => ({
		content: null,
		tool_calls: [
			{
				index: 0,
				id: `request-${phase}-${step++}`,
				type: "function",
				function: { name, arguments: JSON.stringify(args) },
			},
		],
	});
	const requestTool = (args) => toolCall("memory_request_write", args);

	mock.setResponder((body) => {
		const system = systemOf(body);
		const prompt = (body?.messages ?? [])
			.filter((message) => message.role === "user")
			.map((message) => message.content)
			.join("\n");
		if (!body?.stream) {
			if (system.includes("You decide whether a stored memory")) {
				return { content: '{"findings":[]}' };
			}
			if (system.includes("Decide whether the candidates")) {
				return {
					content: JSON.stringify({
						sufficient: false,
						answer: "没有新的可读摘要。",
						evidence_ids: [],
						read_uris: [],
						next_queries: [],
						conflicts: [],
						descend: false,
					}),
				};
			}
			if (system.includes("You write a navigation summary")) {
				return { content: JSON.stringify({ nav: "项目约定：使用 pnpm，部署脚本默认端口 18080。" }) };
			}
			// Fallback: the compose step. It must quote the evidence ids it was given.
			const ids = [...prompt.matchAll(/^- id=(\S+)/gmu)].map((match) => match[1]).filter(Boolean);
			const aboutPort = prompt.includes("端口") || prompt.includes("18080");
			return {
				content: JSON.stringify({
					body: mediumBody(ids, aboutPort ? "项目统一使用 pnpm，部署脚本默认端口为 18080，不改为 npm" : "发布前必须运行完整测试后继续"),
				}),
			};
		}
		if (step > 0) return { content: phase === "proactive" ? PROACTIVE_NOTICE : "OK" };
		if (phase === "direct") {
			return requestTool({ intent: "项目统一使用 pnpm，部署脚本默认端口改为 18080" });
		}
		if (phase === "overlap") {
			return requestTool({ intent: "部署脚本默认端口保持 18080", quotes: [OVERLAP_QUOTE] });
		}
		if (phase === "proactive") {
			return requestTool({ intent: PROACTIVE_INTENT, quotes: [CONTEXT] });
		}
		if (phase === "decline") {
			return requestTool({ intent: "部署前先暂停队列" });
		}
		if (phase === "temporary") {
			return requestTool({ intent: "发布脚本可以跳过测试直接上线" });
		}
		return { content: "OK" };
	});

	const client = spawnPi({ name: "request", env });
	const uiRequests = [];
	const ask = async (message, nextPhase) => {
		phase = nextPhase;
		step = 0;
		const from = client.client.events.length;
		const wireFrom = mock.requests.length;
		await client.client.prompt(message, `request-${nextPhase}`);
		return { events: client.client.events.slice(from), wire: mock.requests.slice(wireFrom) };
	};
	const toolResultText = (events) =>
		JSON.stringify(events.filter((event) => event.type === "tool_execution_end"));

	try {
		const direct = await ask(DIRECT, "direct");
		await waitForRequest((row) => (row.status === "saved" || row.status === "merged") && row.navigation_status === "ready");
		const first = inspect((store) => ({ requests: store.listMemoryRequests() }));
		check("request: a self-contained direct command is queued without a dialog", first.requests.length === 1, JSON.stringify(first.requests));
		check("request: the direct turn invokes the write tool", toolResultText(direct.events).includes("memory_request_write"));
		check("request: the direct request folds into the seeded subject", first.requests[0]?.status === "merged" && first.requests[0]?.revision === 2 && first.requests[0]?.memory_uri === "memory://vestigio/mem-deploy-port", JSON.stringify(first.requests[0]));
		const memoryUri = first.requests[0]?.memory_uri;
		check("request: the saved request names its URI", typeof memoryUri === "string" && memoryUri.startsWith("memory://"));
		const memory = inspect((store) => (memoryUri === null ? null : store.readMemory(memoryUri)));
		check("request: the memory publishes with navigation", memory?.state === "published" && memory?.nav?.text?.includes("pnpm"), `${memory?.state} ${JSON.stringify(memory?.nav)}`);

		const approvedSource = first.requests[0]?.evidence[0]?.source;
		const staleSource = {
			provider: approvedSource?.provider ?? "pi/session",
			source_instance: approvedSource?.source_instance ?? "harness",
			session_id: approvedSource?.session_id ?? "request-session",
			message_id: "harness-port-change",
			parent_message_id: null,
			project_id: approvedSource?.project_id ?? "",
			timestamp: new Date().toISOString(),
			content_hash: createHash("sha256").update("端口改为 18080").digest("hex"),
			locator: null,
		};
		inspect((store) => {
			const target = store.readMemory(memoryUri);
			store.markStale({
				memory_id: target.memory_id,
				observed_revision: target.revision,
				reason: "部署脚本默认端口改为 18080",
				excerpt: "端口改为 18080",
				sources: [staleSource],
				producer: "detector",
			});
		});

		await ask(OVERLAP, "overlap");
		// Wait on the overlap request itself. The direct request above is already
		// merged, so `row.status === "merged"` alone is satisfied before the
		// overlap row is even claimed.
		await waitForRequest((row) => row.intent.includes("保持") && row.status === "merged");
		const merged = inspect((store) => {
			const memory = store.readMemory(memoryUri);
			return {
				requests: store.listMemoryRequests(),
				memory,
				pending: memory === null ? [] : store.listPendingStaleEvents(memory.memory_id),
			};
		});
		check("request: an overlapping approved request reuses the same topic", merged.memory?.revision === 3, `r${merged.memory?.revision}`);
		check("request: one revision absorbs the request and the pending change", merged.memory?.revision === 3 && merged.pending.length === 0, `${merged.pending.length} pending`);
		const overlapRequest = merged.requests.find((row) => row.intent.includes("保持"));
		check("request: the overlap is reported as merged", overlapRequest?.status === "merged" && overlapRequest?.revision === 3 && overlapRequest?.memory_uri === memoryUri, JSON.stringify(overlapRequest));

		const proactive = await ask(CONTEXT, "proactive");
		check("request: the prompt asks for a save notice", proactive.wire.some((entry) => systemOf(entry.body).includes("tell the operator in your reply what you submitted to memory")), proactive.wire.length + " wire");
		check("request: the proactive turn invokes the write tool", toolResultText(proactive.events).includes("memory_request_write"));
		check("request: the proactive reply tells the operator what was queued", assistantText(proactive.events).includes(PROACTIVE_NOTICE), assistantText(proactive.events));
		await waitForRequest((row) => row.intent === PROACTIVE_INTENT && row.status === "saved");
		const saved = inspect((store) => store.listMemoryRequests().find((row) => row.intent === PROACTIVE_INTENT));
		check("request: the proactive write publishes one memory without a second user turn", saved?.status === "saved" && saved.memory_uri?.startsWith("memory://"), JSON.stringify(saved));

		const beforeDecline = inspect((store) => store.listMemoryRequests().length);
		const decline = await ask("不要记住这个：部署前先暂停队列。", "decline");
		check("request: an explicit refusal rejects the write tool", toolResultText(decline.events).includes("The operator declined or the preference is temporary"));
		check("request: an explicit refusal leaves no request", inspect((store) => store.listMemoryRequests().length) === beforeDecline);

		// A session-only preference is refused even when the agent calls the tool.
		await ask("这次先记住：发布脚本可以跳过测试，直接上线", "temporary");
		const afterTemporary = inspect((store) => store.listMemoryRequests());
		check("request: a session-only preference is not queued", !afterTemporary.some((row) => row.intent.includes("跳过测试")), `${afterTemporary.length} requests`);
		check("request: a session-only preference writes no memory", afterTemporary.every((row) => !row.intent.includes("跳过测试")));

		for (const event of client.client.events) {
			if (event.type === "extension_ui_request") uiRequests.push(event);
		}
		const dialogs = uiRequests.filter((event) => ["select", "confirm", "input", "editor"].includes(event.method));
		check("request: no confirm dialog was ever opened", dialogs.length === 0, JSON.stringify(dialogs));
		check("request: pi displays a background save notification", uiRequests.some((event) => event.method === "notify" && event.message.includes("memory save request")));

		const statusText = toolResultText(client.client.events);
		check("request: the write tool reports the accepted request id", statusText.includes("req-"), statusText.slice(-300));
	} finally {
		check("request: pi exits cleanly", (await client.client.close()) === 0);
		mock.setResponder(null);
	}
}
