import { expect, it } from "vitest";
import type { ThreadTarget } from "../src/pure/agent-catalog.js";
import {
  runnerProfile,
  sameThread,
  threadOwner,
  threadUrl,
  validRunnerTarget,
} from "../src/pure/worker-target.js";

const ref = { task_url: "https://muse.ai/thread/example", muse_control_host: "mac-a" };

it("担当の宣言だけで会話と操作先を照合できる", () => {
  const target: ThreadTarget = {
    urlKey: "session",
    ownerKey: "operator",
    validUrl: (url): url is string =>
      typeof url === "string" && /^https:\/\/example\.org\/s\/\d+$/.test(url),
  };
  const other = { session: "https://example.org/s/123", operator: "desk" };
  expect(sameThread(target, other, { ...other })).toBe(true);
  expect(threadUrl(target, ref)).toBeNull();
  expect(threadOwner(target, ref)).toBeNull();
  expect(sameThread(target, ref, ref)).toBe(false);
});
it("稼働を報告した後の操作先と会話は固定する", () => {
  expect(runnerProfile("muse")?.session).toBe("browser");
  expect(validRunnerTarget("muse", {}, ref, true)).toBe(true);
  expect(validRunnerTarget("muse", ref, null, false)).toBe(true);
  expect(validRunnerTarget("muse", ref, ref, false)).toBe(true);
  for (const patch of [
    { task_url: "https://muse.ai/thread/other" },
    { muse_control_host: "other" },
  ])
    expect(validRunnerTarget("muse", ref, { ...ref, ...patch }, false)).toBe(false);
  for (const patch of [
    { task_url: "https://muse.ai/" },
    { task_url: "https://other.example/thread/example" },
    { muse_control_host: "" },
    { muse_control_host: "/../../dir" },
  ])
    expect(validRunnerTarget("muse", null, { ...ref, ...patch }, true)).toBe(false);
});
it("ローカルの実行先にはディレクトリが必要で、未知の担当は受け付けない", () => {
  expect(validRunnerTarget("claude", null, { run_dir: "/job" }, true)).toBe(true);
  expect(validRunnerTarget("codex", null, ref, true)).toBe(false);
  expect(validRunnerTarget("claude-api", null, { run_dir: true }, true)).toBe(false);
  expect(validRunnerTarget("other", null, ref, true)).toBe(false);
});
