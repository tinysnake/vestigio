import { mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createObeliskHistoryPort, orderHistoryPaths } from "../../src/history-port.js";
import {
  FAKE_CLI,
  argvLog,
  makeTempHome,
  resetFakeEnv,
  setFakeEnv,
  writeIndex,
  type FakeKey,
  type TempHome,
} from "../support/fake.js";

let temp: TempHome | undefined;

afterEach(() => {
  resetFakeEnv();
  temp?.cleanup();
  temp = undefined;
});

function prepared(options: { search_budget_ms?: number; env?: Partial<Record<FakeKey, string>> } = {}) {
  temp = makeTempHome();
  writeIndex(temp.home);
  const log = join(temp.home, "argv.log");
  setFakeEnv({ ...options.env, FAKE_OBELISK_ARGV_LOG: log });
  const port = createObeliskHistoryPort({
    home: temp.home,
    cli_path: FAKE_CLI,
    source_instance: "local",
    timeout_ms: 5_000,
    ...options,
  });
  return {
    port,
    asked: () =>
      argvLog(log).map((argv) => ({
        text: argv[argv.indexOf("--search") + 1] ?? "",
        path: argv[argv.indexOf("--project-path") + 1] ?? "",
      })),
  };
}

describe("a directory set wider than one call can read", () => {
  it("orders by recent activity behind the directory the session runs in", () => {
    temp = makeTempHome();
    const old = join(temp.home, "old");
    const fresh = join(temp.home, "fresh");
    const gone = join(temp.home, "gone");
    mkdirSync(old);
    mkdirSync(fresh);
    utimesSync(old, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    utimesSync(fresh, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));

    // The first entry is the priority the caller set; the rest are ranked by
    // activity, and a worktree Git still lists but the disk no longer has sorts
    // last instead of leading a search that would fail on it.
    expect(orderHistoryPaths(["/cwd", old, gone, fresh])).toEqual(["/cwd", fresh, old, gone]);
  });

  it("stops at the budget and reports the coverage it reached, not an empty scope", async () => {
    const { port, asked } = prepared({ search_budget_ms: 0 });
    const paths = Array.from({ length: 20 }, (_, index) => `/repo-wt-${index}`);

    const result = await port.search({
      text: "部署 端口",
      project_path: paths[0] as string,
      project_paths: paths,
      limit: 5,
    });

    expect(result.ok && result.value.coverage).toEqual({ searched: 1, total: paths.length });
    // The deadline ends the walk: no path beyond the first is read, and the
    // widening passes do not start over on the set.
    expect(asked().length).toBe(1);
  });

  it("reads the whole set even when one directory already fills the page", async () => {
    const page = Array.from({ length: 5 }, (_, index) => ({
      message: {
        uuid: `u-${index}`,
        parent_uuid: null,
        session_id: "s-1",
        role: "user",
        text: `第 ${index} 条记录：端口号 878${index}`,
        timestamp: "2026-01-01T00:00:00.000Z",
        is_meta: false,
      },
      session: { id: "s-1", title: null, project: "$PROJECT", project_path: null, source: "pi" },
      rank: -1,
      context: [],
    }));
    const { port, asked } = prepared({ env: { FAKE_OBELISK_SEARCH: JSON.stringify(page) } });

    const result = await port.search({
      text: "部署端口",
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    // Merging by rank needs the other directories: a full page from the first
    // one is not permission to skip the rest, only the deadline is.
    expect(result.ok && result.value.hits).toHaveLength(5);
    expect(result.ok && result.value.coverage).toEqual({ searched: 2, total: 2 });
    expect(asked().map((read) => read.path)).toEqual(["/repo", "/repo-wt"]);
  });

  it("reports full coverage when every directory was read", async () => {
    const { port, asked } = prepared();

    const result = await port.search({
      text: "部署端口",
      project_path: "/repo",
      project_paths: ["/repo", "/repo-wt"],
      limit: 5,
    });

    // Nothing matched, so the walk covers the whole set before saying so — and
    // the answer is allowed to be empty only because the coverage is complete.
    expect(result.ok && result.value.coverage).toEqual({ searched: 2, total: 2 });
    expect(asked().length).toBeGreaterThanOrEqual(2);
  });
});
