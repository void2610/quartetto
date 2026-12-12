import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useCursorList } from "../src/cursor-list.js";

type Page = { items: string[]; next_cursor: string | null; counts?: number };

function pendingPage() {
  let resolve!: (page: Page) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Page>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it("条件を切り替えた後は前の応答で項目や読み込み状態を上書きしない", async () => {
  const old = pendingPage();
  const next = pendingPage();
  const first = () => old.promise;
  const { result, rerender } = renderHook((load) => useCursorList(load), { initialProps: first });
  rerender(() => next.promise);
  await act(async () => old.resolve({ items: ["old"], next_cursor: "old" }));
  expect(result.current.state).toMatchObject({ loading: true, items: [] });
  await act(async () => next.resolve({ items: ["new"], next_cursor: null }));
  expect(result.current.state).toMatchObject({ loading: false, items: ["new"] });
});

it("二重押しをまとめ、追加の読み込みに失敗しても同じ位置から再試行できる", async () => {
  const more = pendingPage();
  const load = vi
    .fn<(cursor?: string) => Promise<Page>>()
    .mockResolvedValueOnce({ items: ["first"], counts: 8, next_cursor: "second" })
    .mockReturnValueOnce(more.promise)
    .mockResolvedValueOnce({ items: ["second"], next_cursor: null });
  const { result } = renderHook(() => useCursorList(load));
  await waitFor(() => expect(result.current.state.next).toBe("second"));
  act(() => {
    result.current.loadMore();
    result.current.loadMore();
  });
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => more.reject(new Error("通信失敗")));
  expect(result.current.state).toMatchObject({
    items: ["first"],
    counts: 8,
    error: "通信失敗",
    loadingMore: false,
  });
  await act(async () => result.current.loadMore());
  expect(load).toHaveBeenLastCalledWith("second");
  expect(result.current.state).toMatchObject({
    items: ["first", "second"],
    counts: 8,
    error: null,
    next: null,
  });
});
