import { afterEach, beforeEach, expect, it, vi } from "vitest";

const sleep = vi.fn(async () => {});
const page = (status: number, title: string) =>
  new Response(`<title>${title}</title>`, {
    status,
    headers: { "content-type": "text/html; charset=UTF-8" },
  });
const unpublished = () => page(404, "Page not found");
let load: typeof import("../src/hub-fetch.js");
beforeEach(async () => {
  vi.resetModules();
  load = await import("../src/hub-fetch.js");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sleep.mockReset();
});

it("公開の途中の画面だけを送り直し、案内は1回だけ出す", async () => {
  const replies = [
    unpublished(),
    page(500, "Script not found 1104"),
    new Response("{}"),
    unpublished(),
  ];
  const request = vi.fn(async () => replies.shift() ?? new Response("{}"));
  vi.stubGlobal("fetch", request);
  expect((await load.hubFetch("https://hub.example.org", {}, 1000, sleep)).status).toBe(200);
  expect((await load.hubFetch("https://hub.example.org", {}, 1000, sleep)).status).toBe(200);
  expect(request).toHaveBeenCalledTimes(5);
  expect(console.error).toHaveBeenCalledTimes(1);
});

it("Hub 自身の 404 と、Hub の中の失敗は待たずに返す", async () => {
  vi.stubGlobal("fetch", async () => page(500, "Worker threw exception 1101"));
  expect((await load.hubFetch("https://hub.example.org", {}, 1000, sleep)).status).toBe(500);
  vi.stubGlobal("fetch", async () => new Response("404 Not Found", { status: 404 }));
  const res = await load.hubFetch("https://hub.example.org", {}, 1000, sleep);
  expect(await res.text()).toBe("404 Not Found");
  expect(sleep).not.toHaveBeenCalled();
});

it("2分たっても公開されなければ、配信の手順を案内して諦める", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => unpublished());
  const wait = async (ms: number) => vi.advanceTimersByTime(ms);
  await expect(load.hubFetch("https://hub.example.org", {}, 1000, wait)).rejects.toThrow(
    load.HubNotPublished,
  );
});
