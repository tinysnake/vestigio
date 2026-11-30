import { describe, expect, it } from "vitest";
import { mergeByRank } from "../../src/history-port.js";
import type { SearchHit } from "../../src/hit.js";

function hit(messageId: string, contentHash = "sha256:a", project = "/repo"): SearchHit {
  return {
    source_ref: {
      provider: "pi",
      source_instance: "local",
      session_id: `sess-${project}`,
      message_id: messageId,
      parent_message_id: null,
      project_id: project,
      content_hash: contentHash,
      timestamp: "2026-01-01T00:00:00.000Z",
      locator: null,
    },
    text: `text ${messageId}`,
    role: "assistant",
    timestamp: "2026-01-01T00:00:00.000Z",
    visibility: "visible",
    is_meta: false,
    session: { id: `sess-${project}`, title: null, project: null, project_path: project, source: "pi" },
    rank: 0,
    context: [],
    evidence_complete: true,
    project_resolved: true,
    unrecognised: [],
  };
}

describe("mergeByRank", () => {
  it("takes hits by rank, so no directory owns the front of the list", () => {
    const merged = mergeByRank([
      [hit("/repo#1"), hit("/repo#2")],
      [hit("/wt#1")],
    ]);
    expect(merged.map((entry) => entry.source_ref.message_id)).toEqual(["/repo#1", "/wt#1", "/repo#2"]);
  });

  it("collapses the same message with the same content seen through two directories", () => {
    const merged = mergeByRank([[hit("/shared#1")], [hit("/shared#1")]]);
    expect(merged).toHaveLength(1);
  });

  it("keeps two messages that share an id but not their content", () => {
    const merged = mergeByRank([[hit("/x#1", "sha256:a")], [hit("/x#1", "sha256:b")]]);
    expect(merged).toHaveLength(2);
  });

  it("returns nothing for no directories", () => {
    expect(mergeByRank([])).toEqual([]);
  });
});
