import { describe, expect, it } from "vitest";
import { fuzzyScore, nonWhitespaceCount, projectLabel, relativeTime } from "./format";

describe("fuzzyScore", () => {
  it("prefers a contiguous substring over a scattered subsequence", () => {
    expect(fuzzyScore("chd", "childhood-2.0")).not.toBeNull();
    expect(fuzzyScore("child", "childhood-2.0")!).toBeLessThan(fuzzyScore("child", "c-h-i-l-d")!);
  });

  it("matches paths and rejects unrelated text", () => {
    expect(fuzzyScore("/workspace/vestigio", "/Users/snake/workspace/vestigio")).not.toBeNull();
    expect(fuzzyScore("zzz", "childhood-2.0")).toBeNull();
  });

  it("treats an empty query as matching everything", () => {
    expect(fuzzyScore("", "anything")).toBe(0);
  });
});

describe("projectLabel", () => {
  it("shows the basename of a project path", () => {
    expect(projectLabel("/Users/snake/workspace/vestigio")).toBe("vestigio");
    expect(projectLabel("/Users/snake/workspace/childhood-2.0/")).toBe("childhood-2.0");
  });
});

describe("nonWhitespaceCount", () => {
  it("counts code points and ignores whitespace", () => {
    expect(nonWhitespaceCount("a b\nc")).toBe(3);
    expect(nonWhitespaceCount("记忆 管理")).toBe(4);
    expect(nonWhitespaceCount("😀😀")).toBe(2);
  });
});

describe("relativeTime", () => {
  it("formats a recent timestamp", () => {
    const now = Date.parse("2026-12-16T12:00:00Z");
    expect(relativeTime("2026-12-16T11:00:00Z", now)).toContain("小时");
    expect(relativeTime("2026-12-13T12:00:00Z", now)).toContain("3");
  });
});
