import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createObeliskHistoryPort } from "../../src/history-port.js";
import { FAKE_CLI, argvLog, makeTempHome, resetFakeEnv, setFakeEnv, writeIndex, type TempHome } from "../support/fake.js";

let temp: TempHome | undefined;

afterEach(() => {
  resetFakeEnv();
  temp?.cleanup();
  temp = undefined;
});

function prepared() {
  temp = makeTempHome();
  writeIndex(temp.home);
  const log = join(temp.home, "argv.log");
  const port = createObeliskHistoryPort({
    home: temp.home,
    cli_path: FAKE_CLI,
    source_instance: "local",
    timeout_ms: 5_000,
  });
  return { port, log };
}

type Read = { readonly text: string; readonly path: string; readonly limit: string };

function reads(log: string): Read[] {
  return argvLog(log).map((argv) => ({
    text: argv[argv.indexOf("--search") + 1] ?? "",
    path: argv[argv.indexOf("--project-path") + 1] ?? "",
    limit: argv[argv.indexOf("--limit") + 1] ?? "",
  }));
}

function hit(uuid: string, text: string) {
  return {
    message: {
      uuid,
      parent_uuid: null,
      session_id: "s-1",
      role: "user",
      text,
      timestamp: "2026-01-01T00:00:00.000Z",
      is_meta: false,
    },
    session: { id: "s-1", title: null, project: "$PROJECT", project_path: null, source: "pi" },
    rank: -1,
    context: [],
  };
}

describe("search — subject terms across the repository's directories", () => {
  it("asks every directory with the OR of the subject terms, in order", async () => {
    const { port, log } = prepared();
    setFakeEnv({ FAKE_OBELISK_ARGV_LOG: log, FAKE_OBELISK_SEARCH: JSON.stringify([hit("u-1", "选了 pnpm 而不是 npm")]) });

    const result = await port.search({
      text: "vestigio 记忆 检索",
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    expect(result.ok).toBe(true);
    expect(reads(log).map((read) => read.path)).toEqual(["/repo", "/repo-wt"]);
    expect(reads(log).map((read) => read.text)).toEqual([
      "vestigio* OR 记忆* OR 检索*",
      "vestigio* OR 记忆* OR 检索*",
    ]);
    // The adapter over-scans ×3 on its own, so 5 × 3 (here) × 3 (there) reaches
    // the CLI: over-fetching is what keeps the caller's limit honest after echoes drop.
    expect(reads(log)[0]?.limit).toBe("45");
    expect(result.ok && result.value.hits).toHaveLength(1);
  });

  it("drops the question coming back, then asks one word in every directory", async () => {
    const { port, log } = prepared();
    setFakeEnv({
      FAKE_OBELISK_ARGV_LOG: log,
      FAKE_OBELISK_SEARCH: JSON.stringify([hit("u-1", 'memory_search("vestigio 记忆 检索") -> not_found')]),
    });

    const result = await port.search({
      text: "vestigio 记忆 检索",
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    expect(result.ok && result.value.hits).toEqual([]);
    expect(reads(log).map((read) => read.text)).toEqual([
      "vestigio* OR 记忆* OR 检索*",
      "vestigio* OR 记忆* OR 检索*",
      "vestigio*",
      "vestigio*",
    ]);
  });

  it("stops at the caller's limit even when a directory repeats itself", async () => {
    const { port, log } = prepared();
    setFakeEnv({
      FAKE_OBELISK_ARGV_LOG: log,
      FAKE_OBELISK_SEARCH: JSON.stringify([hit("u-1", "一"), hit("u-2", "二"), hit("u-3", "三")]),
    });

    const result = await port.search({
      text: "记忆 检索",
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 2,
    });

    expect(result.ok && result.value.hits).toHaveLength(2);
  });

  it("reports a failure when no directory answered", async () => {
    const { port, log } = prepared();
    setFakeEnv({ FAKE_OBELISK_ARGV_LOG: log, FAKE_OBELISK_SEARCH: "[]", FAKE_OBELISK_EXIT: "1" });

    const result = await port.search({
      text: "vestigio 记忆 检索",
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    expect(result.ok).toBe(false);
    expect(reads(log)).toHaveLength(2);
  });
});
