import { expect, it } from "vitest";
import { call, env } from "./runner-fixture.js";

it("Monitor は1台だけが更新でき、失効後の旧プロセスからは現在の計測権を消せない", async () => {
  const request = (action: string, owner: string) => call(`monitor/${action}`, { owner });
  const claims = await Promise.all([request("claim", "mac-a"), request("claim", "mac-b")]);
  expect(claims.map((res) => res.status).sort()).toEqual([200, 409]);
  const [first, second] =
    claims[0]?.status === 200 ? (["mac-a", "mac-b"] as const) : (["mac-b", "mac-a"] as const);
  expect((await request("renew", first)).status).toBe(200);
  expect((await request("renew", second)).status).toBe(409);
  await env.DB.prepare("UPDATE usage_monitor SET expires_at=unixepoch()-1").run();
  expect((await request("renew", first)).status).toBe(409);
  expect((await request("claim", second)).status).toBe(200);
  expect((await request("release", first)).status).toBe(200);
  expect((await request("claim", first)).status).toBe(409);
  expect((await request("release", second)).status).toBe(200);
  expect(await env.DB.prepare("SELECT 1 FROM usage_monitor").first()).toBeNull();
  expect((await request("claim", " ")).status).toBe(400);
});

it("Runner 鍵では共有の Monitor を操作できない", async () => {
  const ticket = await call("connections/invite", { role: "runner", device: "mac-a" });
  const {
    body: { token },
  } = await call("connections/redeem", {}, ticket.body.invitation);
  expect((await call("monitor/claim", { owner: "worker" }, token)).status).toBe(403);
});
