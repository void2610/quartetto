import { afterEach, expect, it, vi } from "vitest";
import { createActionSender, readAction } from "../src/console-actions.js";

afterEach(() => vi.unstubAllGlobals());

it("ボタンとメニューで同じ操作と対象だけを受け取る", () => {
  const button = document.createElement("button");
  Object.assign(button.dataset, { action: "answer", ref: "a", text: "答え" });
  expect(readAction(button.dataset)).toEqual({ action: "answer", ref: "a", text: "答え" });
  for (const data of [
    null,
    { action: "go" },
    { action: "unknown", ref: "a" },
    { action: "note", ref: "a", text: 1 },
    { action: "task-note-open", ref: "a" },
  ]) {
    expect(readAction(data)).toBeNull();
  }
});

it("失敗の理由を返し、再試行が通ったときだけ更新する", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ error: { message: "失敗" } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ id: "m" }));
  vi.stubGlobal("fetch", fetch);
  const refresh = vi.fn();
  const report = vi.fn();
  const send = createActionSender(refresh, report);
  const command = { action: "go", ref: "task" } as const;
  await send(command);
  expect(refresh).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith(command, "失敗");
  await send(command);
  await send(command);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("判断の取り消しは専用 API を使い、本文のないエラーも表示する", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const refresh = vi.fn();
  const report = vi.fn();
  const command = { action: "unanswer", ref: "question" } as const;
  await createActionSender(refresh, report)(command);
  expect(fetch).toHaveBeenCalledWith(
    "/api/unanswer",
    expect.objectContaining({ body: JSON.stringify({ ref: "question" }) }),
  );
  expect(report).toHaveBeenCalledWith(command, "409");
  expect(refresh).not.toHaveBeenCalled();
});
