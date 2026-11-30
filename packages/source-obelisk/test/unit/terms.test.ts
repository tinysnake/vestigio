import { describe, expect, it } from "vitest";
import { contentTerms, orQuery } from "../../src/terms.js";

describe("contentTerms", () => {
  it("drops a compound that is nothing but grammar", () => {
    expect(contentTerms("为何不是 如何")).toEqual([]);
  });

  it("keeps the subject and drops the question around it", () => {
    expect(contentTerms("Phaser 3 为何不是 4 Phaser 3 选版")).toEqual(["Phaser", "选版"]);
  });

  it("drops a filler that would otherwise narrow the search to nothing", () => {
    expect(contentTerms("vestigio 使用 统计 收益")).toEqual(["vestigio", "统计", "收益"]);
  });

  it("keeps one Han character but not a one-digit number", () => {
    expect(contentTerms("a 1 墙")).toEqual(["墙"]);
  });

  it("dedupes case-insensitively, keeping the first spelling", () => {
    expect(contentTerms("Memory memory MEMORY 记录")).toEqual(["Memory", "记录"]);
  });
});

describe("orQuery", () => {
  it("joins the subject terms with OR, prefixing each", () => {
    expect(orQuery("接缝 深色区块 高墙").text).toBe("接缝* OR 深色区块* OR 高墙*");
  });

  it("leaves a single-term query alone", () => {
    expect(orQuery("端口").text).toBeNull();
  });

  it("leaves a query that is only grammar alone", () => {
    expect(orQuery("为什么 如何").text).toBeNull();
  });

  it("reports what it dropped", () => {
    expect(orQuery("库存 剩余 待解决 issues").dropped).toEqual(["剩余", "待解决"]);
  });
});
