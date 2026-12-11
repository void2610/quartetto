import { describe, expect, it } from "vitest";
import { deliverableUrls, normalizeArtifactKind } from "../src/pure/deliverable.js";
import { validateQtReport } from "../src/pure/report.js";

const baseReport = {
  lease_id: "lse_0123456789abcdef",
  task_id: "tsk_0123456789abcdef",
  status: "done",
  summary: "調べた",
  questions: [],
};

describe("normalizeArtifactKind", () => {
  it("種類が url の GitHub のコミットの URL だけを commit にする", () => {
    const commitUrl = "https://github.com/o/r/commit/0123abcd4567";
    expect(normalizeArtifactKind("url", commitUrl)).toBe("commit");
    expect(normalizeArtifactKind("", "https://github.com/o/r/commit/0123abcd")).toBe("");
    expect(normalizeArtifactKind("doc", commitUrl)).toBe("doc");
    expect(normalizeArtifactKind("url", "https://github.com/o/r/pull/3")).toBe("url");
    expect(normalizeArtifactKind("url", "https://example.com/commit/0123abcd")).toBe("url");
  });

  it("種類が url の Diversion のコミットの URL も commit にし、レポートに並べない", () => {
    const dv = "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/commit/dv.commit.181/view";
    expect(normalizeArtifactKind("url", dv)).toBe("commit");
    expect(normalizeArtifactKind("doc", dv)).toBe("doc");
    expect(
      normalizeArtifactKind("url", "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/files"),
    ).toBe("url");
  });

  it("報告の種類の無いコミットの URL も commit として数える", () => {
    expect(
      deliverableUrls({ artifacts: [{ ref: "https://github.com/o/r/commit/0123abcd4567" }] }),
    ).toEqual([{ kind: "commit", ref: "https://github.com/o/r/commit/0123abcd4567" }]);
  });
});

describe("deliverableUrls", () => {
  it("pr と http(s) の artifacts だけを返し、種類が無ければ url にする", () => {
    expect(
      deliverableUrls({
        pr: "o/r#1",
        artifacts: [
          { kind: "commit", ref: "https://github.com/o/r/commit/abc" },
          { kind: "doc", ref: "https://example.com/report" },
          { kind: "", ref: "http://example.com/other" },
          { kind: "file", ref: "local/path.txt" },
          { kind: "commit", ref: "0123abcd" },
        ],
      }),
    ).toEqual([
      { kind: "pr", ref: "o/r#1" },
      { kind: "commit", ref: "https://github.com/o/r/commit/abc" },
      { kind: "doc", ref: "https://example.com/report" },
      { kind: "url", ref: "http://example.com/other" },
    ]);
    expect(deliverableUrls({ pr: null, artifacts: [] })).toEqual([]);
    expect(deliverableUrls(null)).toEqual([]);
  });

  it("artifacts の要素が ref ではなく url で書かれていても、ref として受けて成果物に数える", () => {
    const report = validateQtReport({
      ...baseReport,
      artifacts: [{ kind: "doc", url: "https://muse.ai/s/abc123" }],
    });
    expect(report).not.toBeNull();
    expect(report?.artifacts).toEqual([{ kind: "doc", ref: "https://muse.ai/s/abc123" }]);
    expect(deliverableUrls(report)).toEqual([{ kind: "doc", ref: "https://muse.ai/s/abc123" }]);
  });
});
