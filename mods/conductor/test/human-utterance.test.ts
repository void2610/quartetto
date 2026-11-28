import { describe, expect, it } from "vitest";
import { isHumanUtterance } from "../src/utterances.js";

describe("人間の発言の判定 (UT-01)", () => {
  it("[qt-wake] は人間の発言に数えない", () => {
    expect(isHumanUtterance("composer", "[qt-wake] 確認してください")).toBe(false);
    expect(isHumanUtterance("bridge", "[qt-wake] 確認してください")).toBe(false);
    expect(isHumanUtterance("composer", "普通の指示です")).toBe(true);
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
      "unclassified",
      "Bridge",
      "",
    ]) {
      expect(isHumanUtterance(kind, "普通の指示です"), kind).toBe(false);
    }
  });
});
