import { expect, it } from "vitest";
import { startOnMcp } from "./mcp-fixture.js";
import { call, env, runner } from "./runner-fixture.js";

const muse = (request_id: string, project_id: string) => ({
  request_id,
  project_id,
  kind: "muse",
  goal: "Muse の送信を順番にする",
  acceptance: ["結果を報告"],
});

it("同じプロファイルの Muse は前の送信が終わるまで割り当てず、何件先にあるかを返す", async () => {
  const first = await startOnMcp(env, muse("muse-queue-a", "quartetto"));
  const second = await startOnMcp(env, muse("muse-queue-b", "game"));
  const claim = (key: string) => call(`${runner}${key}/claim?kinds=muse`, {}, "relay");
  expect((await claim(first.key)).body.start).toMatchObject({ status: "starting" });
  expect((await claim(second.key)).body.start).toBeNull();
  const queued = (await call(`starts/${second.key}`)).body;
  expect(queued).toMatchObject({ status: "queued", reason: "muse_profile_queue" });
  expect(await second.receipt()).toMatchObject({
    wait_reason: "muse_profile_queue",
    queue_ahead: 1,
  });

  await env.DB.prepare("UPDATE worker_starts SET status='running' WHERE request_id=?")
    .bind(first.key)
    .run();
  expect((await claim(second.key)).body.start).toMatchObject({ status: "starting" });
});
