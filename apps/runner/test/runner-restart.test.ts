import { expect, it, vi } from "vitest";
import { createRestarts } from "../runner/restart.js";
import type { Caps, HubFetch } from "../src/caps.js";

function fakeCaps(stdout?: string, exitCode = 0) {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string, init?: { body?: string }) => {
    posts.push({ url, body: init?.body ? JSON.parse(init.body) : {} });
    return { ok: true, status: 200, text: "{}" };
  }) as unknown as HubFetch;
  const run = vi.fn().mockResolvedValue({
    exitCode,
    stdout: stdout ?? "",
    stderr: "",
    isStdoutTruncated: false,
    isStderrTruncated: false,
  });
  const caps = {
    fetch,
    ...(stdout === undefined ? {} : { museControl: { host: "browser", run } }),
  } as unknown as Caps;
  return { caps, posts, run };
}

it("Muse の再起動は受け取ったことを先に返し、qt-muse の結果を成否として書き戻す", async () => {
  const { caps, posts, run } = fakeCaps(
    JSON.stringify({ state: "restarted", stopped: 2, sign_in: "signed_out" }),
  );
  const handle = createRestarts(caps, "https://hub", "mac-a", undefined);
  await handle({ id: "rst_1", target: "muse" });
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(run).toHaveBeenCalledWith({ op: "restart" }, expect.any(Number));
  expect(posts.map((p) => [p.url, p.body])).toEqual([
    ["https://hub/v1/runner/mac-a/restarts/rst_1", { status: "running" }],
    [
      "https://hub/v1/runner/mac-a/restarts/rst_1",
      { status: "succeeded", result: { stopped: 2, sign_in: "signed_out" } },
    ],
  ]);
});

it("送信がプロファイルを使い続けていれば、Muse の再起動は理由を付けて失敗にする", async () => {
  const { caps, posts } = fakeCaps(JSON.stringify({ state: "busy" }), 1);
  await createRestarts(caps, "https://hub", "mac-a", undefined)({ id: "rst_2", target: "muse" });
  await vi.waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]?.body).toEqual({ status: "failed", reason: "muse_busy" });
});

it("Runner の再起動は常駐の仕組みの下でだけ、受け取りを返してから自分を止める", async () => {
  const unmanaged = fakeCaps();
  await createRestarts(
    unmanaged.caps,
    "https://hub",
    "mac-a",
    undefined,
  )({
    id: "rst_3",
    target: "runner",
  });
  expect(unmanaged.posts[0]?.body).toEqual({ status: "failed", reason: "runner_not_supervised" });
  await createRestarts(unmanaged.caps, "https://hub", "mac-a", () => {})({
    id: "rst_4",
    target: "muse",
  });
  expect(unmanaged.posts[1]?.body).toEqual({ status: "failed", reason: "muse_not_controlled" });

  const managed = fakeCaps();
  const order: string[] = [];
  const stop = vi.fn(() => order.push(`stop after ${managed.posts.length}`));
  await createRestarts(
    managed.caps,
    "https://hub",
    "mac-a",
    stop,
  )({ id: "rst_5", target: "runner" });
  expect(managed.posts.map((p) => p.body)).toEqual([{ status: "running" }]);
  expect(order).toEqual(["stop after 1"]);
});
