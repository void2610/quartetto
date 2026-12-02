import { describe, expect, it, vi } from "vitest";
import { SessionExpiredError, apiFetch } from "../src/session.js";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

function opaqueRedirect(): Response {
  return { type: "opaqueredirect", status: 0, ok: false } as unknown as Response;
}

describe("apiFetch (Access の期限切れ)", () => {
  it("リダイレクトを追わない設定で呼び、正常な応答はそのまま返す", async () => {
    const fetchFn = vi.fn(async () => new Response("{}", { status: 200 }));
    const res = await apiFetch("/api/snapshot", undefined, { fetchFn, storage: memoryStorage() });
    expect(res.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledWith("/api/snapshot", { redirect: "manual" });
  });

  it("ログインへの 302 (opaqueredirect) を検知したらページを読み直し、例外にする", async () => {
    const reload = vi.fn();
    await expect(
      apiFetch("/api/snapshot", undefined, {
        fetchFn: async () => opaqueRedirect(),
        reload,
        storage: memoryStorage(),
      }),
    ).rejects.toBeInstanceOf(SessionExpiredError);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("403 (JWT 不一致) でも読み直す", async () => {
    const reload = vi.fn();
    await expect(
      apiFetch("/api/wait", undefined, {
        fetchFn: async () => new Response("{}", { status: 403 }),
        reload,
        storage: memoryStorage(),
      }),
    ).rejects.toBeInstanceOf(SessionExpiredError);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("60 秒以内の2回目は読み直さない (ログインが済まないときの無限ループ防止)", async () => {
    const reload = vi.fn();
    const storage = memoryStorage();
    let now = 1_000_000;
    const deps = { fetchFn: async () => opaqueRedirect(), reload, storage, now: () => now };
    await expect(apiFetch("/api/snapshot", undefined, deps)).rejects.toThrow();
    now += 30_000;
    await expect(apiFetch("/api/snapshot", undefined, deps)).rejects.toThrow();
    expect(reload).toHaveBeenCalledTimes(1);
    now += 40_000;
    await expect(apiFetch("/api/snapshot", undefined, deps)).rejects.toThrow();
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
