import { expect, it } from "vitest";
import type { ConsoleSnapshot, ConsoleTaskLastStart } from "../src/pure/console.js";
import { taskStartNote } from "../src/pure/console.js";

const snapshot = {
  agents: [{ id: "codex", name: "Codex", kind: "codex", pool_id: "pool" }],
  pools: [
    {
      id: "pool",
      usage: {
        measured_at: "2026-01-01T00:00:00Z",
        windows: [
          { kind: "five_hour", percent_used: 10, resets_at: "2026-01-01T03:00:00Z" },
          { kind: "seven_day", percent_used: 100, resets_at: "2026-01-03T04:40:00Z" },
        ],
      },
    },
  ],
} as unknown as ConsoleSnapshot;
const note = (status: string, start?: Partial<ConsoleTaskLastStart>) =>
  taskStartNote(
    {
      status,
      ...(start
        ? { last_start: { status: "", reason: null, kind: "codex", report_status: null, ...start } }
        : {}),
    },
    snapshot,
  );

it("開始を待つタスクは、待っている理由を示す", () => {
  expect(note("open", { status: "queued", reason: "usage_exhausted" })).toEqual({
    kind: "waiting",
    label: "開始待ち",
    note: "Codex の利用枠が上限です。1/3 13:40 に戻ります",
  });
  expect(note("open", { status: "queued", reason: "no_codex_candidate" })?.note).toBe(
    "条件に合うマシンがありません",
  );
  expect(note("open", { status: "queued" })?.note).toBe("マシンの割り当てを待っています");
});

it("報告だけで終わったタスクと、始められなかったタスクを分ける", () => {
  expect(note("interrupted", { status: "finished", report_status: "done" })).toMatchObject({
    kind: "reported",
    label: "報告のみ",
  });
  expect(note("interrupted", { status: "failed", reason: "unity_slots_full: mac-a で…" })).toEqual({
    kind: "failed",
    label: "中断",
    note: "Unity の枠がいっぱいで始めませんでした",
  });
  expect(note("interrupted", { status: "failed", reason: "muse_not_sent:composer" })?.note).toBe(
    "Muse に送れませんでした。送り直せます",
  );
});

it("起動依頼の無いタスクや、進んでいるタスクには添えない", () => {
  expect(note("open")).toBeNull();
  expect(note("in_progress", { status: "queued" })).toBeNull();
  expect(note("review", { status: "finished", report_status: "done" })).toBeNull();
});
