import { describe, expect, it } from "vitest";
import { VESTIGIO_DEFAULTS, readConfig } from "../src/config.js";

describe("readConfig", () => {
	it("is inert without VESTIGIO_STORE", () => {
		const config = readConfig({});
		expect(config.store_configured).toBe(false);
		expect(config.global_enabled).toBe(true);
		expect(config.store_path).toBeNull();
		expect(config.project_id).toBeNull();
	});

	it("ignores a blank store path instead of opening something", () => {
		const config = readConfig({ VESTIGIO_STORE: "   " });
		expect(config.store_configured).toBe(false);
	});

	it("uses the contract defaults for every knob", () => {
		const config = readConfig({ VESTIGIO_STORE: "/tmp/memory.sqlite" });
		expect(config.store_configured).toBe(true);
		expect(config.store_path).toBe("/tmp/memory.sqlite");
		expect(config.budget_bytes).toBe(VESTIGIO_DEFAULTS.budget_bytes);
		expect(config.max_memories).toBe(VESTIGIO_DEFAULTS.max_memories);
		expect(config.min_score).toBe(VESTIGIO_DEFAULTS.min_score);
		expect(config.pool_capacity).toBe(VESTIGIO_DEFAULTS.pool_capacity);
		expect(config.timeout_ms).toBe(VESTIGIO_DEFAULTS.timeout_ms);
		expect(config.decision_log).toBeNull();
	});

	it("keeps the activity panel off unless configured", () => {
		expect(readConfig({ VESTIGIO_STORE: "/tmp/memory.sqlite" }).activity_panel).toBe(false);
		expect(readConfig({ VESTIGIO_STORE: "/tmp/memory.sqlite", VESTIGIO_ACTIVITY: "on" }).activity_panel).toBe(true);
		expect(readConfig({ VESTIGIO_STORE: "/tmp/memory.sqlite", VESTIGIO_ACTIVITY: "0" }).activity_panel).toBe(false);
		expect(readConfig({ VESTIGIO_STORE: "/tmp/memory.sqlite", VESTIGIO_ACTIVITY: "maybe" }).activity_panel).toBe(false);
	});

	it("reads the global memory switch and falls back to on", () => {
		expect(readConfig({ VESTIGIO_STORE: "/tmp/memory.sqlite" }).global_enabled).toBe(true);
		expect(readConfig({ VESTIGIO_ENABLED: "0" }).global_enabled).toBe(false);
		expect(readConfig({ VESTIGIO_ENABLED: "off" }).global_enabled).toBe(false);
		expect(readConfig({ VESTIGIO_ENABLED: "maybe" }).global_enabled).toBe(true);
	});

	it("honours overrides", () => {
		const config = readConfig({
			VESTIGIO_STORE: "/tmp/memory.sqlite",
			VESTIGIO_PROJECT_ID: "/work/sprout-mio",
			VESTIGIO_OBELISK_HOME: "/Users/x",
			VESTIGIO_INJECTION_BUDGET_BYTES: "2048",
			VESTIGIO_MAX_MEMORIES: "2",
			VESTIGIO_POOL_CAPACITY: "8",
			VESTIGIO_MATCH_TIMEOUT_MS: "250",
			VESTIGIO_DECISION_LOG: "/tmp/vestigio.jsonl",
		});
		expect(config.project_id).toBe("/work/sprout-mio");
		expect(config.obelisk_home).toBe("/Users/x");
		expect(config.budget_bytes).toBe(2048);
		expect(config.max_memories).toBe(2);
		expect(config.pool_capacity).toBe(8);
		expect(config.timeout_ms).toBe(250);
		expect(config.decision_log).toBe("/tmp/vestigio.jsonl");
	});

	it("collects per-agent model choices", () => {
		const config = readConfig({
			VESTIGIO_STORE: "/tmp/memory.sqlite",
			VESTIGIO_MODEL_RESOLVER_ID: "auto/glm-5.3-flash",
			VESTIGIO_MODEL_DETECTOR_THINKING: "off",
		});
		expect(config.agent_models).toEqual({
			resolver: { model: "auto/glm-5.3-flash" },
			detector: { thinking: "off" },
		});
	});

	it("falls back rather than accepting a garbage integer", () => {
		const config = readConfig({
			VESTIGIO_STORE: "/tmp/memory.sqlite",
			VESTIGIO_MAX_MEMORIES: "-3",
			VESTIGIO_MATCH_TIMEOUT_MS: "soon",
		});
		expect(config.max_memories).toBe(VESTIGIO_DEFAULTS.max_memories);
		expect(config.timeout_ms).toBe(VESTIGIO_DEFAULTS.timeout_ms);
	});
});
