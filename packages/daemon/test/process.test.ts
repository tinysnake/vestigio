import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { runtimePaths } from "../src/runtime.js";
import type { Accepted, Endpoint } from "../src/protocol.js";

function launch(store: string) {
	const hook = fileURLToPath(new URL("../hook.mjs", import.meta.url));
	const fixture = fileURLToPath(new URL("./fixtures/daemon.ts", import.meta.url));
	const child = spawn(process.execPath, ["--import", hook, fixture, store], { stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal, stderr }));
	});
	return { child, exited };
}

function request(endpoint: Endpoint, path: string, data?: unknown) {
	return fetch(`http://127.0.0.1:${endpoint.port}/v1${path}`, {
		headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
		...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
		signal: AbortSignal.timeout(2_000),
	});
}

async function ready(path: string, previous?: Endpoint): Promise<Endpoint> {
	let endpoint: Endpoint | undefined;
	await expect.poll(async () => {
		try {
			endpoint = JSON.parse(await readFile(path, "utf8"));
			return Boolean(endpoint && endpoint.instanceId !== previous?.instanceId && (await request(endpoint, "/health")).ok);
		} catch {
			return false;
		}
	}, { timeout: 3_000 }).toBe(true);
	return endpoint!;
}

test("a live owner excludes other processes, while a crash releases the lock and resumes accepted jobs", async () => {
	const directory = await mkdtemp(join(tmpdir(), "vestigio-daemon-"));
	const path = join(directory, "memory.sqlite");
	const paths = runtimePaths(path);
	const owner = launch(path);
	const children = [owner];
	try {
		const endpoint = await ready(paths.endpoint);
		const contender = launch(path);
		children.push(contender);
		expect(await contender.exited).toMatchObject({ code: 0, signal: null });
		expect(await ready(paths.endpoint)).toEqual(endpoint);

		const marker = join(directory, "attempt");
		const data = { session: { source: "test", sessionId: "one" }, requestId: "request", kind: "search", input: { marker, wait: 1_000, value: "complete" } };
		const accepted = await request(endpoint, "/jobs", data);
		expect(accepted.status).toBe(202);
		const { jobId, sessionRef } = await accepted.json() as Accepted;
		await expect.poll(() => readFile(marker, "utf8").catch(() => "")).toBe(String(owner.child.pid));
		owner.child.kill("SIGKILL");
		expect(await owner.exited).toMatchObject({ signal: "SIGKILL" });

		const successor = launch(path);
		children.push(successor);
		const recovered = await ready(paths.endpoint, endpoint);
		expect(await (await request(recovered, "/jobs", data)).json()).toMatchObject({ jobId, sessionRef });
		await expect.poll(() => readFile(marker, "utf8").catch(() => "")).toBe(String(successor.child.pid));
		await expect.poll(async () => ((await (await request(recovered, `/jobs/${jobId}`)).json()) as { state: string }).state, { timeout: 3_000 }).toBe("succeeded");
		expect(await (await request(recovered, `/sessions/${sessionRef}/events`)).json()).toMatchObject([{ jobId, result: "complete" }]);
		expect(await (await request(recovered, `/jobs/${jobId}`)).json()).toMatchObject({ visibility: "summary_only", state: "succeeded" });
		expect(await (await request(recovered, "/stop", {})).json()).toEqual({ stopped: true });
		expect(await successor.exited).toMatchObject({ code: 0, signal: null });
	} finally {
		for (const { child } of children) child.kill("SIGKILL");
		await Promise.allSettled(children.map(({ exited }) => exited));
		await rm(directory, { recursive: true, force: true });
	}
	// Three daemons start in sequence; a cold CI runner needs more than the local 2s.
}, 30_000);

test("a running maintenance agent leaves foreground transactions available", async () => {
	const directory = await mkdtemp(join(tmpdir(), "vestigio-foreground-"));
	const store = join(directory, "memory.sqlite");
	const owner = launch(store);
	try {
		const endpoint = await ready(runtimePaths(store).endpoint);
		const session = { source: "test", sessionId: "foreground" };
		const submit = async (requestId: string, input: unknown) =>
			(await (await request(endpoint, "/jobs", { session, requestId, kind: "maintenance", input })).json()) as Accepted;
		const slow = await submit("slow", { op: "repair.memories", wait: 60_000 });
		const next = await submit("next", { op: "nav.run", value: "next" });
		const input = await submit("input", { op: "session.input", value: "ready" });
		const markInput = { op: "stale.publish", value: { events: [{ recorded: false, reason: "unanchored:9999" }] } };
		const mark = await submit("mark", markInput);
		expect(await submit("mark", markInput)).toMatchObject({ jobId: mark.jobId, deduplicated: true });

		const get = async (job: Accepted) => (await request(endpoint, `/jobs/${job.jobId}`)).json();
		await expect.poll(get.bind(null, input)).toMatchObject({ state: "succeeded", result: "ready" });
		await expect.poll(get.bind(null, mark)).toMatchObject({ state: "succeeded", result: markInput.value });
		expect(await get(slow)).toMatchObject({ state: "running" });
		expect(await get(next)).toMatchObject({ state: "queued" });

		const eventsPath = `/sessions/${mark.sessionRef}/events`;
		expect(await (await request(endpoint, eventsPath)).json()).toEqual(expect.arrayContaining([
			expect.objectContaining({ jobId: mark.jobId, result: markInput.value }),
		]));
		await expect.poll(async () => (await (await request(endpoint, eventsPath)).json())).toEqual([]);
		const markResult = { jobId: mark.jobId, state: "succeeded", visibility: "full", result: markInput.value };
		expect(await get(mark)).toMatchObject(markResult);
		const lookup = new URLSearchParams({ ...session, requestId: "mark" });
		expect(await (await request(endpoint, `/jobs?${lookup}`)).json()).toMatchObject(markResult);
		lookup.set("sessionId", "another-session");
		expect((await request(endpoint, `/jobs?${lookup}`)).status).toBe(404);
		expect(await (await request(endpoint, `/jobs/${slow.jobId}/cancel`, {})).json()).toEqual({ cancelled: true });
		await expect.poll(get.bind(null, next)).toMatchObject({ state: "succeeded" });
		expect(await get(slow)).toMatchObject({ state: "cancelled" });
	} finally {
		owner.child.kill("SIGKILL");
		await owner.exited;
		await rm(directory, { recursive: true, force: true });
	}
});

test("a waiting job releases its search slot and retains the maintenance outcome for delivery", async () => {
	const directory = await mkdtemp(join(tmpdir(), "vestigio-dependencies-"));
	const store = join(directory, "memory.sqlite");
	const owner = launch(store);
	try {
		const endpoint = await ready(runtimePaths(store).endpoint);
		const session = { source: "test", sessionId: "dependencies" };
		const submit = async (requestId: string, input: unknown) =>
			(await (await request(endpoint, "/jobs", { session, requestId, kind: "search", input })).json()) as Accepted;
		const parents = await Promise.all(Array.from({ length: 4 }, (_, index) => submit(`parent:${index}`, { child: 250, value: index })));
		const independent = await submit("independent", { value: "ready" });
		await expect.poll(async () => (await (await request(endpoint, `/jobs/${independent.jobId}`)).json() as { state: string }).state).toBe("succeeded");
		expect(await (await request(endpoint, `/jobs/${parents[3]!.jobId}`)).json()).toMatchObject({ state: "waiting" });
		await expect.poll(async () => (await (await request(endpoint, `/jobs/${parents[3]!.jobId}`)).json() as { state: string }).state, { timeout: 3_000 }).toBe("succeeded");
		expect(await (await request(endpoint, `/jobs/${parents[3]!.jobId}`)).json()).toMatchObject({ result: { value: 3, children: [{ status: "succeeded", result: "child" }] } });
	} finally {
		owner.child.kill("SIGKILL");
		await owner.exited;
		await rm(directory, { recursive: true, force: true });
	}
}, 10_000);
