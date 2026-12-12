import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DriverError, saveDiagnosticsTo } from "../src/driver.js";
import { SELECTORS } from "../src/selectors.js";
import {
  permissionButtonMissingMessage,
  permissionCardBelongsTo,
  permissionCardOriginTitle,
  permissionCardPaired,
  permissionCardPresent,
  pickPermissionCardText,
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
    expect(SELECTORS.approvalCardCss).toBe('[data-testid="hatch-inline-approval-card"]');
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
    expect(permissionCardBelongsTo(REAL_CARD_TEXT, "別のスレッド")).toBe(false);
    expect(permissionCardBelongsTo(REAL_CARD_TEXT, "Claude Codeの無料API接続設定")).toBe(true);
    // driver はほかのスレッドのカードを permissionText に入れないため、B は通常の判定になる
    const status = toMuseStatus({
      stopVisible: true,
      approvalText: null,
      permissionText: permissionCardBelongsTo(REAL_CARD_TEXT, "別のスレッド")
        ? REAL_CARD_TEXT
        : null,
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
    expect(permissionCardBelongsTo(card, "別のスレッド")).toBe(true);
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
