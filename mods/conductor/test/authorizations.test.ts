import { describe, expect, it } from "vitest";
import {
  createAuthorization,
  findAuthorization,
  isHumanUtterance,
  pruneAuthorizations,
  revokeAuthorizations,
  validateQuote,
} from "../src/authorizations.js";

const now = new Date("2026-11-28T03:00:00.000Z");
const utterances = [
  {
    id: "utt_1",
    text: "そのバグを直して、ついでに push までやってください",
    at: now.toISOString(),
  },
  {
    id: "utt_2",
    text: "古い指示の原文はこちらです",
    at: new Date(now.getTime() - 61 * 60_000).toISOString(),
  },
];

describe("許可 (7.3, FIX-23)", () => {
  it("作成: 期限は30分、scope と引用と発言 id を持つ", () => {
    const auth = createAuthorization("write", "そのバグを直して", "utt_1", now);
    expect(new Date(auth.expires_at).getTime() - now.getTime()).toBe(30 * 60_000);
    expect(auth.scope).toBe("write");
    expect(auth.utterance_id).toBe("utt_1");
  });

  it("scope が合う有効な許可だけ見つかる。期限切れは使えない", () => {
    const auth = createAuthorization("external", "そのバグを直して", "utt_1", now);
    expect(findAuthorization([auth], "external", now)?.id).toBe(auth.id);
    expect(findAuthorization([auth], "write", now)).toBeNull();
    const later = new Date(now.getTime() + 31 * 60_000);
    expect(findAuthorization([auth], "external", later)).toBeNull();
    expect(pruneAuthorizations([auth], later)).toEqual([]);
  });

  it("取り消し: id 指定と all (MD-04)", () => {
    const a = createAuthorization("write", "そのバグを直して", "utt_1", now);
    const b = createAuthorization("external", "そのバグを直して", "utt_1", now);
    expect(revokeAuthorizations([a, b], a.id)).toEqual([b]);
    expect(revokeAuthorizations([a, b], "all")).toEqual([]);
  });
});

describe("引用の検証 (MD-03)", () => {
  it("実在する発言の部分文字列なら通る", () => {
    const verdict = validateQuote(utterances, "そのバグを直して、ついでに", now);
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.utterance.id).toBe("utt_1");
  });

  it("存在しない引用は拒否", () => {
    const verdict = validateQuote(utterances, "言っていない指示の原文です", now);
    expect(verdict.ok).toBe(false);
  });

  it("10文字未満の引用は拒否", () => {
    const verdict = validateQuote(utterances, "直して", now);
    expect(verdict.ok).toBe(false);
  });

  it("60分より前の発言からの引用は拒否", () => {
    const verdict = validateQuote(utterances, "古い指示の原文はこちらです", now);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain("60分");
  });

  it("[qt-wake] は人間の発言に数えない", () => {
    expect(isHumanUtterance("composer", "[qt-wake] 確認してください")).toBe(false);
    expect(isHumanUtterance("bridge", "[qt-wake] 確認してください")).toBe(false);
    expect(isHumanUtterance("composer", "普通の指示です")).toBe(true);
    expect(isHumanUtterance("plugin", "普通の指示です")).toBe(false);
  });

  it("V-22: 端末の入力 (composer) と Remote Control 経由のスマホや Web (bridge) を人間の発言にする", () => {
    expect(isHumanUtterance("composer", "普通の指示です")).toBe(true);
    expect(isHumanUtterance("bridge", "普通の指示です")).toBe(true);
    expect(isHumanUtterance("bridge", "")).toBe(false);
  });

  it("V-22: 人間が打ったのでない発言 (他のセッション、予約、通知、プラグインなど) は数えない", () => {
    for (const kind of [
      "plugin",
      "peer",
      "peer-send-message",
      "scheduled-trigger",
      "task-notification",
      "coordinator",
      "channel",
      "sdk",
      "projects-relay",
      "observer",
      "observer-activity",
      "auto-continuation",
      "unclassified",
      "slack-ping",
      "Bridge",
      "",
    ]) {
      expect(isHumanUtterance(kind, "普通の指示です"), kind).toBe(false);
    }
  });
});
