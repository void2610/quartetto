import { describe, expect, it } from "vitest";
import {
  HUMAN_ARTIFACT_KINDS,
  artifactDayLabel,
  artifactFileSegment,
  artifactGroupOf,
  artifactHref,
  artifactKindLabel,
  artifactOwnTitle,
  artifactPlaceText,
  artifactRefText,
  artifactTitle,
  groupArtifactsByDay,
  isArtifactGroup,
  prStateOf,
} from "../src/pure/artifact-view.js";
import { parseRoute, routeHash } from "../src/pure/console.js";

describe("成果物のまとまり", () => {
  it("レポートは doc・url・file・video・image、PR は pr、コミットは commit。機械の記録はどれにも入らない", () => {
    expect(artifactGroupOf("doc")).toBe("report");
    expect(artifactGroupOf("video")).toBe("report");
    expect(artifactGroupOf("image")).toBe("report");
    expect(artifactGroupOf("url")).toBe("report");
    expect(artifactGroupOf("file")).toBe("report");
    expect(artifactGroupOf("pr")).toBe("pr");
    expect(artifactGroupOf("commit")).toBe("commit");
    for (const kind of ["verify_check", "organizer_run", "dreaming_proposal"]) {
      expect(artifactGroupOf(kind)).toBeNull();
      expect(HUMAN_ARTIFACT_KINDS).not.toContain(kind);
    }
    expect(isArtifactGroup("pr")).toBe(true);
    expect(isArtifactGroup("verify_check")).toBe(false);
  });
});

describe("成果物を開く URL", () => {
  it("http(s) の ref はそのまま開く", () => {
    expect(artifactHref("doc", "https://claude.ai/artifact/abc")).toBe(
      "https://claude.ai/artifact/abc",
    );
  });

  it("owner/repo#n は GitHub の PR、owner/repo@sha は GitHub のコミットにする", () => {
    expect(artifactHref("pr", "sample-team/shared-palette#42")).toBe(
      "https://github.com/sample-team/shared-palette/pull/42",
    );
    expect(artifactHref("file", "sample-team/nix-config@923848c")).toBe(
      "https://github.com/sample-team/nix-config/commit/923848c",
    );
  });

  it("sha だけのコミットはプロジェクトの repo で補い、補えなければ null", () => {
    expect(artifactHref("commit", "709f0af262", "sample-team/quartetto")).toBe(
      "https://github.com/sample-team/quartetto/commit/709f0af262",
    );
    expect(artifactHref("commit", "709f0af262", null)).toBeNull();
    expect(artifactHref("doc", "doc-1")).toBeNull();
  });

  it("Hub の録画・画像は認証の要らない Console の口から開く", () => {
    expect(artifactHref("video", "https://hub.example/v1/media/med_0123456789abcdef")).toBe(
      "/api/media/med_0123456789abcdef",
    );
    expect(artifactHref("image", "https://hub.example/v1/media/med_0123456789abcdef")).toBe(
      "/api/media/med_0123456789abcdef",
    );
    expect(artifactKindLabel("image")).toBe("画像");
    expect(artifactHref("url", "https://hub.example/v1/media/med_0123456789abcdef")).toBe(
      "https://hub.example/v1/media/med_0123456789abcdef",
    );
  });
});

describe("成果物の題", () => {
  it("成果物の題 → タスクの題 → ref を縮めたもの の順に使う", () => {
    const ref = "https://claude.ai/artifact/QvU2x";
    expect(artifactTitle({ kind: "doc", ref, title: "比べたレポート" }, "タスク")).toBe(
      "比べたレポート",
    );
    expect(artifactTitle({ kind: "doc", ref, title: null }, "タスク")).toBe("タスク");
    expect(artifactTitle({ kind: "doc", ref, title: null })).toBe("claude.ai/artifact/QvU2x");
    expect(
      artifactTitle({ kind: "commit", ref: "https://github.com/a/b/commit/709f0af2", title: null }),
    ).toBe("b@709f0af");
  });

  it("題の無い成果物は、タスクの題より先に URL のファイル名を題にする", () => {
    const mp4 = "https://muse.ai/files/1/2/abc/qt_twist_after.mp4";
    expect(artifactTitle({ kind: "url", ref: mp4, title: null }, "タスク")).toBe(
      "qt_twist_after.mp4",
    );
    expect(artifactTitle({ kind: "url", ref: mp4, title: "題" }, "タスク")).toBe("題");
    expect(
      artifactTitle({ kind: "url", ref: "https://example.com/a/%E5%9B%B3.png?x=1" }, "タスク"),
    ).toBe("図.png");
    expect(artifactFileSegment("https://claude.ai/artifact/QvU2x#clip-1")).toBeNull();
    expect(artifactFileSegment("https://example.com/")).toBeNull();
  });

  it("ref は GitHub の PR なら owner/repo#n、コミットなら持ち主を外した repo@sha7 に縮める", () => {
    expect(
      artifactRefText("commit", "https://github.com/sample-team/quartetto/commit/709f0af262e985ca"),
    ).toBe("quartetto@709f0af");
    expect(artifactRefText("url", "https://github.com/sample-team/quartetto/pull/12")).toBe(
      "PR sample-team/quartetto#12",
    );
    expect(artifactRefText("pr", "sample-team/quartetto#12")).toBe("PR sample-team/quartetto#12");
    expect(artifactRefText("file", "sample-team/nix-config@923848cabc")).toBe("nix-config@923848c");
    expect(artifactRefText("commit", "8962bf4abc")).toBe("8962bf4");
    expect(
      artifactRefText(
        "commit",
        "https://app.diversion.dev/repo/dv.repo.86b4dde2-29ad/commit/dv.commit.181/view",
      ),
    ).toBe("Diversion dv.commit.181");
  });

  it("data の title が無ければ message の最初の行を題にする", () => {
    expect(artifactOwnTitle({ title: "題" })).toBe("題");
    expect(artifactOwnTitle({ message: "\nfix: 直す\n\n本文" })).toBe("fix: 直す");
    expect(artifactOwnTitle({ summary: "要約" })).toBeNull();
    expect(artifactOwnTitle(null)).toBeNull();
  });
});

describe("行の2行目の真ん中", () => {
  it("PR は状態、コミットは短い sha、ほかの URL はホスト", () => {
    expect(artifactPlaceText("pr", "a/b#1", "merged", "題")).toBe("マージ済み");
    expect(artifactPlaceText("pr", "a/b#1", "closed", "題")).toBe("閉じた");
    expect(artifactPlaceText("pr", "a/b#1", "changes_requested", "題")).toBe("レビュー待ち");
    expect(artifactPlaceText("pr", "a/b#1", null, "題")).toBe("レビュー待ち");
    const commit = "https://github.com/sample-team/quartetto/commit/709f0af262e9";
    expect(artifactPlaceText("commit", commit, null, "fix: 直す")).toBe("709f0af");
    expect(artifactPlaceText("doc", "https://claude.ai/artifact/abc", null, "題")).toBe(
      "claude.ai",
    );
    expect(prStateOf(undefined)).toBe("open");
  });

  it("Hub に置いた録画は種類を「録画」とし、ホストを出さない", () => {
    expect(artifactKindLabel("video")).toBe("録画");
    expect(
      artifactPlaceText(
        "video",
        "https://hub.example/v1/media/med_0123456789abcdef",
        null,
        "a.mp4",
      ),
    ).toBeNull();
    expect(artifactPlaceText("video", "https://example.com/a.mp4", null, "a.mp4")).toBe(
      "example.com",
    );
  });

  it("題にもう出ている語は重ねない", () => {
    const commit = "https://github.com/sample-team/quartetto/commit/709f0af262e9";
    expect(artifactPlaceText("commit", commit, null, "quartetto@709f0af")).toBeNull();
    expect(
      artifactPlaceText("doc", "https://claude.ai/artifact/abc", null, "claude.ai/artifact/abc"),
    ).toBeNull();
  });
});

describe("日付の区切り (日本時間)", () => {
  const now = new Date("2026-12-09T04:00:00.000Z"); // 日本時間 12/9 13:00
  it("今日・昨日・M月D日、年が違えば YYYY年M月D日", () => {
    expect(artifactDayLabel("2026-12-08T15:30:00.000Z", now)).toBe("今日"); // 12/9 0:30
    expect(artifactDayLabel("2026-12-08T14:30:00.000Z", now)).toBe("昨日"); // 12/8 23:30
    expect(artifactDayLabel("2026-12-06T03:00:00.000Z", now)).toBe("12月6日");
    expect(artifactDayLabel("2025-12-31T03:00:00.000Z", now)).toBe("2025年12月31日");
  });

  it("並びを変えずに、続く同じ日の行を1つの区切りにまとめる", () => {
    const groups = groupArtifactsByDay(
      [
        { id: "a", created_at: "2026-12-09T03:00:00.000Z" },
        { id: "b", created_at: "2026-12-09T01:00:00.000Z" },
        { id: "c", created_at: "2026-12-08T01:00:00.000Z" },
      ],
      now,
    );
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ["今日", ["a", "b"]],
      ["昨日", ["c"]],
    ]);
  });
});

describe("成果物の画面のルート", () => {
  it("#/artifacts と往復する", () => {
    expect(parseRoute("#/artifacts")).toEqual({ kind: "artifacts" });
    expect(routeHash({ kind: "artifacts" })).toBe("#/artifacts");
  });
});
