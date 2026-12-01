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
  return { port, log, asked: () => argvLog(log).map((argv) => ({
    text: argv[argv.indexOf("--search") + 1] ?? "",
    path: argv[argv.indexOf("--project-path") + 1] ?? "",
    limit: argv[argv.indexOf("--limit") + 1] ?? "",
  })) };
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

const question = "vestigio 记忆 检索";

describe("search — the question first, its subject terms only when the page is short", () => {
  it("asks the question as it stands and stops when the page is full", async () => {
    const { port, asked } = prepared();
    setFakeEnv({
      FAKE_OBELISK_ARGV_LOG: join((temp as TempHome).home, "argv.log"),
      FAKE_OBELISK_SEARCH: JSON.stringify([hit("u-1", "一"), hit("u-2", "二")]),
    });

    const result = await port.search({
      text: question,
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 2,
    });

    expect(result.ok && result.value.hits).toHaveLength(2);
    // The adapter already asks each bare term as a prefix (`query.ts`), so the
    // question reaches the CLI as an AND of prefixes, once per directory.
    expect(asked().map((read) => read.text)).toEqual(["vestigio* 记忆* 检索*", "vestigio* 记忆* 检索*"]);
    expect(asked().map((read) => read.path)).toEqual(["/repo", "/repo-wt"]);
  });

  it("keeps the exact hits first and widens with the OR of the subject terms", async () => {
    const { port, asked } = prepared();
    setFakeEnv({
      FAKE_OBELISK_ARGV_LOG: join((temp as TempHome).home, "argv.log"),
      FAKE_OBELISK_SEARCH: JSON.stringify([hit("u-1", "选了 pnpm 而不是 npm")]),
    });

    const result = await port.search({
      text: question,
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    expect(result.ok).toBe(true);
    expect(asked().map((read) => read.text)).toEqual([
      "vestigio* 记忆* 检索*",
      "vestigio* 记忆* 检索*",
      "vestigio* OR 记忆* OR 检索*",
      "vestigio* OR 记忆* OR 检索*",
    ]);
    // The adapter over-scans ×3 on its own, so 5 × 3 (here) × 3 (there) reaches
    // the CLI: over-fetching is what keeps the caller's limit honest after echoes drop.
    expect(asked()[0]?.limit).toBe("45");
    expect(result.ok && result.value.hits.map((found) => found.text)).toEqual(["选了 pnpm 而不是 npm"]);
  });

  it("drops the question coming back, then asks one word in every directory", async () => {
    const { port, asked } = prepared();
    setFakeEnv({
      FAKE_OBELISK_ARGV_LOG: join((temp as TempHome).home, "argv.log"),
      FAKE_OBELISK_SEARCH: JSON.stringify([hit("u-1", `memory_search("${question}") -> not_found`)]),
    });

    const result = await port.search({
      text: question,
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    expect(result.ok && result.value.hits).toEqual([]);
    expect(asked().map((read) => read.text)).toEqual([
      "vestigio* 记忆* 检索*",
      "vestigio* 记忆* 检索*",
      "vestigio* OR 记忆* OR 检索*",
      "vestigio* OR 记忆* OR 检索*",
      "vestigio*",
      "vestigio*",
    ]);
  });

  it("reports a failure when no directory answered", async () => {
    const { port, asked } = prepared();
    setFakeEnv({
      FAKE_OBELISK_ARGV_LOG: join((temp as TempHome).home, "argv.log"),
      FAKE_OBELISK_SEARCH: "[]",
      FAKE_OBELISK_EXIT: "1",
    });

    const result = await port.search({
      text: question,
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    expect(result.ok).toBe(false);
    expect(asked()).toHaveLength(2);
  });
});
