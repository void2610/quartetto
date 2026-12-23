import type { ConsoleHostItem, ConsoleProjectItem } from "@quartetto/core/pure/console";
import type { RunnerDevice } from "@quartetto/core/pure/runner-setup";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AddDevice } from "../src/runner-invite.js";
import { RunnerSettings } from "../src/runner-settings.js";

const now = new Date("2026-12-12T00:05:00Z");
const host: ConsoleHostItem = {
  id: "desk",
  name: "Desk",
  enabled: true,
  start: "relay",
  labels: [],
  labels_reported_at: null,
  max_concurrency: 1,
  one_lease_per_project: true,
  config: { ssh_host: "desk", repo_root: "~/src" },
  sort_order: 1,
  active: 0,
  connected: true,
  created_at: now.toISOString(),
  updated_at: now.toISOString(),
};
const project: ConsoleProjectItem = {
  id: "demo",
  name: "demo",
  repo: "owner/demo",
  config: {},
  status: "active",
  created_at: now.toISOString(),
  updated_at: now.toISOString(),
};
const device: RunnerDevice = {
  host: "desk",
  key_id: "dev_0123456789abcdef",
  enabled: false,
  state: "pending",
  checked_at: now.toISOString(),
  health: null,
};
const hub_url = "https://hub.example.org";
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const disabled = (el: HTMLElement) => el.hasAttribute("disabled");
afterEach(() => vi.unstubAllGlobals());

it("登録済みのホストと不正な名前を拒み、招待コードとコマンドを分け、期限切れのコードを隠す", async () => {
  const code = "b".repeat(32);
  const expires_at = "2026-12-12T00:20:00Z";
  const fetcher = vi.fn(async () => Response.json({ host: "desk-2", hub_url, code, expires_at }));
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", fetcher);
  const { rerender } = render(<AddDevice hosts={[host]} now={now} />);
  fireEvent.click(button("マシンを追加"));
  const input = screen.getByRole("textbox", { name: "マシン名" });
  for (const value of ["desk", "-desk", "desk/x"]) {
    fireEvent.change(input, { target: { value } });
    expect(disabled(button("招待コードを発行"))).toBe(true);
  }
  fireEvent.change(input, { target: { value: "desk-2" } });
  fireEvent.click(button("招待コードを発行"));
  const copy = await screen.findByRole("button", { name: "コマンドをコピー" });
  expect(fetcher).toHaveBeenCalledWith(
    "/api/runners/invite",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ host: "desk-2" }) }),
  );
  expect(screen.queryByText(code)).toBeNull();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  fireEvent.click(copy);
  expect(writeText).toHaveBeenCalledWith(`curl -fsS ${hub_url}/install | sh`);
  fireEvent.click(button("招待コードをコピー"));
  expect(writeText).toHaveBeenLastCalledWith(code);
  fireEvent.click(button("招待コードを表示"));
  expect(screen.getByText(code)).toBeTruthy();
  rerender(<AddDevice hosts={[host]} now={new Date(expires_at)} />);
  expect(screen.queryByText(code)).toBeNull();
  expect(button("コードを再発行")).toBeTruthy();
  rerender(<AddDevice hosts={[host, { id: "desk-2" }]} now={now} />);
  expect(screen.getByText("マシンを登録しました")).toBeTruthy();
  expect(screen.queryByText(code)).toBeNull();
});

function setup(initial: RunnerDevice, save?: () => Response) {
  let d = initial;
  const posts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options: RequestInit) => {
      if (path === "/api/runners") return Response.json({ hub_url, devices: [d] });
      const body = JSON.parse(String(options.body));
      posts.push({ path, body });
      if (save) return save();
      if (path === "/api/runners/change")
        d = { ...d, enabled: body.enabled, state: body.enabled ? "checking" : "disabled" };
      return Response.json({ ok: true });
    }),
  );
  return posts;
}

it("承認は画面に表示中の端末と鍵に限定し、保存後は Runner の確認を待つ", async () => {
  const posts = setup(device);
  render(<RunnerSettings host={host} projects={[]} now={now} />);
  const toggle = await screen.findByRole("switch", { name: "このマシンでの実行を許可" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  await screen.findByText("確認中");
  expect(posts).toEqual([
    { path: "/api/runners/change", body: { host: host.id, key_id: device.key_id, enabled: true } },
  ]);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  await screen.findByText("実行停止中");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
});

it("動いている端末には許可のスイッチを出さない。止めるのはマシンの「有効」で足りる", async () => {
  setup({ ...device, state: "ready", enabled: true });
  render(<RunnerSettings host={host} projects={[]} now={now} />);
  await screen.findByText("実行可能");
  expect(screen.queryByRole("switch")).toBeNull();
});

it.each(["revoked", "offline"] as const)(
  "承認できない端末ではスイッチを無効にする（%s）",
  async (state) => {
    const posts = setup({ ...device, state });
    render(<RunnerSettings host={host} projects={[]} now={now} />);
    const toggle = await screen.findByRole("switch");
    expect(disabled(toggle)).toBe(true);
    fireEvent.click(toggle);
    expect(posts).toEqual([]);
  },
);

it("端末で利用可能なプロジェクトを数え、個別指定の解除時に以前の値を渡す", async () => {
  const posts = setup({
    ...device,
    state: "ready",
    enabled: true,
    health: { root: "ok", muse: false, projects: { demo: "missing" } },
  });
  const projects = [
    { ...project, config: { repo_paths: { desk: "/other/demo" } } },
    {
      ...project,
      id: "private",
      name: "private",
      config: { local: { host: "other", path: "~/private" } },
    },
  ];
  render(<RunnerSettings host={host} projects={projects} now={now} />);
  fireEvent.click(
    await screen.findByRole("button", { name: /プロジェクト別の作業フォルダ.*利用可 0 \/ 1/ }),
  );
  expect(screen.getByText("フォルダがありません")).toBeTruthy();
  expect(screen.queryByText("private")).toBeNull();
  fireEvent.click(button("demo の作業フォルダを変更"));
  expect(screen.getByText("~/src/demo")).toBeTruthy();
  fireEvent.click(button("個別の指定を解除"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts).toEqual([
    {
      path: "/api/runners/workspace",
      body: { host: "desk", project: "demo", previous: "/other/demo", path: null },
    },
  ]);
});

it("親フォルダに相対パスを使わず、保存が競合したときは入力を残す", async () => {
  const posts = setup(device, () =>
    Response.json({ error: { message: "別の画面で変更されました" } }, { status: 400 }),
  );
  render(<RunnerSettings host={host} projects={[]} now={now} />);
  await screen.findByText("実行許可待ち");
  fireEvent.click(button("リポジトリの親フォルダを変更"));
  const input = screen.getByRole("textbox", { name: "フォルダのパス" }) as HTMLInputElement;
  expect(input.value).toBe("~/src");
  for (const value of ["src", "~/../foo", "~/src"]) {
    fireEvent.change(input, { target: { value } });
    expect(disabled(button("保存"))).toBe(true);
  }
  fireEvent.change(input, { target: { value: "~/仕事 用/" } });
  fireEvent.click(button("保存"));
  await screen.findByRole("alert");
  expect(input.value).toBe("~/仕事 用/");
  expect(posts).toEqual([
    {
      path: "/api/runners/workspace",
      body: { host: "desk", project: null, previous: "~/src", path: "~/仕事 用" },
    },
  ]);
});
