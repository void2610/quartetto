import { expect, it } from "vitest";
import { consoleReceiver } from "../monitor/console.js";
import type { Caps, HubFetch } from "../src/caps.js";

const ok = { ok: true, status: 200, text: '{"items":[]}' };
const receiver = (fetch: HubFetch) =>
  consoleReceiver({ fetch } as Caps, "http://hub.test", "monitor");

it("未読の確認中に届いた通知は、処理が終わってからまとめて確認する", async () => {
  let calls = 0;
  let release = () => {};
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const receive = receiver(async () => {
    calls++;
    if (calls === 1) await first;
    return ok;
  });
  const current = receive();
  expect(receive()).toBe(current);
  expect(receive()).toBe(current);
  expect(calls).toBe(1);
  release();
  await current;
  expect(calls).toBe(2);
});

it("未読の取得に失敗しても、次の機会に処理できる", async () => {
  let calls = 0;
  const receive = receiver(async () => {
    if (++calls === 1) throw new Error("通信失敗");
    return ok;
  });
  await expect(receive()).rejects.toThrow();
  await receive();
  expect(calls).toBe(2);
});
