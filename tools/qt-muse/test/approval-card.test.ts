import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { manualApproveCandidates } from "../src/approve-choice.js";
import { DriverError, replyBlockedByPermissionCard, saveDiagnosticsTo } from "../src/driver.js";
import { SELECTORS } from "../src/selectors.js";
import {
  buildPermissionNameSets,
  classifyApprovalSurfaces,
  decidePermissionPress,
  permissionButtonMissingMessage,
  permissionCardBelongsToNames,
  permissionCardDomain,
  permissionCardOriginTitle,
  permissionCardPaired,
  permissionCardPresent,
  permissionCardTextHasButtonPair,
  permissionOtherThreadMessage,
  pickPermissionCardText,
  stripBidiMarks,
  toMuseStatus,
} from "../src/state.js";

// 2026-12-12 実測の承認カード (入力欄の上、data-testid="hatch-inline-approval-card")。
// ブラウザを開く承認は「このタスクに許可／常に許可／許可しない」で、
// 以前の候補 (承認する・許可する・一度だけ許可・素の許可) のどれにも当たらなかった
const REAL_CARD_TEXT = [
  "MuseにBrowserを使用してこのウェブサイトを開くを許可しますか？",
  "Museは、OpenRouterのサイトを開き、GitHubまたはGoogle連携によるサインインの準備をします。. このタスクはサイドチャット「Claude Codeの無料API接続設定」から来ています。",
  "このタスクに許可",
  "常に許可",
  "許可しない",
].join("\n");
const REAL_BUTTON_LABELS = ["このタスクに許可", "常に許可", "許可しない"];

describe("入力欄の上の承認カード (2026-12-12 実測の形)", () => {
  it("カードと主ボタンの印で探し、通常の承認では「常に許可」を押さない", () => {
    expect(SELECTORS.approvalCardCss).toBe(
      '[data-testid="hatch-inline-approval-card"]:not([data-hatch-background-approval-surface="true"])',
    );
    expect(SELECTORS.approvalPrimaryCss).toBe('[data-hatch-approval-primary-action="true"]');
    expect(SELECTORS.approvalNameParts[0]).toBe("このタスクに許可");
    expect(SELECTORS.approvalNameParts).not.toContain("常に許可");
    expect(SELECTORS.approvalExactNames).not.toContain("常に許可");
  });

  it("このタスクに許可／常に許可／許可しない の対をカードと読み、本文を取り出す", () => {
    expect(permissionCardPaired([REAL_BUTTON_LABELS])).toBe(true);
    expect(permissionCardPresent(REAL_BUTTON_LABELS)).toBe(true);
    expect(pickPermissionCardText([REAL_BUTTON_LABELS.join("\n"), REAL_CARD_TEXT])).toBe(
      REAL_CARD_TEXT,
    );
  });

  it("A のカードは B のものとして扱わず、B の status は needs_approval にならない", () => {
    expect(permissionCardOriginTitle(REAL_CARD_TEXT)).toBe("Claude Codeの無料API接続設定");
    const namesB = buildPermissionNameSets({
      currentTitle: "別のスレッド",
      otherTitles: ["Claude Codeの無料API接続設定"],
    });
    const namesA = buildPermissionNameSets({
      currentTitle: "Claude Codeの無料API接続設定",
      otherTitles: ["別のスレッド"],
    });
    expect(permissionCardBelongsToNames(REAL_CARD_TEXT, namesB)).toBe(false);
    expect(permissionCardBelongsToNames(REAL_CARD_TEXT, namesA)).toBe(true);
    // driver はほかのスレッドのカードを permissionText に入れないため、B は通常の判定になる
    const status = toMuseStatus({
      stopVisible: true,
      approvalText: null,
      permissionText: permissionCardBelongsToNames(REAL_CARD_TEXT, namesB) ? REAL_CARD_TEXT : null,
      approvalButtonPresent: true,
      messages: ["作業中です。"],
      errorText: null,
      panelStatus: "編集中",
      threadOpenItems: 1,
    });
    expect(status.state).not.toBe("needs_approval");
    expect(status.permission_request).toBeUndefined();
  });

  it("見出しの行が無いカードは宛先のものとして扱う", () => {
    const card = "許可しますか？\n許可する\n許可しない";
    expect(permissionCardOriginTitle(card)).toBeNull();
    expect(
      permissionCardBelongsToNames(card, buildPermissionNameSets({ currentTitle: "別のスレッド" })),
    ).toBe(true);
  });

  it("カードと主ボタンがあれば、パネルが「承認が必要です」でも running でなく needs_approval", () => {
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      permissionText: REAL_CARD_TEXT,
      approvalButtonPresent: true,
      messages: ["OpenRouter のアカウント作成とキー取得をブラウザで進めています。"],
      errorText: null,
      panelStatus: "承認が必要です",
      threadOpenItems: 1,
    });
    expect(status.state).toBe("needs_approval");
    expect(status.permission_request).toBe(REAL_CARD_TEXT);
    expect(status.panel_status).toBe("承認が必要です");
  });
});

// 2026-12-13 実測: ほかのスレッドで承認待ちがあると、同じ testid の背景バナー
// (data-hatch-background-approval-surface="true"、ボタンは「審査」だけ) が入力欄の上に出る
const BANNER_TEXT = "確認が必要なタスクがあります\n\n審査";
// 2026-12-13 実測の本物のカード。本文の所々に双方向分離記号が入る
const SSH_CARD_TEXT = [
  "Museに\u2068SSH\u2069経由で\u2068github\u2069に接続することを許可しますか？",
  "「常に許可」はポート\u206822\u2069の\u2068github\u2069のみを対象とします。",
  "Museは、コードを新しいブランチへプッシュしたいです。. このタスクはサイドチャット「\u2068Hub deploy_waiting の原因調査\u2069」から来ています。",
  "詳細を見る",
  "一度だけ許可",
  "このサイトで常に許可",
  "許可しない",
].join("\n\n");

describe("背景承認バナーと双方向分離記号 (2026-12-13 実測の形)", () => {
  it("審査だけのバナーは許可の求めとせず、reply を止めず status も needs_approval にしない", () => {
    expect(permissionCardTextHasButtonPair(BANNER_TEXT)).toBe(false);
    expect(
      replyBlockedByPermissionCard(
        BANNER_TEXT,
        buildPermissionNameSets({ currentTitle: "Codex のプッシュと再実行を修正" }),
      ),
    ).toBeNull();
    // driver はバナーを permissionText に入れないため、通常の判定になる
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      permissionText: null,
      approvalButtonPresent: false,
      messages: ["作業が済みました。"],
      errorText: null,
      panelStatus: "リンク済み",
      threadOpenItems: 0,
    });
    expect(status.state).not.toBe("needs_approval");
    expect(status.permission_request).toBeUndefined();
  });

  it("記号を取り除いた本文では、発生元の見出しが宛先と一致して reply が止まる", () => {
    const text = stripBidiMarks(SSH_CARD_TEXT);
    expect(text).not.toMatch(/[\u2066-\u2069\u200e\u200f]/);
    expect(permissionCardOriginTitle(text)).toBe("Hub deploy_waiting の原因調査");
    const own = buildPermissionNameSets({
      currentTitle: "Hub deploy_waiting の原因調査",
      otherTitles: ["別のスレッド"],
    });
    const other = buildPermissionNameSets({
      currentTitle: "別のスレッド",
      otherTitles: ["Hub deploy_waiting の原因調査"],
    });
    expect(permissionCardBelongsToNames(text, own)).toBe(true);
    expect(permissionCardBelongsToNames(text, other)).toBe(false);
    expect(permissionCardTextHasButtonPair(text)).toBe(true);
    expect(replyBlockedByPermissionCard(text, own)).toContain(
      "許可のカードが出ているため返信できません",
    );
    expect(replyBlockedByPermissionCard(text, other)).toBeNull();
  });

  it("記号を取り除いた情報共有のカードからも、相手のドメインが読める", () => {
    const card = stripBidiMarks(
      "Museに\u2068googlevideo.com\u2069との情報共有を許可しますか？\n一度だけ許可\nこのサイトで常に許可\n許可しない",
    );
    expect(permissionCardDomain(card)).toBe("googlevideo.com");
  });
});

describe("両方の形のカードの分類と持ち主の判定", () => {
  const ownNames = buildPermissionNameSets({
    currentTitle: "SSH github:22 自動承認の原因調査",
    otherTitles: ["別のスレッド"],
    ownPanelTitles: ["SSH 許可カードを自動承認表に合わせる"],
    otherPanelTitles: ["ほかの作業"],
  });
  const cardFrom = (origin: string) =>
    `MuseにSSH経由でgithubに接続することを許可しますか？\nこのタスクはサイドチャット「${origin}」から来ています。\n一度だけ許可\nこのサイトで常に許可\n許可しない`;
  const labels = ["一度だけ許可", "このサイトで常に許可", "許可しない"];

  it("背景の形でもボタンの対があり発生元が見出しと一致すれば自分の求め", () => {
    const found = classifyApprovalSurfaces(
      [{ background: true, text: cardFrom("SSH github:22 自動承認の原因調査"), labels }],
      ownNames,
    );
    expect(found.ownCardText).toContain("許可しますか？");
    expect(found.otherCardText).toBeNull();
  });

  it("2 ターン目の作業名が帰属確定したパネル項目の題名と一致すれば自分の求め", () => {
    const found = classifyApprovalSurfaces(
      [{ background: false, text: cardFrom("SSH 許可カードを自動承認表に合わせる"), labels }],
      ownNames,
    );
    expect(found.ownCardText).toContain("許可しますか？");
  });

  it("通常の形で発生元が一致すれば自分の求め (回帰)", () => {
    const found = classifyApprovalSurfaces(
      [{ background: false, text: REAL_CARD_TEXT, labels: REAL_BUTTON_LABELS }],
      buildPermissionNameSets({ currentTitle: "Claude Codeの無料API接続設定" }),
    );
    expect(found.ownCardText).toBe(REAL_CARD_TEXT);
  });

  it("発生元がどの集まりとも一致しなければ宛先のものとする", () => {
    expect(permissionCardBelongsToNames(cardFrom("知らない作業名"), ownNames)).toBe(true);
    const found = classifyApprovalSurfaces(
      [{ background: true, text: cardFrom("知らない作業名"), labels }],
      ownNames,
    );
    expect(found.ownCardText).toContain("許可しますか？");
  });

  it("審査だけのバナーは求めにしない", () => {
    const found = classifyApprovalSurfaces(
      [{ background: true, text: BANNER_TEXT, labels: ["審査"] }],
      ownNames,
    );
    expect(found.ownCardText).toBeNull();
    expect(found.otherCardText).toBeNull();
  });

  it("発生元がほかのスレッドの見出しと一致すれば捨てる", () => {
    const found = classifyApprovalSurfaces(
      [{ background: false, text: cardFrom("別のスレッド"), labels }],
      ownNames,
    );
    expect(found.ownCardText).toBeNull();
    expect(found.otherCardText).toContain("許可しますか？");
  });

  it("発生元がほかのスレッドに帰属確定したパネル項目の題名と一致すれば捨てる", () => {
    const found = classifyApprovalSurfaces(
      [{ background: true, text: cardFrom("ほかの作業"), labels }],
      ownNames,
    );
    expect(found.ownCardText).toBeNull();
    expect(found.otherCardText).toContain("許可しますか？");
  });

  it("背景のバナーと別スレッドの本物のカードが同時に出てもバナーに隠されず持ち主で捨てる", () => {
    const found = classifyApprovalSurfaces(
      [
        { background: true, text: BANNER_TEXT, labels: ["審査"] },
        { background: false, text: cardFrom("別のスレッド"), labels },
      ],
      ownNames,
    );
    expect(found.ownCardText).toBeNull();
    expect(found.otherCardText).toContain("許可しますか？");
  });

  it("発生元が自分の集まりと他人の集まりの両方にあれば自分のものとする", () => {
    const names = buildPermissionNameSets({
      currentTitle: "同じ名前",
      otherTitles: ["同じ名前"],
      otherPanelTitles: ["同じ名前"],
    });
    expect(names.other).not.toContain("同じ名前");
    expect(permissionCardBelongsToNames(cardFrom("同じ名前"), names)).toBe(true);
  });
});

describe("approve・deny の持ち主判定", () => {
  const names = buildPermissionNameSets({
    currentTitle: "宛先スレッド",
    otherTitles: ["別のスレッド"],
    ownPanelTitles: ["宛先の作業名"],
    otherPanelTitles: ["ほかの作業名"],
  });
  const cardFrom = (origin: string | null) =>
    [
      "MuseにBrowserを使用してこのウェブサイトを開くを許可しますか？",
      ...(origin ? [`このタスクはサイドチャット「${origin}」から来ています。`] : []),
      "このタスクに許可",
      "常に許可",
      "許可しない",
    ].join("\n");
  const surface = (origin: string | null) => ({
    background: false,
    text: cardFrom(origin),
    labels: REAL_BUTTON_LABELS,
  });
  const cases = [
    {
      name: "approve",
      missingName: "承認",
      candidatesForCard: (cardText: string) => manualApproveCandidates(cardText),
      buttonLabel: "このタスクに許可",
    },
    {
      name: "deny",
      missingName: "許可しない",
      candidatesForCard: () => SELECTORS.denyNameParts.map((part) => ({ part, exact: false })),
      buttonLabel: "許可しない",
    },
  ] as const;

  for (const { name, missingName, candidatesForCard, buttonLabel } of cases) {
    it(`${name}: 自分の作業名のカードは押す`, () => {
      const decision = decidePermissionPress([surface("宛先の作業名")], names, candidatesForCard);
      expect(decision.kind).toBe("press");
      if (decision.kind === "press") expect(decision.buttonLabel).toBe(buttonLabel);
      const byTitle = decidePermissionPress([surface("宛先スレッド")], names, candidatesForCard);
      expect(byTitle.kind).toBe("press");
    });

    it(`${name}: 持ち主を決められないカードは押す`, () => {
      expect(
        decidePermissionPress([surface("知らない作業名")], names, candidatesForCard).kind,
      ).toBe("press");
      expect(decidePermissionPress([surface(null)], names, candidatesForCard).kind).toBe("press");
    });

    it(`${name}: ほかのスレッドの名前だけのカードは押さずにエラーになる`, () => {
      const decision = decidePermissionPress([surface("別のスレッド")], names, candidatesForCard);
      expect(decision.kind).toBe("other");
      if (decision.kind === "other") {
        expect(decision.originTitle).toBe("別のスレッド");
        const message = permissionOtherThreadMessage(
          missingName,
          decision.originTitle,
          decision.cardText,
        );
        expect(message).toContain("押しません");
        expect(message).toContain("別のスレッド「別のスレッド」");
      }
      expect(decidePermissionPress([surface("ほかの作業名")], names, candidatesForCard).kind).toBe(
        "other",
      );
    });
  }

  it("ほかのカードが先にあっても、自分のカードのボタンを選ぶ", () => {
    const decision = decidePermissionPress(
      [surface("別のスレッド"), surface("宛先の作業名")],
      names,
      (cardText) => manualApproveCandidates(cardText),
    );
    expect(decision.kind).toBe("press");
    if (decision.kind === "press") expect(decision.surfaceIndex).toBe(1);
  });
});

describe("承認ボタンが見つからないときの理由分け", () => {
  it("求めが画面のどこにも無ければ、そう書く", () => {
    const message = permissionButtonMissingMessage({
      label: "承認",
      targetCardText: null,
      otherThreadCard: null,
      panelStatus: "リンク済み",
    });
    expect(message).toContain("承認ボタンが見つかりません");
    expect(message).toContain("承認の求めが画面のどこにもありません");
  });

  it("指定スレッドに求めはあるのにボタンが見えなければ、求めの中身を書く", () => {
    const message = permissionButtonMissingMessage({
      label: "承認",
      targetCardText: REAL_CARD_TEXT,
      otherThreadCard: null,
      panelStatus: "承認が必要です",
    });
    expect(message).toContain("指定したスレッドに承認の求めはあります");
    expect(message).toContain("OpenRouterのサイトを開き");
  });

  it("別のスレッドに求めがあれば、その見出しと中身を書く", () => {
    const message = permissionButtonMissingMessage({
      label: "承認",
      targetCardText: null,
      otherThreadCard: { title: "Claude Codeの無料API接続設定", text: REAL_CARD_TEXT },
      panelStatus: "承認が必要です",
    });
    expect(message).toContain("別のスレッド「Claude Codeの無料API接続設定」");
    expect(message).toContain("OpenRouterのサイトを開き");
  });

  it("パネルだけ承認が必要でカードが見えなければ、どのスレッドか分からないと書く", () => {
    const message = permissionButtonMissingMessage({
      label: "承認",
      targetCardText: null,
      otherThreadCard: null,
      panelStatus: "承認が必要です",
    });
    expect(message).toContain("どのスレッドの求めか分かりません");
    expect(message).not.toContain("どこにもありません");
  });
});

describe("診断の保存 (撮影と DOM)", () => {
  it("両方書けたときだけ、実在する保存先を返す", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-diag-"));
    const result = await saveDiagnosticsTo(dir, "approve", {
      screenshot: async ({ path }) => writeFileSync(path, "png-bytes"),
      content: async () => "<html>承認カード</html>",
    });
    expect(result.failure).toBeUndefined();
    const [png, html] = (result.path ?? "").split(" と ");
    expect(png).toBeTruthy();
    expect(html).toBeTruthy();
    expect(existsSync(png as string)).toBe(true);
    expect(existsSync(html as string)).toBe(true);
    expect(readFileSync(html as string, "utf8")).toContain("承認カード");
  });

  it("書けなければ保存先を返さず、エラーの文に失敗したことを書く", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-diag-"));
    const result = await saveDiagnosticsTo(dir, "approve", {
      screenshot: async () => {
        throw new Error("screenshot failed");
      },
      content: async () => "<html></html>",
    });
    expect(result.path).toBeUndefined();
    expect(result.failure).toContain("screenshot failed");
    const err = new DriverError("承認ボタンが見つかりません", result);
    expect(err.diagnostics).toBeUndefined();
    expect(err.message).toContain("診断の保存に失敗しました: screenshot failed");
    expect(err.message).not.toContain(dir);
  });

  it("空のファイルしか書けなければ失敗として扱う", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-diag-"));
    const result = await saveDiagnosticsTo(dir, "approve", {
      screenshot: async ({ path }) => writeFileSync(path, ""),
      content: async () => "<html></html>",
    });
    expect(result.path).toBeUndefined();
    expect(result.failure).toContain("書けていません");
  });
});
