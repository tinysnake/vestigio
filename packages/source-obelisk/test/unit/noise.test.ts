import { describe, expect, it } from "vitest";
import { isToolTranscript } from "../../src/noise.js";

describe("isToolTranscript", () => {
  it("recognises the call and result line a tool leaves in the transcript", () => {
    expect(isToolTranscript('memory_search("125 服务器 ssh 用户名") -> not_found · 0 card(s)')).toBe(true);
    expect(isToolTranscript('memory_search("任务卡片 区块卡片") -> ')).toBe(true);
    expect(isToolTranscript('memory_recall("foo") -> resolved')).toBe(true);
    expect(isToolTranscript('memory_request_write("记一下") -> accepted')).toBe(true);
  });

  it("keeps prose that only mentions a memory tool", () => {
    expect(isToolTranscript("我用了 memory_search 但没找到")).toBe(false);
    expect(isToolTranscript('memory_search 的返回是 not_found')).toBe(false);
    expect(isToolTranscript("19:00 memory_search -> not_found")).toBe(false);
  });
});
