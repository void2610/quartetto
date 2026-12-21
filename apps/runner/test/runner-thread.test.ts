import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it, vi } from "vitest";
import { type ThreadBinding, restoreThread, runnerBinding } from "../runner/thread.js";
import type { Caps } from "../src/caps.js";

const ctx: LeaseWithContext = {
  lease: { id: "lse_aaaaaaaaaaaaaaaa", task_id: "tsk_aaaaaaaaaaaaaaaa", external_ref: {} },
  worker: { kind: "muse", id: "agent", config: {}, capabilities: [] },
  project: { id: "test", repo: null, config: {} },
};

function binding() {
  const lookup = vi.fn().mockResolvedValue("https://sample.example/one");
  const runtime: ThreadBinding = {
    label: "Sample",
    control: { host: "desk", lookup, stopped: () => true },
    target: {
      urlKey: "conversation",
      ownerKey: "terminal",
      validUrl: (url): url is string =>
        typeof url === "string" && url.startsWith("https://sample.example/"),
    },
  };
  return { runtime, lookup };
}

it("起動報告だけが失われた場合に登録した実装で会話を探す", async () => {
  const { runtime, lookup } = binding();
  const ref = { terminal: "desk" };
  await restoreThread(runtime, ctx, ref, null);
  expect(lookup).toHaveBeenCalledWith(ctx, false);
  expect(ref).toMatchObject({ conversation: "https://sample.example/one" });
  await restoreThread(runtime, ctx, ref, { ...ref, cancel_requested: true });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(ref).toMatchObject({ cancel_requested: true });
});
it("再接続を指示した場合だけ会話の再探索を許す", async () => {
  const { runtime, lookup } = binding();
  const ref = { terminal: "desk" };
  await restoreThread(runtime, ctx, ref, null, true);
  expect(lookup).toHaveBeenCalledWith(ctx, true);
  expect(ref).toMatchObject({ conversation: "https://sample.example/one" });
});
it("別の会話やホストに差し替わっている場合は復旧しない", async () => {
  const { runtime, lookup } = binding();
  const ref = { terminal: "desk", conversation: "https://sample.example/one" };
  for (const update of [
    { terminal: "other" },
    { conversation: "https://sample.example/two" },
    { conversation: "https://other.example/" },
  ])
    await expect(restoreThread(runtime, ctx, ref, { ...ref, ...update })).rejects.toThrow();
  expect(lookup).not.toHaveBeenCalled();
});
it("ブラウザの操作先が無いときに処理できない依頼は引き取らない", () => {
  expect(runnerBinding({} as Caps, "muse")).toBeNull();
  expect(runnerBinding({} as Caps, "codex")).toEqual({ thread: null });
  const muse = runnerBinding(
    { museControl: { host: "browser", run: vi.fn() } } as unknown as Caps,
    "muse",
  );
  expect(muse?.thread?.control.host).toBe("browser");
  const inactive = { state: "working", busy: false, stop_visible: false } as const;
  expect(muse?.thread?.control.stopped({ ...inactive, thread_open_items: 0 })).toBe(true);
  expect(muse?.thread?.control.stopped({ ...inactive, thread_open_items: 1 })).toBe(false);
  expect(muse?.thread?.control.stopped({ ...inactive, thread_open_items: null })).toBe(false);
  expect(muse?.thread?.control.stopped(inactive)).toBe(false);
  expect(muse?.thread?.control.stopped({ state: "working" })).toBe(false);
});
