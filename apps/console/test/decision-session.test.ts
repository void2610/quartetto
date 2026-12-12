import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createActionSender } from "../src/console-actions.js";
import { useDecisionSession } from "../src/decision-session.js";

const question = {
  id: "a",
  kind: "question",
  content: "進めるか",
  options: ["進める"],
  ref: null,
  status: "open",
  created_at: "2026-01-01",
  updated_at: "2026-01-01",
  due_at: null,
  resolved_at: null,
};

afterEach(() => vi.unstubAllGlobals());

it("最後の判断も送信失敗時に戻り、再回答できる", async () => {
  const { result } = renderHook(() => useDecisionSession([question]));
  act(() => result.current.decide("a", "進める"));
  expect(result.current.currentId).toBeNull();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));
  const send = createActionSender(vi.fn(), vi.fn());
  await act(async () => {
    await send({ action: "answer", ref: "a", text: "進める" });
  });
  expect(result.current.currentId).toBe("a");
  expect(result.current.banner).toBeNull();
  act(() => result.current.decide("a", "もう一度"));
  expect(result.current.banner?.answer).toBe("もう一度");
});

it("詳しく聞く操作の失敗では対象の待ち表示だけを解除する", async () => {
  const { result } = renderHook(() => useDecisionSession([question]));
  act(() => result.current.ask());
  expect(result.current.askedIds).toEqual(["a"]);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const send = createActionSender(vi.fn(), vi.fn());
  await act(async () => {
    await send({ action: "note", ref: "b", text: "教えて" });
  });
  expect(result.current.askedIds).toEqual(["a"]);
  await act(async () => {
    await send({ action: "note", ref: "a", text: "教えて" });
  });
  expect(result.current.askedIds).toEqual([]);
});

it("最後の判断を取り消すと再表示し、取り消しに失敗したら回答済みに戻す", async () => {
  const { result } = renderHook(() => useDecisionSession([question]));
  act(() => result.current.decide("a", "進める"));
  act(() => result.current.undo());
  expect(result.current.currentId).toBe("a");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const send = createActionSender(vi.fn(), vi.fn());
  await act(async () => {
    await send({ action: "unanswer", ref: "a" });
  });
  expect(result.current.currentId).toBeNull();
});
