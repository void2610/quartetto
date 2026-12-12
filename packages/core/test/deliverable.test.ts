import { describe, expect, it } from "vitest";
import {
  deliverableUrls,
  humanDoneEventSeq,
  isHumanActionTask,
  isHumanDoneArtifact,
  isHumanDoneText,
  isServiceOnlyUrl,
  normalizeArtifactKind,
} from "../src/pure/deliverable.js";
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

  it("Diversion の API の道で書かれたコミットの URL を、画面で開ける道に直して commit として数える", () => {
    expect(
      deliverableUrls({
        artifacts: [
          {
            kind: "commit",
            ref: "https://app.diversion.dev/repos/dv.repo.86b4dde2-29ad/commits/dv.commit.192",
          },
        ],
      }),
    ).toEqual([
      {
        kind: "commit",
        ref: "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/commit/dv.commit.192/view",
      },
    ]);
  });

  it("報告の種類の無いコミットの URL も commit として数える", () => {
    expect(
      deliverableUrls({ artifacts: [{ ref: "https://github.com/o/r/commit/0123abcd4567" }] }),
    ).toEqual([{ kind: "commit", ref: "https://github.com/o/r/commit/0123abcd4567" }]);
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

  it("報告の成果物の URL から外す", () => {
    expect(
      deliverableUrls({
        artifacts: [
          { kind: "url", ref: "https://app.diversion.dev" },
          { kind: "doc", ref: "https://claude.ai/artifact/abc" },
        ],
      }),
    ).toEqual([{ kind: "doc", ref: "https://claude.ai/artifact/abc" }]);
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

describe("human_done (人の手の作業の済みの記録)", () => {
  it("ref は人間の発言 con_… か出来事 evt_<seq> の形だけを認める", () => {
    expect(isHumanDoneArtifact({ kind: "human_done", ref: "con_0123456789abcdef" })).toBe(true);
    expect(isHumanDoneArtifact({ kind: "human_done", ref: "evt_42" })).toBe(true);
    expect(humanDoneEventSeq("evt_42")).toBe(42);
    expect(humanDoneEventSeq("con_0123456789abcdef")).toBeNull();
    expect(isHumanDoneArtifact({ kind: "human_done", ref: "cor_0123456789abcdef" })).toBe(false);
    expect(isHumanDoneArtifact({ kind: "human_done", ref: "https://example.com" })).toBe(false);
    expect(isHumanDoneArtifact({ kind: "doc", ref: "con_0123456789abcdef" })).toBe(false);
  });

  it("人の手の作業のタスクは、waiting_on が human だったことがあり human_action か why_human を持つもの", () => {
    expect(
      isHumanActionTask({ waiting_on: "human", human_action: "実機で見る", why_human: "人の目" }),
    ).toBe(true);
    // 古いタスク: human_action が無く why_human だけ。済んだ後は waiting_on も移る
    expect(isHumanActionTask({ waiting_on: "conductor", why_human: "人の目" }, true)).toBe(true);
    expect(isHumanActionTask({ waiting_on: "condition", why_human: "人の目" }, true)).toBe(true);
    expect(isHumanActionTask({ waiting_on: "conductor", human_action: "実機で見る" }, true)).toBe(
      true,
    );
    // human だったことが無い、または理由も作業も無いものは人の手の作業ではない
    expect(isHumanActionTask({ waiting_on: "conductor", why_human: "人の目" })).toBe(false);
    expect(isHumanActionTask({ waiting_on: "human" }, true)).toBe(false);
    expect(isHumanActionTask({ waiting_on: "human", human_action: " ", why_human: "" })).toBe(
      false,
    );
    expect(isHumanActionTask(null, true)).toBe(false);
  });

  it("go の文が済んだことを言うかは1か所で判定する", () => {
    for (const text of ["済んだ", "やった", "done", "終わりました", "完了にする", "できました"]) {
      expect(isHumanDoneText(text)).toBe(true);
    }
    expect(isHumanDoneText("ログインした", "ログインした")).toBe(true);
    for (const text of ["まだ済んでない", "やってない", "not done", "様子を見ています", ""]) {
      expect(isHumanDoneText(text)).toBe(false);
    }
    expect(isHumanDoneText(null)).toBe(false);
    expect(isHumanDoneText(undefined, "済んだ")).toBe(false);
  });
});
