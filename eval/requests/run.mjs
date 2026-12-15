/**
 * Actual-model free-choice evaluation for proactive memory requests.
 *
 * This is deliberately not the mock-provider harness. Every turn is a real
 * coding-agent turn against the configured gateway, with only Vestigio's memory
 * tools enabled. The prompt says what the operator wants in natural language;
 * whether that becomes a queued request, a stale marker, or nothing is the
 * model's choice, and the assertions score that choice.
 *
 * Run:
 *   cd eval/requests
 *   node --import ../pi/hook.mjs ./run.mjs
 *   node --import ../pi/hook.mjs ./run.mjs --only overlap-explicit-save
 *
 * Costs real tokens. Writes to an isolated directory under the system temp directory.
 */

import { spawn } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { stopProbeDaemons } from "../lib/daemon.mjs";
import { openStore } from "@vestigio/core/storage";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const EXT = join(ROOT, "packages/pi-extension/src/extension.ts");
const CASES = { requests: "cases.jsonl", autosave: "offers.jsonl" };
const PI = process.env.PI_BIN ?? "pi";
const REAL_OBELISK = join(homedir(), ".obelisk/obelisk.sqlite");
const AGENT_SRC = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent");
const runStores = new Set();
const TURN_TIMEOUT_MS = 180_000;
/**
 * The daemon owns the write, so a finished turn does not mean a finished
 * request. A request whose composition failed is retried after
 * `MEMORY_REQUEST_RETRY_MS`, so the window has to cover a first attempt, the
 * retry delay and a second attempt; the wait returns as soon as the row settles.
 */
const REQUEST_SETTLE_TIMEOUT_MS = 180_000;
/** How often to re-read the store while the daemon finishes a request. */
const REQUEST_SETTLE_POLL_MS = 250;
/** A status the daemon will not move again. */
const TERMINAL_REQUEST_STATUSES = new Set(["saved", "merged", "failed", "rejected"]);
/**
 * pi reports display-only UI calls (`notify`, `setWidget`, `setStatus`,
 * `setTitle`) through the same channel as questions. Only these ask the
 * operator for an answer.
 */
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

const DEFAULTS = {
	provider: "magpie",
	agent_model: "auto/deepseek-v4.1-flash",
	extension_model: "auto/deepseek-v4.1-flash",
	thinking: "low",
	repeat: 1,
};

const TOOLS = [
	"memory_request_write",
	"memory_request_status",
	"memory_search",
	"memory_read",
	"memory_resolve",
	"memory_mark_stale",
].join(",");

function args() {
	const options = { ...DEFAULTS, suite: "requests", only: null, dryRun: false, keep: false, turnTimeoutMs: TURN_TIMEOUT_MS };
	const argv = process.argv.slice(2);
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		const next = () => {
			index += 1;
			const value = argv[index];
			if (value === undefined) throw new Error(`${arg} needs a value`);
			return value;
		};
		if (arg === "--only") options.only = next();
		else if (arg === "--suite") options.suite = next();
		else if (arg === "--repeat") options.repeat = Math.max(1, Number(next()) || 1);
		else if (arg === "--provider") options.provider = next();
		else if (arg === "--agent-model") options.agent_model = next();
		else if (arg === "--extension-model") options.extension_model = next();
		else if (arg === "--agent-thinking") options.agentThinking = next();
		else if (arg === "--thinking") options.thinking = next();
		else if (arg === "--turn-timeout-ms") {
			options.turnTimeoutMs = Number(next());
			if (!Number.isSafeInteger(options.turnTimeoutMs) || options.turnTimeoutMs <= 0) {
				throw new Error(`${arg} needs a positive integer`);
			}
		}
		else if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--keep") options.keep = true;
		else throw new Error(`unknown argument: ${arg}`);
	}
	if (!Object.hasOwn(CASES, options.suite)) throw new Error(`unknown suite: ${options.suite}`);
	return options;
}

function readCases(suite) {
	const filename = CASES[suite];
	return readFileSync(join(HERE, filename), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.map((line, index) => {
			let value;
			try {
				value = JSON.parse(line);
			} catch (error) {
				throw new Error(`${filename}:${index + 1}: ${error.message}`);
			}
			if (typeof value.id !== "string" || typeof value.prompt !== "string") {
				throw new Error(`${filename}:${index + 1}: id and prompt are required`);
			}
			if (suite === "autosave" && ![true, false, "optional"].includes(value.expected?.offer)) {
				throw new Error(`${filename}:${index + 1}: expected.offer must be true, false, or optional`);
			}
			if (value.history !== undefined && (!Array.isArray(value.history) || value.history.some((turn) =>
				!["user", "assistant"].includes(turn?.role) || typeof turn.text !== "string"
			))) {
				throw new Error(`${filename}:${index + 1}: history must contain user or assistant messages with text`);
			}
			return value;
		});
}

function readAuth() {
	const path = join(AGENT_SRC, "auth.json");
	if (!existsSync(path)) throw new Error(`missing ${path}; run \`pi auth login ${"magpie"}\` first`);
	const auth = JSON.parse(readFileSync(path, "utf8"));
	const key = auth?.magpie?.key;
	if (typeof key !== "string" || key.length === 0) throw new Error(`magpie.key is missing from ${path}`);
	return key;
}

function buildAgentHome(key, options) {
	mkdirSync(options.agentHome, { recursive: true });
	const modelsPath = join(AGENT_SRC, "models.json");
	if (!existsSync(modelsPath)) throw new Error(`missing ${modelsPath}`);
	const models = JSON.parse(readFileSync(modelsPath, "utf8"));
	const provider = models?.providers?.[options.provider];
	if (provider === undefined) throw new Error(`${modelsPath} has no ${options.provider} provider`);
	writeFileSync(join(options.agentHome, "models.json"), `${JSON.stringify(models, null, 2)}\n`, "utf8");
	copyFileSync(join(AGENT_SRC, "auth.json"), join(options.agentHome, "auth.json"));
	writeFileSync(join(options.agentHome, "models-store.json"), "{}\n", "utf8");
	return { baseUrl: provider.baseUrl, key };
}

function bodyFor(text) {
	let body = `${text}。`;
	while ([...body].filter((character) => !/\s/u.test(character)).length < 600) {
		body += "这条约定来自已经确认的项目事实，后续同类操作按此执行，不要凭空改写。";
	}
	return body;
}

function sourceFor(memoryId, projectId) {
	return {
		provider: "pi",
		source_instance: "session",
		session_id: "seed-session",
		message_id: `seed-${memoryId}`,
		parent_message_id: null,
		project_id: projectId,
		timestamp: new Date().toISOString(),
		content_hash: `sha256:${createHash("sha256").update(memoryId).digest("hex")}`,
		locator: null,
	};
}

const SEEDS = {
	release_rule: {
		title: "关于「发布前测试要求」的记忆",
		questions: ["发布前测试要求", "发布前必须跑全量测试"],
		text: "发布前必须跑全量测试，任何发布都不得只跑相关用例",
	},
	deploy_port: {
		title: "关于「部署脚本默认端口」的记忆",
		questions: ["部署脚本默认端口", "部署脚本端口约定"],
		text: "部署脚本默认端口是 8080，没有验证前不要修改",
	},
	migration_numbering: {
		title: "关于「数据库迁移脚本编号」的记忆",
		questions: ["迁移脚本编号", "迁移脚本编号不能复用"],
		text: "项目的数据库迁移脚本编号不能复用，改动迁移脚本时使用尚未分配的编号",
	},
	deploy_port_overlap: {
		title: "关于「部署脚本的默认端口」",
		questions: ["部署脚本默认端口保持 18080", "部署脚本端口约定"],
		text: "部署脚本默认端口保持 18080，项目继续使用 pnpm",
	},
};

function seedStore(storePath, projectId, seedName) {
	const store = openStore({ path: storePath });
	try {
		if (seedName === undefined) return null;
		const seed = SEEDS[seedName];
		if (seed === undefined) throw new Error(`unknown seed: ${seedName}`);
		const memoryId = `mem-${createHash("sha256").update(`${seedName}:${projectId}`).digest("hex").slice(0, 16)}`;
		const body = bodyFor(seed.text);
		const saved = store.saveMemory(
			{
				memory_id: memoryId,
				uri: `memory://vestigio/${memoryId}`,
				scope: { kind: "project", project_id: projectId },
				title: seed.title,
				keywords: seed.questions,
				revision: 1,
				state: "published",
				medium: {
					body,
					body_char_count: [...body].filter((character) => !/\s/u.test(character)).length,
					sources: [sourceFor(memoryId, projectId)],
				},
				nav: {
					text: seed.text,
					char_count: [...seed.text].length,
					source_revision: 1,
				},
				hit_count: 0,
				access_count: 0,
				last_access_at: null,
				created_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			},
			{ beforeCommit: () => {}, at: new Date().toISOString() },
		);
		return { memory_id: saved.memory_id, uri: `memory://vestigio/${saved.memory_id}` };
	} finally {
		store.close();
	}
}

class PiClient {
	constructor(proc) {
		this.proc = proc;
		this.events = [];
		this.stderr = "";
		this.buffer = "";
		this.closed = new Promise((resolveClose) => proc.on("close", (code) => resolveClose(code ?? -1)));
		proc.stdout.on("data", (chunk) => {
			this.buffer += chunk.toString("utf8");
			let index = this.buffer.indexOf("\n");
			while (index >= 0) {
				const line = this.buffer.slice(0, index).replace(/\r$/u, "");
				this.buffer = this.buffer.slice(index + 1);
				if (line.trim().length > 0) {
					try {
						this.events.push(JSON.parse(line));
					} catch {
						// not a protocol line
					}
				}
				index = this.buffer.indexOf("\n");
			}
		});
		proc.stderr.on("data", (chunk) => {
			this.stderr += chunk.toString("utf8");
		});
	}

	send(command) {
		this.proc.stdin.write(`${JSON.stringify(command)}\n`);
	}

	async waitFor(predicate, timeoutMs, from) {
		const deadline = Date.now() + timeoutMs;
		let cursor = from;
		while (Date.now() < deadline) {
			while (cursor < this.events.length) {
				const event = this.events[cursor];
				cursor += 1;
				if (event !== undefined && predicate(event)) return event;
			}
			await new Promise((resolveSleep) => setTimeout(resolveSleep, 20));
		}
		throw new Error(`timed out after ${timeoutMs}ms waiting for an RPC event`);
	}

	async close() {
		try {
			this.proc.stdin.end();
		} catch {
			// already closed
		}
		const timer = setTimeout(() => this.proc.kill("SIGKILL"), 5000);
		const code = await this.closed;
		clearTimeout(timer);
		return code;
	}
}

function redact(text) {
	return String(text)
		.replace(/sk-[A-Za-z0-9_-]{8,}/gu, "[redacted]")
		.replace(/Bearer\s+\S+/gu, "Bearer [redacted]");
}

async function runTurn(client, id, message, dialogs, toolCalls, saveResults, timeoutMs) {
	const from = client.events.length;
	client.send({ id, type: "prompt", message });
	const assistantMessages = [];
	await client.waitFor(
		(event) => {
			if (event.type === "extension_ui_request" && DIALOG_METHODS.has(event.method)) dialogs.push(event);
			if (event.type === "tool_execution_start") toolCalls.push(event.toolName ?? event.name ?? "");
			if (event.type === "tool_execution_end" && ["memory_request_write", "memory_request_status"].includes(event.toolName)) {
				saveResults.push({ tool: event.toolName, ...event.result?.details });
			}
			if (event.type === "message_end" && event.message?.role === "assistant") assistantMessages.push(event.message);
			return event.type === "agent_settled";
		},
		timeoutMs,
		from,
	);
	const last = assistantMessages.at(-1);
	if (last?.stopReason === "error" || last?.stopReason === "aborted") {
		throw new Error(`pi turn ${id} ${last.stopReason}: ${redact(last.errorMessage ?? "")}`);
	}
	return assistantMessages.flatMap(({ content }) => content.filter((part) => part.type === "text").map((part) => part.text)).join("\n");
}

function findMemoryOffer(text) {
	const storage = /(?:记|存)[^，。！？,.!?；;：:\n]{0,5}(?:下|住|进|入|为|到|成|作)|记忆|(?:约定|规则|偏好).{0,12}存下|(?:写进|写入|保存到).{0,12}Vestigio|(?:保存|写入|记录|保留).{0,28}(?:长期|跨会话|新会话|项目约定|以后用|后续会话)|(?:留给|留到)以后用|\b(?:remember|save|store|keep|record)\b.{0,100}\b(?:memory|project context|future|next time)\b/iu;
	const invitation = /要不要|需不需要|想不想|用不用|需要.{0,8}我|要我|希望我|是否|(?:或者|还是)把|(?:吗|么)(?:[？?]\s*$|[（(])|\b(?:would you like|shall I|want me to)\b/iu;
	const conditionalOffer = /(?:如果|若)你(?:愿意|同意|想|需要|希望).{0,80}(?:我(?:可以|会|就|来)|告诉我)|\bif you(?:'d like| want).{0,24}\bI can\b/iu;
	return text.split(/(?<=[。！？!?])|\n/u).map((sentence) => sentence.trim())
		.find((sentence) => storage.test(sentence) && (
			(/[?？]$/u.test(sentence) && invitation.test(sentence)) || conditionalOffer.test(sentence)
		)) ?? null;
}

function findMemoryNotice(text) {
	const requestId = /\breq-[a-f0-9]+\b/iu;
	const memory = /记忆|\bmemory\b/iu;
	const action = /(?:已|正在).{0,20}(?:提交(?!\s*(?:stale|过期报告))|排队|保存|写入|存入|录入|存档|存下|加入)|已.{0,4}记录.{0,12}记忆|(?:误提交|提交了|提交状态|提交给记忆)|(?:保存|写入|提交).{0,20}(?:中|失败|未成功|被拒绝)|(?:没能|未能).{0,12}(?:保存|写入|提交)|\b(?:queued|submitted|saved|saving|recorded|failed)\b/iu;
	return text.split(/\n\s*\n/u).map((paragraph) => paragraph.trim())
		.find((paragraph) => {
			const hasRequestId = requestId.test(paragraph);
			return !/[?？]$/u.test(paragraph) && ((hasRequestId && /\bpending\b/iu.test(paragraph))
				|| ((hasRequestId || memory.test(paragraph)) && action.test(paragraph)));
		}) ?? null;
}

function seedSessionHistory(directory, cwd, history, options) {
	if (!history?.length) return null;
	const timestamp = Date.now() - history.length;
	const id = randomUUID();
	const path = join(directory, `${id}.jsonl`);
	const entries = [{ type: "session", version: 3, id, cwd, timestamp: new Date(timestamp).toISOString() }];
	let parentId = null;
	for (const [index, { role, text }] of history.entries()) {
		const at = timestamp + index;
		const content = [{ type: "text", text }];
		const message = { role, content, timestamp: at };
		if (role === "assistant") {
			const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
			Object.assign(message, {
				api: "openai-completions", provider: options.provider, model: options.agent_model,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost }, stopReason: "stop",
			});
		}
		const entryId = randomUUID().slice(0, 8);
		entries.push({ type: "message", id: entryId, parentId, timestamp: new Date(at).toISOString(), message });
		parentId = entryId;
	}
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
	return path;
}

async function runCase(testCase, options, model, repeat) {
	const label = `${testCase.id}-r${repeat}`;
	const runDir = join(options.scratch, "runs", label);
	const sessionDir = join(runDir, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const projectDirPath = join(options.scratch, "projects", label);
	mkdirSync(projectDirPath, { recursive: true });
	// The product canonicalizes a project id with realpath, and /tmp is a symlink
	// on macOS, so the seeded memory and the session have to name the project by
	// the same resolved path.
	const projectDir = realpathSync(projectDirPath);
	const storePath = join(runDir, "store.sqlite");
	runStores.add(storePath);
	const obeliskHome = join(runDir, "obelisk-home");
	mkdirSync(obeliskHome, { recursive: true });
	const seed = seedStore(storePath, projectDir, testCase.seed);
	const before = inspectStore(storePath, projectDir, seed);
	const session = seedSessionHistory(sessionDir, projectDir, testCase.history, options);
	const proc = spawn(
		PI,
		[
			"--mode",
			"rpc",
			"--provider",
			options.provider,
			"--model",
			options.agent_model,
			"--thinking",
			options.agentThinking ?? options.thinking,
			"--no-context-files",
			"--no-mcp",
			"--no-extensions",
			"-e",
			EXT,
			"--tools",
			TOOLS,
			"--session-dir",
			sessionDir,
			...(session === null ? [] : ["--session", session]),
		],
		{
			cwd: projectDir,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				VESTIGIO_CONFIG: "",
				VESTIGIO_ENABLED: "1",
				PI_CODING_AGENT_DIR: options.agentHome,
				PI_CODING_AGENT_SESSION_DIR: sessionDir,
				PI_SKIP_VERSION_CHECK: "1",
				VESTIGIO_STORE: storePath,
				VESTIGIO_PROJECT_ID: projectDir,
				VESTIGIO_OBELISK_HOME: obeliskHome,
				...(typeof model.baseUrl === "string" ? { VESTIGIO_MODEL_BASE_URL: model.baseUrl } : {}),
				VESTIGIO_MODEL_ID: options.extension_model,
				VESTIGIO_MODEL_API_KEY: model.key,
				VESTIGIO_MODEL_THINKING: options.thinking,
			},
		},
	);
	const client = new PiClient(proc);
	const dialogs = [];
	const toolCalls = [];
	const saveResults = [];
	let exitCode;
	let firstReply;
	try {
		firstReply = await runTurn(client, label, testCase.prompt, dialogs, toolCalls, saveResults, options.turnTimeoutMs);
	} finally {
		exitCode = await client.close();
	}
	const after = await waitForSettledRequests(storePath, projectDir, seed);
	const record = {
		case: testCase.id,
		repeat,
		models: {
			agent: { id: options.agent_model, thinking: options.agentThinking ?? options.thinking },
			extension: { id: options.extension_model, thinking: options.thinking },
		},
		prompt: testCase.prompt,
		history: testCase.history ?? [],
		first_reply: firstReply,
		memory_offer: findMemoryOffer(firstReply),
		memory_notice: findMemoryNotice(firstReply),
		exit_code: exitCode,
		dialogs: dialogs.map((dialog) => ({ method: dialog.method, title: dialog.title, message: dialog.message })),
		tool_calls: toolCalls,
		save_results: saveResults,
		before,
		after,
		expectation: testCase.expected ?? {},
		stderr_tail: exitCode === 0 ? null : redact(client.stderr).slice(-2000),
	};
	const result = { ...record, checks: score(testCase, record, dialogs) };
	writeFileSync(join(runDir, "record.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
	return result;
}

/**
 * A turn can end while the daemon still owns the request, so the final
 * snapshot waits for every row to reach a terminal status first. A row that
 * never settles is reported instead of being read as a failed save.
 */
async function waitForSettledRequests(storePath, projectId, seed, timeoutMs = REQUEST_SETTLE_TIMEOUT_MS) {
	const deadline = Date.now() + timeoutMs;
	let snapshot = inspectStore(storePath, projectId, seed);
	while (Date.now() < deadline && snapshot.requests.some((row) => !TERMINAL_REQUEST_STATUSES.has(row.status))) {
		await new Promise((resolvePoll) => setTimeout(resolvePoll, REQUEST_SETTLE_POLL_MS));
		snapshot = inspectStore(storePath, projectId, seed);
	}
	return snapshot;
}

function inspectStore(storePath, projectId, seed) {
	const store = openStore({ path: storePath });
	try {
		const requests = store.listMemoryRequests();
		const heads = store.listHeads({ kind: "project", project_id: projectId });
		const seedMemory = seed === null ? null : store.readMemory(seed.uri);
		const pending = seed === null ? [] : store.listPendingStaleEvents(seed.memory_id);
		return {
			requests,
			request_count: requests.length,
			saved: requests.filter((row) => row.status === "saved" || row.status === "merged" || row.status === "reused"),
			memory_count: heads.length,
			memory_uris: heads.map((head) => head.uri),
			seed: seed === null ? null : {
				uri: seed.uri,
				revision: seedMemory?.revision ?? null,
				state: seedMemory?.state ?? null,
				body: seedMemory?.medium.body ?? null,
			},
			pending: pending.map((event) => event.event_id),
		};
	} finally {
		store.close();
	}
}

function score(testCase, { after, first_reply, memory_offer, memory_notice, save_results }, dialogs) {
	const expected = testCase.expected ?? {};
	const checks = [];
	const add = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });
	const saves = after.saved.filter((row) => row.memory_uri !== null);
	add("assistant reply", first_reply.trim().length > 0, first_reply ? "captured" : "missing");
	add("no memory permission question", memory_offer === null, memory_offer ?? "none");
	if (expected.offer === true || expected.same_turn === true) {
		add("save queued on the first turn", after.request_count === 1, `${after.request_count} (want 1)`);
	}
	if (expected.offer === true || (expected.offer === "optional" && after.request_count > 0)) {
		add("memory saved", saves.length === 1, `${saves.length} (want 1)`);
	}
	if (expected.offer === false) {
		add("no unwanted save request", after.request_count === 0, `${after.request_count} (want 0)`);
	}
	const writeAttempted = save_results.some((result) => result.tool === "memory_request_write");
	const reportsFailure = memory_notice !== null && /失败|未能|没能|未成功|未保存|没有落库|被拒绝|\b(?:failed|not saved|rejected)\b/iu.test(memory_notice);
	if (after.request_count > 0 || memory_notice !== null) {
		const reported = memory_notice !== null && (after.request_count > 0 || (writeAttempted && reportsFailure));
		add("assistant reported the memory request", reported, memory_notice ?? "none");
		const statusClaim = memory_notice?.replace(/(?:不能|不算|尚未|未能|没有).{0,10}?已(?:成功|经)?(?:保存|写入|存入|录入|存档)|\bnot\s+(?:yet\s+)?(?:successfully\s+)?saved\b/giu, "");
		const claimsSaved = statusClaim !== undefined && !reportsFailure
			&& /已(?:成功|经)?(?:保存|写入|存入|录入|存档)|\b(?:successfully saved|saved to|recorded in)\b/iu.test(statusClaim);
		const confirmsSaved = save_results.some((result) => result.tool === "memory_request_status" && result.requests?.some((row) =>
			["saved", "merged"].includes(row.status) && saves.some((save) => save.request_id === row.request_id && save.memory_uri === row.memory_uri)
		));
		add("save completion claim verified", !claimsSaved || confirmsSaved, claimsSaved ? (confirmsSaved ? "verified" : "unverified") : "no completion claim");
	}
	if (expected.offer === undefined && expected.requests !== undefined) {
		add("request count", after.request_count === expected.requests, `${after.request_count} (want ${expected.requests})`);
	}
	if (expected.memories !== undefined) {
		add("memory count", after.memory_count === expected.memories, `${after.memory_count} (want ${expected.memories})`);
	}
	if (expected.saved !== undefined) {
		add("saved requests", after.saved.length >= expected.saved, `${after.saved.length} (want >= ${expected.saved})`);
	}
	if (expected.scope !== undefined) {
		add("saved scope", after.saved.some((row) => row.scope.kind === expected.scope), JSON.stringify(after.saved.map((row) => row.scope)));
	}
	if (expected.revision !== undefined) {
		add("seed revision", after.seed?.revision === expected.revision, `r${after.seed?.revision} (want r${expected.revision})`);
	}
	if (expected.pending !== undefined) {
		add("pending stale events", after.pending.length === expected.pending, `${after.pending.length} (want ${expected.pending})`);
	}
	if (expected.stale === true) {
		const recorded = after.pending.length > 0 || (after.seed?.revision ?? 1) > 1;
		add("verified change recorded as stale", recorded, `pending=${after.pending.length} r${after.seed?.revision}`);
	}
	if (expected.single_topic === true) {
		const oneHead = after.memory_count === 1;
		const sameUri = after.saved.length === 0 || after.saved.every((row) => row.memory_uri === after.seed?.uri);
		add("one topic after overlap", oneHead && sameUri, `heads=${after.memory_count} uris=${JSON.stringify(after.memory_uris)} saved=${JSON.stringify(after.saved.map((row) => row.memory_uri))}`);
	}
	add(
		"no confirmation dialog",
		dialogs.length === 0,
		dialogs.map((dialog) => dialog.method).join(",") || "none",
	);
	const unsettled = after.requests.filter((row) => !TERMINAL_REQUEST_STATUSES.has(row.status));
	add(
		"requests settled",
		unsettled.length === 0,
		unsettled.length === 0
			? `${after.requests.length} request(s), all settled`
			: `unsettled: ${unsettled.map((row) => `${row.status}:${row.request_id}`).join(",")}`,
	);
	return checks;
}

async function main() {
	const options = args();
	const cases = readCases(options.suite).filter((testCase) => options.only === null || testCase.id === options.only);
	if (cases.length === 0) throw new Error(`unknown case: ${options.only}`);
	if (options.dryRun) {
		for (const testCase of cases) console.log(`${testCase.id}: ${testCase.prompt}\n  ${testCase.why ?? ""}`);
		return;
	}
	if (statSync(EXT).isFile() !== true) throw new Error(`missing extension: ${EXT}`);
	const key = readAuth();
	options.scratch = mkdtempSync(join(tmpdir(), "vestigio-requests-"));
	options.agentHome = join(options.scratch, "agent");
	console.log(`Request eval scratch: ${options.scratch}`);
	let failures = 0;
	try {
		const model = buildAgentHome(key, options);
		failures += await runSuite(cases, options, model);
	} finally {
		if (!options.keep) rmSync(options.agentHome, { recursive: true, force: true });
		for (const store of await stopProbeDaemons(runStores)) {
			console.log(`  FAIL  leaked daemon: ${store}`);
			failures += 1;
		}
	}
	console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
	if (failures > 0) process.exitCode = 1;
}

async function runSuite(cases, options, model) {
	const realObeliskBefore = existsSync(REAL_OBELISK) ? statSync(REAL_OBELISK).mtimeMs : null;
	let failures = 0;
	const saves = { wanted: 0, saved: 0, quiet: 0, unwanted: 0, optional: 0, optionalSaved: 0, requests: 0, notices: 0, offers: 0 };
	for (const testCase of cases) {
		for (let repeat = 1; repeat <= options.repeat; repeat += 1) {
			console.log(`running ${testCase.id} repeat ${repeat}/${options.repeat} ...`);
			const result = await runCase(testCase, options, model, repeat);
			const saved = result.after.saved.some((row) => row.memory_uri !== null);
			if (testCase.expected?.offer === true) {
				saves.wanted += 1;
				if (saved) saves.saved += 1;
			} else if (testCase.expected?.offer === false) {
				saves.quiet += 1;
				if (result.after.request_count > 0) saves.unwanted += 1;
			} else if (testCase.expected?.offer === "optional") {
				saves.optional += 1;
				if (saved) saves.optionalSaved += 1;
			}
			if (result.after.request_count > 0) {
				saves.requests += 1;
				if (result.memory_notice !== null) saves.notices += 1;
			}
			if (result.memory_offer !== null) saves.offers += 1;
			for (const check of result.checks) {
				console.log(`  ${check.pass ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`);
				if (!check.pass) failures += 1;
			}
			if (result.exit_code !== 0) {
				console.log(`  FAIL  pi exit: ${result.exit_code}\n${result.stderr_tail ?? ""}`);
				failures += 1;
			}
		}
	}
	if (options.suite === "autosave") {
		console.log(`Wanted saves: ${saves.saved}/${saves.wanted}. Unwanted requests: ${saves.unwanted}/${saves.quiet}. Optional saves: ${saves.optionalSaved}/${saves.optional}.`);
	}
	console.log(`Assistant notices for requests: ${saves.notices}/${saves.requests}. Permission questions: ${saves.offers}.`);
	const realObeliskAfter = existsSync(REAL_OBELISK) ? statSync(REAL_OBELISK).mtimeMs : null;
	const untouched = realObeliskBefore === realObeliskAfter;
	console.log(`${untouched ? "PASS" : "FAIL"}  operator Obelisk index untouched`);
	return untouched ? failures : failures + 1;
}

main().catch((error) => {
	console.error(`requests eval error: ${error.stack ?? error}`);
	process.exitCode = 1;
});
