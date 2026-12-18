import { expect, it } from "vitest";
import type { RawBubble, RawWindow } from "../src/driver.js";
import { freshHumanReply } from "../src/reply-landed.js";

const instruction =
  "同じ作業を続けて長い説明の後も丁寧に検証し、指定の作業ブランチと検証結果を、最後に必ず報告してください";
const old = "already-persisted";
const anchor = "previous-response";
const next = "latest-user-message";
const row = (itemId: string | null, text: string, messageRole = "user"): RawBubble => ({
  itemId,
  text,
  messageRole,
  userMarker: messageRole === "user",
  hasProse: messageRole === "assistant",
  imageId: null,
});
const baseline = [old, anchor];
const view = (...newRows: RawBubble[]): RawWindow => ({
  order: [...baseline, ...newRows.flatMap((r) => (r.itemId ? [r.itemId] : []))],
  raw: [row(old, instruction), row(anchor, "前の回答", "assistant"), ...newRows],
});

it("古い同文だけが再読み込み後に残っても、新しい配送と誤認しない", () => {
  expect(freshHumanReply(baseline, view(row(next, instruction)), instruction)).toBe(true);
  expect(freshHumanReply(baseline, view(), instruction)).toBe(false);
});

it("全体が一致する新しい本人の発言と送信前の基準行が必要", () => {
  expect(freshHumanReply(baseline, view(row(next, `${instruction} ではない`)), instruction)).toBe(
    false,
  );
  expect(freshHumanReply(baseline, view(row(next, instruction, "assistant")), instruction)).toBe(
    false,
  );
  expect(freshHumanReply(baseline, view(row(null, instruction)), instruction)).toBe(false);
  expect(
    freshHumanReply(baseline, { order: [next], raw: [row(next, instruction)] }, instruction),
  ).toBe(false);
  expect(freshHumanReply([], view(row(next, instruction)), instruction)).toBe(false);
});
