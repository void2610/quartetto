import type {
  ConsoleMachine,
  ConsoleProjectItem,
  ConsoleStatus,
} from "@quartetto/core/pure/console";
import type { ProjectSettingsInput } from "@quartetto/core/pure/project-setup";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectsPage } from "../src/projects.js";
import { folderView, readyMachines } from "../src/status-view.js";
import { ToastHost } from "../src/toast.js";

const at = "2026-03-04T03:00:00.000Z";
const common = "共通の規則";
const machine = (id: string, extra: Partial<ConsoleMachine> = {}): ConsoleMachine => ({
  id,
  name: id,
  start: "relay",
  labels: ["os:macos", "tool:unity"],
  labels_reported_at: at,
  max_concurrency: 4,
  one_lease_per_project: false,
  config: { repo_root: "~/games", ssh_host: id },
  enabled: true,
  sort_order: 1,
  active: 0,
  connected: true,
  created_at: at,
  updated_at: at,
  report: null,
  runner: { state: "ready", enabled: true, checked_at: at },
  missing_projects: [],
  folders: {},
  ...extra,
});
const project = (id: string, config: Record<string, unknown> = {}): ConsoleProjectItem => ({
  id,
  name: id,
  repo: `example/${id}`,
  config: {
    branch_policy: { mode: "pr", base: "main" },
    default_requires: ["tool:unity"],
    brief_rules: [common],
    ...config,
  },
  status: "active",
  created_at: at,
  updated_at: at,
});
const status = (extra: Partial<ConsoleStatus> = {}): ConsoleStatus =>
  ({
    machines: [machine("desk")],
    projects: [project("alpha", { brief_rules: ["alpha だけの規則", common] }), project("beta")],
    archived_projects: [],
    ...extra,
  }) as ConsoleStatus;

let posts: [string, unknown][] = [];
const refresh = vi.fn(async () => {});
const show = (projectId?: string, value = status()) =>
  render(
    <>
      <ProjectsPage status={value} projectId={projectId} onRefresh={refresh} />
      <ToastHost />
    </>,
  );
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  posts = [];
  refresh.mockClear();
  window.location.hash = "";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      posts.push([path, JSON.parse(String(init?.body))]);
      return Response.json(path.endsWith("/create") ? { id: "gamma" } : { ok: true, skipped: [] });
    }),
  );
});
afterEach(() => {
  // 保存していない変更はモジュールに残るので、次のテストへ持ち越さない
  const discard = screen.queryByRole("button", { name: "元に戻す" });
  if (discard) fireEvent.click(discard);
  cleanup();
  vi.unstubAllGlobals();
});

it("マシンごとに、作業を始められるかと、始められない理由を出す", () => {
  const folders = (state: "ok" | "missing", work: ConsoleMachine["folders"][string]["work"]) => ({
    alpha: { state, work },
  });
  const value = status({
    machines: [
      machine("desk", { folders: folders("ok", null) }),
      machine("lab", { folders: folders("missing", null) }),
      machine("den", { folders: folders("ok", { branch: "feat/x", changes: 2, unpushed: 1 }) }),
      machine("box", { labels: ["os:linux"] }),
      machine("off", { runner: { state: "offline", enabled: true, checked_at: at } }),
    ],
  });
  const [alpha] = value.projects as [ConsoleProjectItem];
  expect(value.machines.map((m) => folderView(m, alpha).label)).toEqual([
    "利用可",
    "フォルダなし",
    "変更あり",
    "対象外",
    "応答なし",
  ]);
  expect(readyMachines(value, alpha).map((m) => m.name)).toEqual(["desk"]);
  show("alpha", value);
  const row = (id: string) => document.querySelector(`[data-machine="${id}"]`)?.textContent;
  expect(row("den")).toContain(
    "コミットしていない変更が 2 件、push していないコミットが 1 件あります（feat/x）。片付けるまで den では作業を開始しません。",
  );
  expect(row("lab")).toContain("このリポジトリのクローンがありません");
  expect(row("box")).toContain("Unity がありません");
  expect(row("desk")).toContain("~/games/alpha標準の場所");
});

it("変えた項目だけを知らせ、まとめて保存する", async () => {
  show("alpha");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "表示名" }), {
    target: { value: "アルファ" },
  });
  click("main に直接 push");
  click("Unity");
  click("規則 1 を削除");
  expect(
    screen.getByText(
      "保存していない変更：名前とアイコン・ブランチ運用・必要なツール・Worker への規則",
    ),
  ).toBeTruthy();
  click("保存");
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toEqual([
    "/api/projects/settings",
    {
      id: "alpha",
      expected_updated_at: at,
      display_name: "アルファ",
      emoji: null,
      branch_policy: { mode: "direct", base: "main" },
      default_requires: [],
      brief_rules: [common],
      shared_rules: [],
    } satisfies ProjectSettingsInput,
  ]);
  expect(await screen.findByText("保存しました")).toBeTruthy();
});

it("元に戻すと消え、別のプロジェクトへ移っても保存していない変更を残す", () => {
  const view = show("alpha");
  click("main に直接 push");
  view.unmount();
  show("beta");
  expect(within(screen.getByRole("navigation")).getByText("未保存")).toBeTruthy();
  cleanup();
  show("alpha");
  expect(screen.getByRole("button", { name: "main に直接 push" }).ariaPressed).toBe("true");
  click("元に戻す");
  expect(screen.queryByText("未保存")).toBeNull();
  expect(screen.getByRole("button", { name: "PR を作成" }).ariaPressed).toBe("true");
});

it("共通の規則の編集は、同じ規則を持つプロジェクトを選んだ状態で開き、まとめて置き換える", async () => {
  show("alpha");
  expect(screen.getByText("betaと共通")).toBeTruthy();
  click("規則 2 を編集");
  const dialog = within(await screen.findByRole("dialog"));
  expect((dialog.getByRole("checkbox", { name: "beta" }) as HTMLInputElement).checked).toBe(true);
  const edit = (value: string) =>
    fireEvent.change(dialog.getByRole("textbox", { name: "内容" }), { target: { value } });
  edit("alpha だけの規則");
  expect(dialog.getByText("同じ規則が既にあります")).toBeTruthy();
  edit("直した規則");
  fireEvent.click(dialog.getByRole("button", { name: "2 件に適用" }));
  expect(await screen.findByText("保存すると beta にも反映されます")).toBeTruthy();
  click("保存");
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.[1]).toMatchObject({
    brief_rules: ["alpha だけの規則", "直した規則"],
    shared_rules: [{ from: common, to: "直した規則", projects: ["beta"] }],
  });
});

it("保存する前に 2 度直しても、ほかのプロジェクトでは保存済みの規則を置き換える", async () => {
  show("alpha");
  for (const text of ["1 度目", "2 度目"]) {
    click("規則 2 を編集");
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox", { name: "内容" }), { target: { value: text } });
    fireEvent.click(dialog.getByRole("button", { name: "2 件に適用" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }
  click("保存");
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.[1]).toMatchObject({
    shared_rules: [{ from: common, to: "2 度目", projects: ["beta"] }],
  });
});

it("規則の順番を、つまみと上下キーで変える", () => {
  show("alpha");
  const order = () =>
    screen.getAllByRole("listitem").map((li) => li.querySelector("p")?.textContent);
  fireEvent.keyDown(screen.getByRole("button", { name: /規則 2 の順番/ }), { key: "ArrowUp" });
  expect(order()).toEqual([common, "alpha だけの規則"]);
  fireEvent.keyDown(screen.getByRole("button", { name: /規則 1 の順番/ }), { key: "ArrowUp" });
  expect(order()).toEqual([common, "alpha だけの規則"]);
});

it("編集中に別の画面で変わった項目を知らせる", () => {
  const view = show("alpha");
  click("main に直接 push");
  const [alpha, ...rest] = status().projects as [ConsoleProjectItem];
  view.rerender(
    <ProjectsPage
      status={status({
        projects: [
          { ...alpha, display_name: "別名", updated_at: "2026-03-05T00:00:00.000Z" },
          ...rest,
        ],
      })}
      projectId="alpha"
      onRefresh={refresh}
    />,
  );
  expect(screen.getByText(/名前とアイコン\s*は、別の画面で変更されています/)).toBeTruthy();
});

it("GitHub の URL から追加し、追加したプロジェクトの設定を開く", async () => {
  show("+");
  expect((screen.getByRole("button", { name: "追加" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByRole("textbox", { name: "リポジトリ" }), {
    target: { value: "https://github.com/example/gamma.git" },
  });
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "beta" } });
  click("Unity");
  click("追加");
  await waitFor(() => expect(window.location.hash).toBe("#/projects/gamma"));
  expect(posts).toEqual([
    [
      "/api/projects/create",
      {
        repo: "example/gamma",
        display_name: null,
        emoji: null,
        branch_policy: { mode: "pr", base: "main" },
        default_requires: ["tool:unity"],
        rules_from: "beta",
      },
    ],
  ]);
});

it("アーカイブは確認してから行い、一覧から戻せる", async () => {
  const [alpha, beta] = status().projects as [ConsoleProjectItem, ConsoleProjectItem];
  show("alpha", status({ projects: [alpha], archived_projects: [beta] }));
  click("アーカイブ");
  expect(posts).toEqual([]);
  fireEvent.click(
    within(await screen.findByRole("dialog")).getByRole("button", { name: "アーカイブ" }),
  );
  await waitFor(() => expect(posts).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  click(/アーカイブ済み/);
  click("beta をアーカイブから戻す");
  await waitFor(() =>
    expect(posts).toEqual([
      ["/api/projects/archive", { id: "alpha", archived: true }],
      ["/api/projects/archive", { id: "beta", archived: false }],
    ]),
  );
});
