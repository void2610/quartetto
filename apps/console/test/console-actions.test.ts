import { afterEach, expect, it, vi } from "vitest";
import { postJson } from "../src/console-actions.js";

afterEach(() => vi.unstubAllGlobals());
it("操作の対象と更新時刻を JSON で送信し、Hub が返したエラーを表示に渡す", async () => {
  const mock = vi.fn(async () =>
    Response.json({ error: { message: "更新済みです" } }, { status: 409 }),
  );
  vi.stubGlobal("fetch", mock);
  const version = { updated_at: "2026-01-01T00:00:00.000Z" };
  const path = "/api/tasks/tsk_1/complete-human";
  await expect(postJson(path, version)).rejects.toThrow("更新済みです");
  expect(mock).toHaveBeenCalledWith(
    path,
    expect.objectContaining({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(version),
      redirect: "manual",
    }),
  );
});
