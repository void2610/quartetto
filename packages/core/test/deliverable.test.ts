import { describe, expect, it } from "vitest";
import { isServiceOnlyUrl, normalizeArtifactKind } from "../src/pure/deliverable.js";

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
});

describe("isServiceOnlyUrl", () => {
  it("サービスの入口とコミット以外の Diversion の URL を成果物にしない", () => {
    expect(isServiceOnlyUrl("https://app.diversion.dev")).toBe(true);
    expect(isServiceOnlyUrl("https://app.diversion.dev/")).toBe(true);
    expect(isServiceOnlyUrl("https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/files")).toBe(
      true,
    );
    expect(isServiceOnlyUrl("https://muse.ai/")).toBe(true);
    expect(isServiceOnlyUrl("https://github.com")).toBe(true);
    expect(isServiceOnlyUrl("https://claude.ai")).toBe(true);
  });

  it("コミット・文書・ファイルそのものの URL と、ほかのサイトの入口は成果物のまま", () => {
    expect(
      isServiceOnlyUrl(
        "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/commit/dv.commit.183/view",
      ),
    ).toBe(false);
    expect(isServiceOnlyUrl("https://github.com/o/r/commit/0123abcd")).toBe(false);
    expect(isServiceOnlyUrl("https://claude.ai/artifact/BEArRQ2Poec1u8UTxXoh5F")).toBe(false);
    expect(isServiceOnlyUrl("https://muse.ai/files/abc/strip.jpg")).toBe(false);
    expect(isServiceOnlyUrl("https://my-game.pages.dev")).toBe(false);
    expect(isServiceOnlyUrl("not a url")).toBe(false);
  });
});
