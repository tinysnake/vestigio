import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonRunning, VestigioClient } from "@vestigio/client";
import { PiDaemon } from "../src/daemon-client.js";
import vestigio, {
	PROJECT_ID_INSTRUCTIONS,
	PROJECT_SWITCH_INSTRUCTIONS,
	RECALL_INSTRUCTIONS,
	STALE_MAINTENANCE_INSTRUCTIONS,
} from "../src/extension.js";

const cleanups: (() => void)[] = [];
const daemonStores: string[] = [];

function trackDaemon(dir: string): void {
	daemonStores.push(join(dir, "store.sqlite"));
}

afterEach(async () => {
	for (const store of daemonStores.splice(0)) {
		await new VestigioClient(store).stop();
		expect(await daemonRunning(store)).toBe(false);
	}
	for (const cleanup of cleanups.splice(0)) cleanup();
});

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;

type CommandHandler = (args: string, ctx: Record<string, unknown>) => Promise<void>;

type StubTool = { name: string; execute: (...args: any[]) => Promise<unknown> };

function stubPi() {
	const handlers = new Map<string, Handler>();
	const tools: string[] = [];
	const toolDefs = new Map<string, StubTool>();
	const commands = new Map<string, CommandHandler>();
	const pi = {
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerTool(tool: StubTool) {
			tools.push(tool.name);
			toolDefs.set(tool.name, tool);
		},
		registerCommand(name: string, command: { handler: CommandHandler }) {
			commands.set(name, command.handler);
		},
		appendEntry() {},
	};
	return { pi, handlers, tools, toolDefs, commands };
}

function sessionCtx(dir: string): Record<string, unknown> {
	return {
		cwd: dir,
		sessionManager: {
			getSessionId: () => "s-1",
			getBranch: () => [{ id: "root" }],
			getEntries: () => [],
			getLeafId: () => null,
			getSessionFile: () => null,
		},
	};
}

function turnRows(path: string): Record<string, unknown>[] {
	const db = new DatabaseSync(path);
	try {
		return db.prepare("SELECT * FROM turn_events").all() as Record<string, unknown>[];
	} finally {
		db.close();
	}
}

function searchEventRows(path: string): Record<string, unknown>[] {
	const db = new DatabaseSync(path);
	try {
		return db.prepare("SELECT * FROM search_events ORDER BY input_id").all() as Record<string, unknown>[];
	} finally {
		db.close();
	}
}

function uiCtx() {
	const setWidget = vi.fn();
	const notify = vi.fn();
	const branch = [{ id: "root" }, { id: "turn" }];
	return {
		setWidget,
		notify,
		ctx: { hasUI: true, sessionManager: { getBranch: () => branch }, ui: { setWidget, notify } },
		branch,
	};
}

/** Pin a variable for the whole test, because a command handler reads it later. */
function pinEnv(key: string, value: string): () => void {
	const previous = process.env[key];
	process.env[key] = value;
	return () => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	};
}

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
	const previous: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		previous[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		fn();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe("vestigio extension", () => {
	it("appends the maintenance instruction without replacing the host prompt", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "vestigio-ext-")));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const { pi, handlers, tools } = stubPi();
		withEnv({ VESTIGIO_STORE: join(dir, "store.sqlite") }, () => vestigio(pi as never));
		expect(handlers.has("before_agent_start")).toBe(true);
		expect(handlers.has("agent_end")).toBe(true);
		expect(handlers.has("input")).toBe(true);
		expect(handlers.has("agent_settled")).toBe(true);
		expect(handlers.has("turn_start")).toBe(true);
		expect(handlers.has("turn_end")).toBe(true);
		expect(handlers.has("message_end")).toBe(true);
		expect(handlers.has("tool_execution_end")).toBe(true);
		expect(handlers.has("model_select")).toBe(true);
		expect(tools).toContain("memory_mark_stale");
		expect(tools).toContain("memory_mark_stale_status");
		expect(tools).toContain("memory_request_retract");
		expect(tools).not.toContain("memory_update");
		const result = handlers.get("before_agent_start")!({ systemPrompt: "HOST PROMPT" }, { cwd: dir }) as {
			systemPrompt: string;
		};
		expect(result.systemPrompt.startsWith("HOST PROMPT\n\n")).toBe(true);
		expect(result.systemPrompt).toContain(STALE_MAINTENANCE_INSTRUCTIONS);
		expect(result.systemPrompt).toContain(RECALL_INSTRUCTIONS);
		expect(result.systemPrompt).toContain(PROJECT_ID_INSTRUCTIONS(dir));
		expect(PROJECT_ID_INSTRUCTIONS(dir)).toContain(`Your canonical project id for this session is \`${dir}\``);
		expect(PROJECT_ID_INSTRUCTIONS(dir)).not.toMatch(/[\u4e00-\u9fff]/u);
		expect(RECALL_INSTRUCTIONS).toContain("call `memory_search` once");
		expect(RECALL_INSTRUCTIONS).toContain("only after both tools return nothing");
	});

	it("reports an invalid settings file instead of dropping the project block", () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "vestigio-ext-settings-")));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		mkdirSync(join(dir, ".vestigio"), { recursive: true });
		const file = join(dir, ".vestigio", "settings.json");
		writeFileSync(file, "{");
		const { pi, handlers } = stubPi();
		withEnv({ VESTIGIO_STORE: join(dir, "store.sqlite") }, () => vestigio(pi as never));
		const result = handlers.get("before_agent_start")!({ systemPrompt: "HOST PROMPT" }, { cwd: dir }) as {
			systemPrompt: string;
		};
		expect(result.systemPrompt.startsWith("HOST PROMPT\n\n")).toBe(true);
		expect(result.systemPrompt).toContain("The project settings file is invalid");
		expect(result.systemPrompt).toContain(file);
		expect(result.systemPrompt).not.toContain("Your canonical project id");
	});

	it("states the one repair path and the answer rule", () => {
		expect(STALE_MAINTENANCE_INSTRUCTIONS).toContain("You cannot rewrite a stored memory");
		expect(STALE_MAINTENANCE_INSTRUCTIONS).toContain("End-of-turn repair runs separately in the background");
		expect(STALE_MAINTENANCE_INSTRUCTIONS).toContain("`memory_mark_stale_status`");
		expect(STALE_MAINTENANCE_INSTRUCTIONS).toContain("never repeat the stale value as current");
	});

	it("is inert without a store path", () => {
		const { pi, handlers } = stubPi();
		withEnv({ VESTIGIO_STORE: "" }, () => vestigio(pi as never));
		expect(handlers.size).toBe(0);
	});

	it("only displays a late repair on a branch containing the originating turn", () => {
		const { pi, handlers } = stubPi();
		const bind = vi.spyOn(PiDaemon.prototype, "bind").mockImplementation(() => {});
		cleanups.push(() => bind.mockRestore());
		withEnv({ VESTIGIO_STORE: "/tmp/vestigio-branch-test.sqlite" }, () => vestigio(pi as never));
		let branch = [{ id: "root" }, { id: "original" }];
		const notify = vi.fn();
		const ctx = { sessionManager: { getBranch: () => branch }, ui: { notify } };
		handlers.get("session_start")!({}, ctx);
		branch = [{ id: "root" }, { id: "sibling" }];
		handlers.get("session_tree")!({}, ctx);
		const deliver = bind.mock.lastCall![1];
		const event = {
			eventId: "event", jobId: "job", sessionRef: 1, kind: "maintenance", state: "succeeded",
			resultCode: "ok", createdAt: 1, expiresAt: 2,
			result: { turnLeaf: "original", op: "repair.memories", result: { repaired: 1 } },
		} as const;
		deliver(event);
		expect(notify).not.toHaveBeenCalled();
		branch = [{ id: "root" }, { id: "original" }, { id: "next-turn" }];
		deliver(event);
		expect(notify).toHaveBeenCalledOnce();
	});

	it("registers the activity panel command and remembers the state in the config file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vestigio-ext-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const configPath = join(dir, "config.json");
		writeFileSync(configPath, JSON.stringify({ version: 1, store: join(dir, "store.sqlite") }));
		const { pi, commands } = stubPi();
		const bind = vi.spyOn(PiDaemon.prototype, "bind").mockImplementation(() => {});
		cleanups.push(() => bind.mockRestore());
		cleanups.push(pinEnv("VESTIGIO_CONFIG", configPath));
		vestigio(pi as never);
		const { setWidget, notify, ctx } = uiCtx();
		const command = commands.get("vestigio-log");
		expect(command).toBeDefined();
		await command!("on", ctx);
		expect(notify).toHaveBeenLastCalledWith("Memory activity panel shown, saved to config", "info");
		expect(JSON.parse(readFileSync(configPath, "utf8")).logging).toEqual({ activity: true });
		await command!("off", ctx);
		expect(setWidget.mock.lastCall).toEqual(["vestigio-activity", undefined]);
		expect(notify).toHaveBeenLastCalledWith("Memory activity panel hidden, saved to config", "info");
		expect(JSON.parse(readFileSync(configPath, "utf8")).logging).toEqual({ activity: false });
	});

	it("puts the config file's observation switches into the environment", () => {
		const dir = mkdtempSync(join(tmpdir(), "vestigio-ext-logging-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const configPath = join(dir, "config.json");
		writeFileSync(
			configPath,
			JSON.stringify({ version: 1, store: join(dir, "store.sqlite"), logging: { model_log: true, iface_log: true } }),
		);
		cleanups.push(pinEnv("VESTIGIO_CONFIG", configPath));
		const previous = { log: process.env.VESTIGIO_MODEL_LOG, iface: process.env.VESTIGIO_IFACE_LOG };
		delete process.env.VESTIGIO_MODEL_LOG;
		delete process.env.VESTIGIO_IFACE_LOG;
		cleanups.push(() => {
			if (previous.log === undefined) delete process.env.VESTIGIO_MODEL_LOG;
			else process.env.VESTIGIO_MODEL_LOG = previous.log;
			if (previous.iface === undefined) delete process.env.VESTIGIO_IFACE_LOG;
			else process.env.VESTIGIO_IFACE_LOG = previous.iface;
		});
		vestigio(stubPi().pi as never);
		expect(process.env.VESTIGIO_MODEL_LOG).toBe("1");
		expect(process.env.VESTIGIO_IFACE_LOG).toBe("1");
	});

	it("keeps a toggle for the session when no config file exists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vestigio-ext-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const { pi, commands } = stubPi();
		const bind = vi.spyOn(PiDaemon.prototype, "bind").mockImplementation(() => {});
		cleanups.push(() => bind.mockRestore());
		cleanups.push(pinEnv("VESTIGIO_CONFIG", ""));
		withEnv({ VESTIGIO_STORE: join(dir, "store.sqlite") }, () => vestigio(pi as never));
		const { notify, ctx } = uiCtx();
		await commands.get("vestigio-log")!("on", ctx);
		expect(notify).toHaveBeenLastCalledWith("Memory activity panel shown, this session only (no config file)", "info");
	});

	it("shows a delivered job in the panel", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vestigio-ext-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const { pi, handlers, commands } = stubPi();
		const bind = vi.spyOn(PiDaemon.prototype, "bind").mockImplementation(() => {});
		cleanups.push(() => bind.mockRestore());
		withEnv({ VESTIGIO_STORE: join(dir, "store.sqlite") }, () => vestigio(pi as never));
		const { setWidget, ctx } = uiCtx();
		handlers.get("session_start")!({}, ctx);
		await commands.get("vestigio-log")!("on", ctx);
		const deliver = bind.mock.lastCall![1];
		deliver({
			eventId: "event", jobId: "job", sessionRef: 1, kind: "maintenance", state: "succeeded",
			resultCode: "ok", createdAt: 1, expiresAt: 2,
			result: { turnLeaf: "turn", op: "repair.memories", result: { repaired: 1 } },
		} as never);
		expect(setWidget.mock.lastCall?.[1]).toContain("· repaired 1 memory(ies)");
	});

	it("agent_end skips cleanly when the store has nothing seen", async () => {
		const dir = mkdtempSync(join(tmpdir(), "vestigio-ext-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const { pi, handlers } = stubPi();
		withEnv({ VESTIGIO_STORE: join(dir, "store.sqlite") }, () => vestigio(pi as never));
		const sessionManager = {
			getSessionId: () => "s-1",
			getBranch: () => [{ id: "root" }],
			getEntries: () => [],
			getLeafId: () => null,
			getSessionFile: () => null,
		};
		await expect(handlers.get("agent_end")!({ messages: [] }, { cwd: dir, sessionManager })).resolves.toBeUndefined();
	});

	it("memory_search records each tool call in search_events under tool:<toolCallId>", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "vestigio-ext-search-")));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		trackDaemon(dir);
		const store = join(dir, "store.sqlite");
		const { pi, toolDefs } = stubPi();
		withEnv({ VESTIGIO_STORE: store }, () => vestigio(pi as never));
		const ctx = sessionCtx(dir);
		const search = toolDefs.get("memory_search")!;
		const first = (await search.execute("call-search-1", { query: "部署", include_history: false }, undefined, undefined, ctx)) as {
			details?: { status?: string };
		};
		const second = (await search.execute("call-search-2", { query: "端口", include_history: false }, undefined, undefined, ctx)) as {
			details?: { status?: string };
		};
		expect(first.details?.status).toBe("not_found");
		expect(second.details?.status).toBe("not_found");
		expect(await daemonRunning(store)).toBe(true);
		const rows = searchEventRows(store);
		expect(rows.map((row) => row.input_id)).toEqual(["tool:call-search-1", "tool:call-search-2"]);
		expect(rows.map((row) => row.query)).toEqual(["部署", "端口"]);
		expect(rows.every((row) => row.session_id === "s-1" && row.tool === "search" && row.status === "not_found")).toBe(true);
	}, 15_000);

	describe("memory switch", () => {
		function fixture(): { dir: string; store: string } {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "vestigio-ext-switch-")));
			cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
			trackDaemon(dir);
			return { dir, store: join(dir, "store.sqlite") };
		}

		const prompt = (handlers: Map<string, Handler>, dir: string): string =>
			(handlers.get("before_agent_start")!({ systemPrompt: "HOST PROMPT" }, { cwd: dir }) as { systemPrompt: string }).systemPrompt;

		it("turns memory off globally and still records the turn", async () => {
			const { dir, store } = fixture();
			const { pi, handlers } = stubPi();
			withEnv({ VESTIGIO_STORE: store, VESTIGIO_ENABLED: "0" }, () => vestigio(pi as never));
			expect(prompt(handlers, dir)).toBe("HOST PROMPT");
			await expect(handlers.get("input")!({ text: "hello", source: "user" }, sessionCtx(dir))).resolves.toEqual({
				action: "continue",
			});
			const rows = turnRows(store);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.outcome).toBe("disabled");
			expect(rows[0]?.reason).toBe("memory_disabled");
			expect(await daemonRunning(store)).toBe(false);
		});

		it("turns memory off from the global config file", () => {
			const { dir, store } = fixture();
			const config = join(dir, "config.json");
			writeFileSync(config, JSON.stringify({ enabled: false, store }));
			const { pi, handlers } = stubPi();
			withEnv({
				VESTIGIO_CONFIG: config,
				VESTIGIO_STORE: undefined,
				VESTIGIO_ENABLED: undefined,
				VESTIGIO_ACTIVITY: undefined,
			}, () => vestigio(pi as never));
			expect(prompt(handlers, dir)).toBe("HOST PROMPT");
		});

		it("lets the project file turn memory on over a global off", () => {
			const { dir, store } = fixture();
			writeFileSync(join(dir, ".vestigio.json"), JSON.stringify({ enabled: true }));
			const { pi, handlers } = stubPi();
			withEnv({ VESTIGIO_STORE: store, VESTIGIO_ENABLED: "0" }, () => vestigio(pi as never));
			expect(prompt(handlers, dir)).toContain(RECALL_INSTRUCTIONS);
		});

		it("lets the project file turn memory off over a global on", () => {
			const { dir, store } = fixture();
			writeFileSync(join(dir, ".vestigio.json"), JSON.stringify({ enabled: false }));
			const { pi, handlers } = stubPi();
			withEnv({ VESTIGIO_STORE: store, VESTIGIO_ENABLED: "1" }, () => vestigio(pi as never));
			expect(prompt(handlers, dir)).toBe("HOST PROMPT");
		});

		it("reports an invalid switch file instead of the memory block", () => {
			const { dir, store } = fixture();
			const file = join(dir, ".vestigio.json");
			writeFileSync(file, "{ not json");
			const { pi, handlers } = stubPi();
			withEnv({ VESTIGIO_STORE: store, VESTIGIO_ENABLED: "1" }, () => vestigio(pi as never));
			const result = prompt(handlers, dir);
			expect(result).toContain("Memory is disabled because the project switch file is invalid");
			expect(result).toContain(file);
			expect(result).toContain(PROJECT_SWITCH_INSTRUCTIONS(file).split("\n")[1]!);
			expect(result).not.toContain(RECALL_INSTRUCTIONS);
		});

		it("answers a memory tool locally when memory is off", async () => {
			const { dir, store } = fixture();
			const { pi, toolDefs } = stubPi();
			withEnv({ VESTIGIO_STORE: store, VESTIGIO_ENABLED: "0" }, () => vestigio(pi as never));
			const result = (await toolDefs.get("memory_search")!.execute("call-1", { query: "x" }, undefined, undefined, {
				cwd: dir,
			})) as { content: { text: string }[]; details: { status: string } };
			expect(result.details.status).toBe("disabled");
			expect(result.content[0]?.text).toBe("memory_search: Vestigio memory is disabled for this project.");
			expect(await daemonRunning(store)).toBe(false);
		});
	});
});
