import { describe, expect, it } from "vitest";
import { DetailStore } from "../src/detail-store.js";

interface FakeDetail {
  id: string;
  text: string;
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("詳細の保持 (FIX-60)", () => {
  it("初めての id は、届くまでスケルトンで、届いたら詳細が出る", async () => {
    const store = new DetailStore<FakeDetail>();
    const d = deferred<FakeDetail>();
    const loading = store.load("a", () => d.promise);
    expect(store.get("a")).toBeNull();
    expect(store.showsSkeleton("a")).toBe(true);
    d.resolve({ id: "a", text: "1件目" });
    await loading;
    expect(store.showsSkeleton("a")).toBe(false);
    expect(store.get("a")?.text).toBe("1件目");
  });

  it("読み直しの間は前の詳細が出続け、スケルトンに戻らない。届いたら差し替わる", async () => {
    const store = new DetailStore<FakeDetail>();
    await store.load("a", async () => ({ id: "a", text: "前" }));
    const d = deferred<FakeDetail>();
    const reloading = store.load("a", () => d.promise);
    // 読み直しの途中でも前の詳細が見える
    expect(store.get("a")?.text).toBe("前");
    expect(store.showsSkeleton("a")).toBe(false);
    expect(store.isLoading("a")).toBe(true);
    d.resolve({ id: "a", text: "後" });
    await reloading;
    expect(store.get("a")?.text).toBe("後");
    expect(store.isLoading("a")).toBe(false);
  });

  it("別のタスクへ移ったら (初めてなら) スケルトン、戻ったらすぐ前の詳細が出る", async () => {
    const store = new DetailStore<FakeDetail>();
    await store.load("a", async () => ({ id: "a", text: "A" }));
    const d = deferred<FakeDetail>();
    const loadingB = store.load("b", () => d.promise);
    expect(store.get("b")).toBeNull();
    expect(store.showsSkeleton("b")).toBe(true);
    // a へ戻る: 読み直しの途中でも覚えている詳細がすぐ出る
    expect(store.get("a")?.text).toBe("A");
    expect(store.showsSkeleton("a")).toBe(false);
    d.resolve({ id: "b", text: "B" });
    await loadingB;
    expect(store.get("b")?.text).toBe("B");
  });

  it("取れなかったときは前の詳細を残し、初めてなら何も出さない", async () => {
    const store = new DetailStore<FakeDetail>();
    await store.load("a", async () => ({ id: "a", text: "A" }));
    await store.load("a", async () => null);
    expect(store.get("a")?.text).toBe("A");
    await store.load("b", async () => null);
    expect(store.get("b")).toBeNull();
    expect(store.showsSkeleton("b")).toBe(false);
    await store.load("c", async () => {
      throw new Error("network");
    });
    expect(store.get("c")).toBeNull();
  });
});

it("同じ詳細の読み直しが重なっても、古い応答で新しい結果を上書きしない", async () => {
  const store = new DetailStore<FakeDetail>();
  const previous = deferred<FakeDetail>();
  const pending = store.load("a", () => previous.promise);
  await store.load("a", async () => ({ id: "a", text: "新" }));
  previous.resolve({ id: "a", text: "旧" });
  await pending;
  expect(store.get("a")?.text).toBe("新");
  expect(store.isLoading("a")).toBe(false);
});
