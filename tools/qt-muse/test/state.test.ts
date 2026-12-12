import { describe, expect, it } from "vitest";
import {
  approveBlockedReason,
  approveSiteBlockedReason,
  autoApproveBlockedReason,
  buttonLabelMatches,
  detectMuseError,
  museErrorInMessages,
  permissionCardPaired,
  permissionCardPresent,
  pickPermissionCardText,
  toMuseStatus,
} from "../src/state.js";

const ERROR_TEXT = "回答中に問題が発生しました。もう一度お試しください。";
const CARD_TEXT =
  "Muse にこのファイルをアップロードして公開リンクを作成を許可しますか？\n許可する\n許可しない";

describe("Muse 側の応答エラーの検出", () => {
  it("実測の文を検出し、その行を返す", () => {
    expect(detectMuseError(ERROR_TEXT)).toBe(ERROR_TEXT);
    expect(detectMuseError(`作業の途中です\n${ERROR_TEXT}`)).toBe(ERROR_TEXT);
  });

  it("同種の英語のエラーも検出する", () => {
    expect(detectMuseError("Something went wrong while generating a response.")).toContain(
      "Something went wrong",
    );
    expect(detectMuseError("An error occurred while generating a response")).toContain(
      "error occurred",
    );
  });

  it("通常の発言や Conductor の発言の引用はエラーとみなさない", () => {
    expect(detectMuseError("問題が発生したので直しました")).toBeNull();
    expect(museErrorInMessages(["作業中です", "直しました"])).toBeNull();
    expect(museErrorInMessages([`自分:\n${ERROR_TEXT} と出たら続きを頼むこと`])).toBeNull();
    expect(museErrorInMessages(["古い発言", ERROR_TEXT])).toBe(ERROR_TEXT);
  });

  it("toMuseStatus は muse_error として failed と分けて返す", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      permissionText: null,
      messages: ["途中まで進みました", ERROR_TEXT],
      errorText: null,
    });
    expect(status.state).toBe("muse_error");
    expect(status.muse_error).toBe(ERROR_TEXT);
  });

  it("errorText で渡されたエラーも muse_error になる", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: ["a"],
      errorText: ERROR_TEXT,
    });
    expect(status.state).toBe("muse_error");
    expect(status.muse_error).toBe(ERROR_TEXT);
  });
});

describe("許可のカードの検出", () => {
  it("カードがあれば needs_approval で、求めている内容の文ごと返す", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      permissionText: CARD_TEXT,
      approvalButtonPresent: true,
      messages: [ERROR_TEXT],
      errorText: null,
    });
    // カードが出ている間は返信が入らないため、エラーよりカードが優先する
    expect(status.state).toBe("needs_approval");
    expect(status.permission_request).toBe(CARD_TEXT);
    expect(status.approval_request).toBe(CARD_TEXT);
  });

  it("カードでない通常の承認は permission_request を付けない", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: "承認を求められています (承認する)",
      approvalButtonPresent: true,
      messages: ["a"],
      errorText: null,
    });
    expect(status.state).toBe("needs_approval");
    expect(status.permission_request).toBeUndefined();
  });

  it("buttonLabelMatches の exact は素の「許可」だけに当たり、「このサイトで常に許可」には当たらない", () => {
    const labels = ["許可", "このサイトで常に許可", "承認しない"];
    expect(labels.filter((l) => buttonLabelMatches(l, "許可", true))).toEqual(["許可"]);
    expect(buttonLabelMatches(" 許可 ", "許可", true)).toBe(true);
    expect(labels.filter((l) => buttonLabelMatches(l, "許可", false))).toEqual([
      "許可",
      "このサイトで常に許可",
    ]);
  });

  it("approveBlockedReason は apple.com へのサインインの許可だけを押さない", () => {
    const apple =
      "エージェントが、保存済みのログイン情報を使用して\u2068apple.com\u2069にサインインすることをリクエストしています。";
    expect(approveBlockedReason(apple)).toContain("apple.com");
    expect(
      approveBlockedReason(
        "保存済みのログイン情報を使用して github.com にサインインすることをリクエストしています",
      ),
    ).toBeNull();
    expect(approveBlockedReason("コマンドの実行を許可しますか")).toBeNull();
    expect(approveBlockedReason(null)).toBeNull();
  });

  it("pickPermissionCardText は「一度だけ許可／このサイトで常に許可」のカードの本文を選ぶ", () => {
    const buttons = "一度だけ許可\nこのサイトで常に許可\n許可しない";
    const card = `Museに\u2068googlevideo.com\u2069との情報共有を許可しますか？\n説明\n${buttons}`;
    expect(
      pickPermissionCardText(["許可しない", buttons, card, `${"前の発言".repeat(300)}\n${card}`]),
    ).toBe(card);
  });

  it("approveSiteBlockedReason は、指定のドメインそのものの情報共有のカードだけを通す", () => {
    const card = (d: string) =>
      `Museに\u2068${d}\u2069との情報共有を許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない`;
    expect(approveSiteBlockedReason(card("googlevideo.com"), "googlevideo.com")).toBeNull();
    expect(
      approveSiteBlockedReason(card("googlevideo.com.example.net"), "googlevideo.com"),
    ).toContain("googlevideo.com.example.net");
    expect(approveSiteBlockedReason(card("example.net"), "googlevideo.com")).not.toBeNull();
    expect(
      approveSiteBlockedReason(
        "保存済みのログイン情報を使用して\u2068googlevideo.com\u2069にサインインすることをリクエストしています",
        "googlevideo.com",
      ),
    ).toContain("サインイン");
    expect(approveSiteBlockedReason(null, "googlevideo.com")).not.toBeNull();
  });

  it("autoApproveBlockedReason は、表にある github への SSH のカードだけを通す", () => {
    const github =
      "MuseにSSH経由でgithubに接続することを許可しますか？ 「常に許可」はポート22のgithubのみを対象とします。 MuseはGitHubに接続してリポジトリ操作を行いたいと考えています。. このタスクはサイドチャット「Console 画面比較画像を作成」から来ています。 詳細を見る 一度だけ許可 このサイトで常に許可 許可しない";
    expect(autoApproveBlockedReason(github)).toBeNull();
    // Cloudflare の execute など表に無い求めは、「一度だけ許可」も含め押さない
    expect(
      autoApproveBlockedReason(
        "Muse に Cloudflare で execute を実行することを許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
      ),
    ).toContain("自動で押してよい表に無い");
    expect(autoApproveBlockedReason(null)).toContain("自動で押してよい表に無い");
  });

  it("permissionCardPresent は許可/拒否のボタンが残っているかを見る", () => {
    expect(permissionCardPresent(["許可する", "許可しない"])).toBe(true);
    expect(permissionCardPresent(["許可しない"])).toBe(true);
    expect(permissionCardPresent(["停止", "送信"])).toBe(false);
    expect(permissionCardPresent([])).toBe(false);
  });

  it("pickPermissionCardText はボタン2つだけの枠を飛ばし、本文を持つ祖先の文を返す (2026-12-08 実測の並び)", () => {
    const body =
      "Museにこのファイルをアップロードし、公開リンクを作成するを許可しますか？\nファイル\nbodycam_reel_after.mp4\n許可する\n許可しない";
    expect(
      pickPermissionCardText([
        "許可しない",
        "許可しない",
        "許可する\n許可しない",
        "許可する\n許可しない",
        body,
      ]),
    ).toBe(body);
    expect(pickPermissionCardText(["許可しない", "許可する\n許可しない"])).toBe(
      "許可する\n許可しない",
    );
    expect(pickPermissionCardText([])).toBeNull();
  });
});

describe("承認ボタンの実在の確かめ", () => {
  it("承認ボタンが無ければ needs_approval を返さない", () => {
    // 2026-12-12: needs_approval を返したが承認ボタンが見つからず承認に失敗し、running に戻った
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: "承認を求められています (承認する)",
      permissionText: CARD_TEXT,
      approvalButtonPresent: false,
      messages: ["作業中です"],
      errorText: null,
      panelStatus: "リンク済み",
      threadOpenItems: 1,
    });
    expect(status.state).toBe("running");
    expect(status.approval_request).toBeUndefined();
  });

  it("承認ボタンがあれば needs_approval を返す", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      permissionText: CARD_TEXT,
      approvalButtonPresent: true,
      messages: ["作業中です"],
      errorText: null,
    });
    expect(status.state).toBe("needs_approval");
    expect(status.permission_request).toBe(CARD_TEXT);
  });

  it("ボタンの実在が未確認なら needs_approval を返さない", () => {
    const status = toMuseStatus({
      stopVisible: true,
      approvalText: null,
      permissionText: CARD_TEXT,
      messages: ["作業中です"],
      errorText: null,
    });
    expect(status.state).toBe("running");
  });

  it("許可と拒否が同じ枠に対であるときだけカードと読む", () => {
    expect(permissionCardPaired([["許可しない"], ["許可する", "許可しない"]])).toBe(true);
    expect(permissionCardPaired([["許可する"], ["許可しない"]])).toBe(false);
    expect(permissionCardPaired([["許可", "拒否する"]])).toBe(true);
    expect(permissionCardPaired([["許可しない"]])).toBe(false);
  });
});

describe("status の sent_ats", () => {
  it("照合に使った時刻の並びを、どの状態でもそのまま返す", () => {
    const base = {
      stopVisible: false,
      approvalText: null,
      messages: ["作業中です"],
      errorText: null,
      sentAts: ["16:14", "15:50", "15:48"],
    };
    expect(toMuseStatus({ ...base, stopVisible: true }).sent_ats).toEqual([
      "16:14",
      "15:50",
      "15:48",
    ]);
    expect(toMuseStatus(base).sent_ats).toEqual(["16:14", "15:50", "15:48"]);
    expect(
      toMuseStatus({ ...base, permissionText: CARD_TEXT, approvalButtonPresent: true }).sent_ats,
    ).toEqual(["16:14", "15:50", "15:48"]);
    // 未指定なら付けない
    const { sentAts: _unused, ...without } = base;
    expect(toMuseStatus(without)).not.toHaveProperty("sent_ats");
  });
});

describe("吹き出しに分かれた Muse の応答の報告", () => {
  const report = {
    lease_id: "lse_a9a897390b9c4aa8",
    task_id: "tsk_baea7b26606a4faf",
    status: "done",
    summary: "#758 と関係の無い揺れ",
    pr: null,
    branch: null,
    questions: [],
    artifacts: [],
  };
  // 12/4 の #758 の実測: 報告のある吹き出しの後に、報告の無い吹き出しが続いた
  const withReport = `調べました。\n\nqt-report\n${JSON.stringify(report, null, 2)}`;

  it("最後の吹き出しに報告が無くても、指示書より後の吹き出しの報告を読む", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: ["自分:\n指示書", withReport, "以上より、修正は入れておりません。"],
      errorText: null,
      panelStatus: "リンク済み",
    });
    expect(status.state).toBe("done");
    expect(status.report?.summary).toBe("#758 と関係の無い揺れ");
  });

  it("指示書より前の報告は読まない", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: [withReport, "自分:\n再実行してください", "再実行を始めました。"],
      errorText: null,
      panelStatus: "リンク済み",
    });
    expect(status.state).toBe("done");
    expect(status.report).toBeNull();
  });

  it("このスレッドの済んでいない項目があれば、報告が無くても running で返す", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: ["自分:\n指示書", "verify を待っています。"],
      errorText: null,
      panelStatus: "リンク済み",
      threadOpenItems: 1,
    });
    expect(status.state).toBe("running");
    expect(status.thread_open_items).toBe(1);
    expect(status.thread_item_running).toBe(true);
  });
});

describe("番号を書き落とした Muse の報告", () => {
  // 12/10 の実測: 差し戻しへの報告に lease_id と task_id が無く、報告と読まれず作業中に見えた
  const short =
    '親指を直しました\n\nqt-report\n{"status":"done","summary":"親指の目標点の直し：dv.commit.165"}';
  const owner = { lease_id: "lse_169893db7aac4b4d", task_id: "tsk_6ba084c3f8ab40fd" };

  it("スレッドの lease が分かっていれば、その番号で補って報告を読む", () => {
    const status = toMuseStatus({
      owner,
      stopVisible: false,
      approvalText: null,
      messages: ["自分:\n親指だけを差し戻します", short],
      errorText: null,
      panelStatus: "リンク済み",
    });
    expect(status.state).toBe("done");
    expect(status.report).toMatchObject({ ...owner, status: "done" });
  });

  it("lease が分からなければ、番号の無い報告は読まない", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: ["自分:\n親指だけを差し戻します", short],
      errorText: null,
      panelStatus: "リンク済み",
    });
    expect(status.report).toBeNull();
  });
});
