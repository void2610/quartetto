import { describe, expect, it } from "vitest";
import { NEW_PROJECT, activityLine, parseRoute, routeHash } from "../src/index.js";
import { leaseActivityFor } from "../src/pure/worker-progress.js";

describe("画面と作業の文言", () => {
  it("完了報告の書き出しで直前の進捗や時刻を上書きしない", () => {
    const prev = { activityText: "検証中", lastActivityAt: "2026-12-10T02:00:00Z" };
    for (const note of [
      "```qt-report",
      'qt-report\n{"status":"done"}',
      "Muse のスレッド: ```qt-report",
    ]) {
      expect(leaseActivityFor({ state: "working", note }, prev, new Date())).toEqual({
        activity_text: prev.activityText,
        last_activity_at: prev.lastActivityAt,
      });
    }
    expect(activityLine("qt-report の内容を検証中です")).toBe("qt-report の内容を検証中です");
  });

  it("activityLine は先頭の行を1行に寄せ、Muse の接頭辞を外し、120字で切る", () => {
    expect(activityLine("Muse のスレッド: テストを  書いています\n次の行")).toBe(
      "テストを 書いています",
    );
    expect(activityLine("  \n  最初の行です")).toBe("最初の行です");
    expect(activityLine("")).toBeNull();
    expect(activityLine(null)).toBeNull();
    for (const line of [
      "Authorization: Bearer example",
      "qtd_abc123",
      "export QT_HUB_TOKEN=example",
      "API_KEY=example",
      "ghp_example",
    ]) {
      expect(activityLine(line)).toBe("認証情報を含む操作");
    }
    expect(activityLine("あ".repeat(130))).toHaveLength(120);
  });
  it("画面の URL と往復し、知らない URL では概況を開く", () => {
    for (const route of [
      { kind: "overview" },
      { kind: "machines" },
      { kind: "machines", hostId: "mac-a/1" },
      { kind: "ai" },
      { kind: "projects" },
      { kind: "projects", projectId: "game-a" },
      { kind: "projects", projectId: NEW_PROJECT },
      { kind: "quartetto" },
      { kind: "settings" },
    ] as const)
      expect(parseRoute(routeHash(route))).toEqual(route);
    for (const hash of ["", "#", "#/tasks/tsk_1", "#/machines/%ZZ", "#/projects/%ZZ"])
      expect(parseRoute(hash)).toEqual({ kind: "overview" });
  });
});
