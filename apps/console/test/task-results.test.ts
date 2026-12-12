import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { notifyTaskResult, useTaskResult } from "../src/task-results.js";

it("同じ操作でもタスクが違えば受けず、画面を離れた後は受け取らない", () => {
  const receive = vi.fn();
  const { rerender, unmount } = renderHook((id: string) => useTaskResult("go", id, receive), {
    initialProps: "task-a",
  });
  act(() => notifyTaskResult("go", "task-a", { state: "sending" }));
  rerender("task-b");
  act(() => {
    notifyTaskResult("go", "task-a", { state: "sent" });
    notifyTaskResult("note", "task-b", { state: "sent", text: "返信" });
    notifyTaskResult("go", "task-b", { state: "failed", error: "通信失敗" });
  });
  unmount();
  act(() => notifyTaskResult("go", "task-b", { state: "sent" }));
  expect(receive.mock.calls).toEqual([
    [{ ref: "task-a", state: "sending" }],
    [{ ref: "task-b", state: "failed", error: "通信失敗" }],
  ]);
});
