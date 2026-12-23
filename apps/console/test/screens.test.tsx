import type { ConsoleMachine, ConsoleStatus } from "@quartetto/core/pure/console";
import type { MachineReport } from "@quartetto/core/pure/machine";
import type { UsageWindow } from "@quartetto/core/pure/usage";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppView } from "../src/app.js";
import { formatWhen, gbText, projectOfFolder } from "../src/format.js";
import { alertsOf, healthChecks, quotaRows, refusalRows } from "../src/status-view.js";

const now = new Date("2026-03-04T03:00:00Z");
const ago = (minutes: number) => new Date(+now - minutes * 60_000).toISOString();
const later = (minutes: number) => ago(-minutes);
const dates = { created_at: ago(100), updated_at: ago(1) };
const GB = 1024;

const report: MachineReport = {
  cores: 8,
  load: 4,
  memory: { total_mb: 16 * GB, used_mb: 10 * GB },
  swap: { total_mb: 2 * GB, used_mb: 0 },
  disk: { total_mb: 500 * GB, free_mb: 200 * GB },
  heavy: [{ workload: "unity", folder: "Orchard", memory_mb: 4 * GB, origin: "ci", minutes: 65 }],
  unity_room: 4,
};
const machine = (extra: Partial<ConsoleMachine> = {}): ConsoleMachine => ({
  ...dates,
  id: "desk",
  name: "desk",
  start: "relay",
  labels: ["os:macos", "tool:unity"],
  labels_reported_at: ago(5),
  max_concurrency: 4,
  one_lease_per_project: false,
  config: { repo_root: "~/src" },
  enabled: true,
  sort_order: 1,
  active: 1,
  connected: true,
  report,
  runner: { state: "ready", enabled: true, checked_at: ago(0) },
  missing_projects: [],
  ...extra,
});
const windows = (...rest: UsageWindow[]) => ({
  windows: rest,
  level: "ok" as const,
  measured_at: ago(3),
});
const week = (percent_used: number): UsageWindow => ({
  kind: "seven_day",
  percent_used,
  resets_at: later(2000),
});
const status = (extra: Partial<ConsoleStatus> = {}): ConsoleStatus => ({
  machines: [machine()],
  occupants: [],
  agents: (["muse", "claude"] as const).map((kind, i) => ({
    ...dates,
    id: kind,
    kind,
    name: kind === "muse" ? "Muse" : "Claude",
    pool_id: `${kind}-subscription`,
    needs: [],
    abilities: [],
    max_concurrency: null,
    config: kind === "muse" ? { control_host: "desk" } : {},
    enabled: true,
    is_primary: kind === "muse",
    sort_order: i,
    active: 0,
    fit_host_ids: ["desk"],
  })),
  providers: [],
  pools: ["muse", "claude"].map((kind) => ({
    ...dates,
    id: `${kind}-subscription`,
    capacity: null,
    paused_until: null,
    description: "",
    active: 0,
    usage: windows(week(40)),
  })),
  projects: [
    {
      ...dates,
      id: "orchard",
      name: "orchard",
      display_name: "果樹園",
      repo: "example/orchard",
      config: {},
      status: "active",
    },
  ],
  service: {
    version: "abcdef0123",
    last_request_at: ago(30),
    last_github_at: ago(2),
    monitor: true,
    platform: {
      measured_at: ago(4),
      days: [{ date: "2026-03-04", requests: 1000, rows_read: 1000, rows_written: 1000 }],
    },
  },
  ...extra,
});

beforeEach(() => vi.stubEnv("TZ", "Asia/Tokyo"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const show = (route: string, value = status()) =>
  render(
    <AppView
      status={value}
      route={route}
      now={now}
      onRefresh={() => {}}
      onSaveProjectLabel={async () => ({ ok: true })}
    />,
  );

describe("概況", () => {
  it("マシンの箱・利用枠・Quartetto の状態だけを表示し、タスクへの入口を持たない", () => {
    show("#/");
    const row = document.querySelector('[data-machine="desk"]') as HTMLElement;
    expect(row.textContent).toContain("メモリ 空き 6 GB");
    expect(row.querySelector('[data-kind="ci"]')?.textContent).toContain("果樹園");
    expect(row.querySelector('[data-kind="ci"]')?.getAttribute("style")).toContain("25%");
    expect(screen.getAllByText("残り 60%")).toHaveLength(2);
    expect(document.querySelector('[data-check="runners"]')?.textContent).toContain("接続");
    const hrefs = [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs.some((h) => /tasks|reviews|artifacts|projects/.test(h ?? ""))).toBe(false);
    expect(document.querySelector(".nav-badge")).toBeNull();
  });

  it("物理メモリに収まらない分は、足りない量として出す", () => {
    const heavy = [report.heavy[0], report.heavy[0]].map((p) => ({
      ...(p as (typeof report.heavy)[number]),
      memory_mb: 8.5 * GB,
    }));
    const full = machine({
      report: { ...report, swap: { total_mb: 8 * GB, used_mb: 9 * GB }, heavy },
    });
    show("#/", status({ machines: [full] }));
    expect(screen.getByText("メモリ 3 GB 不足")).toBeTruthy();
    expect(document.querySelector(".box-scale")).not.toBeNull();
    expect(document.querySelector(".cargo.is-free")).toBeNull();
  });

  it("応答の途絶えたマシンは、古い値を出さずに最後の応答の時刻を出す", () => {
    const off = machine({
      report: null,
      runner: { state: "offline", enabled: true, checked_at: "2026-03-04T01:10:00Z" },
    });
    show("#/", status({ machines: [off] }));
    expect(screen.getByText(/状態を取得できません。最終応答: 10:10/)).toBeTruthy();
    expect(document.querySelector(".nav-badge")?.textContent).toContain("2");
  });
});

describe("判定", () => {
  it("注意に数えるのは手を打てることだけで、AI の残りが少ないことは数えない", () => {
    expect(alertsOf(status(), now)).toEqual([]);
    const low = status();
    for (const pool of low.pools) pool.usage = windows(week(99));
    expect(alertsOf(low, now)).toEqual([]);
    const disk = { total_mb: 900 * GB, free_mb: 12 * GB };
    expect(alertsOf(status({ machines: [machine({ report: { ...report, disk } })] }), now)).toEqual(
      ["desk のディスク空き容量が 12 GB です"],
    );
    const service = { ...status().service, monitor: false };
    expect(alertsOf(status({ service }), now)).toHaveLength(1);
  });

  it("受けない設定のマシンは、切れていても注意に数えない", () => {
    const off = machine({ enabled: false, connected: false, report: null });
    expect(alertsOf(status({ machines: [off] }), now)).toEqual([]);
  });

  it("AI の利用枠は残量で表し、ゲージで分からない異常だけを言葉にする", () => {
    const read = (usage: ReturnType<typeof windows>, extra = {}) => {
      const value = status();
      value.pools = value.pools.map((p) => ({ ...p, usage, ...extra }));
      return quotaRows(value, now)[0];
    };
    expect(read(windows(week(40)))).toMatchObject({
      week: { remaining: 60, tone: "ok" },
      problem: null,
    });
    expect(read(windows(week(90)))).toMatchObject({ week: { tone: "warn" }, problem: null });
    const extra = {
      kind: "extra_tokens",
      percent_used: 22,
      resets_at: null,
      remaining: "残り31億",
    };
    expect(read(windows(week(100), extra))).toMatchObject({
      week: { remaining: 0, tone: "bad" },
      extra: { remaining: 78, note: "31億" },
      problem: null,
    });
    expect(
      read(windows(week(40)), { usage_failed_at: ago(1), usage_failure: "unauthenticated" })
        ?.problem,
    ).toEqual({ text: "ログインが必要です", tone: "bad" });
    expect(read(windows(week(40)), { manual_paused_until: later(60) })?.problem?.text).toBe(
      "停止中・13:00 まで",
    );
    expect(read({ ...windows(week(40)), measured_at: ago(60) })?.problem?.tone).toBe("warn");
  });

  it("無料枠は、いちばん使っているものの割合を、UTC の今日の分だけで出す", () => {
    const service = {
      ...status().service,
      platform: {
        measured_at: ago(1),
        days: [
          { date: "2026-03-03", requests: 200_000, rows_read: 0, rows_written: 0 },
          { date: "2026-03-04", requests: 10_000, rows_read: 100, rows_written: 75_000 },
        ],
      },
    };
    const platform = healthChecks(status({ service }), now).find((c) => c.id === "platform");
    expect(platform).toMatchObject({ text: "書き込み 75%", tone: "warn" });
  });

  it("知らない理由はまとめて最後に置く", () => {
    expect(
      refusalRows([
        { reason: "Error", count: 9 },
        { reason: "muse_not_sent", count: 2 },
        { reason: "unity_slots_full", count: 5 },
        { reason: "whatever", count: 1 },
      ]),
    ).toEqual([
      { label: "Unity の起動上限", count: 5 },
      { label: "Muse への送信失敗", count: 2 },
      { label: "その他", count: 10 },
    ]);
  });

  it("フォルダ名からプロジェクトを引き、大文字と小文字は区別しない", () => {
    const projects = [
      { id: "a", name: "a", repo: "example/orchard", config: {} },
      { id: "b", name: "b", repo: null, config: { repo_paths: { desk: "D:\\work\\Pond" } } },
    ];
    expect(projectOfFolder("Orchard", projects)?.id).toBe("a");
    expect(projectOfFolder("pond", projects)?.id).toBe("b");
    expect(projectOfFolder("other", projects)).toBeUndefined();
    expect(projectOfFolder(null, projects)).toBeUndefined();
  });

  it("時刻は今日・明日・ほかの日で書き分け、大きさは読みやすい桁にする", () => {
    expect(formatWhen("2026-03-04T05:00:00Z", now)).toBe("14:00");
    expect(formatWhen("2026-03-05T01:00:00Z", now)).toBe("明日 10:00");
    expect(formatWhen("2026-03-07T01:00:00Z", now)).toBe("3/7 10:00");
    expect([gbText(2560), gbText(6 * GB), gbText(460.4 * GB)]).toEqual(["2.5", "6", "460"]);
  });
});

describe("設定", () => {
  const posts: unknown[] = [];
  beforeEach(() => {
    posts.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push([path, JSON.parse(String(init.body))]);
        if (path === "/api/connections") return Response.json([]);
        if (path === "/api/runners") return Response.json({ hub_url: null, devices: [] });
        return Response.json({ ok: true });
      }),
    );
  });

  it("マシンと AI の受ける・使うと同時に動かす数を、その行で変える", async () => {
    show("#/settings");
    fireEvent.click(screen.getByRole("button", { name: "desk の同時実行数を増やす" }));
    fireEvent.click(screen.getByRole("switch", { name: "Claude を有効にする" }));
    await waitFor(() =>
      expect(posts).toEqual([
        ["/api/hosts/desk/settings", { enabled: true, max_concurrency: 5 }],
        ["/api/agents/claude/settings", { enabled: false, max_concurrency: null }],
      ]),
    );
    expect(await screen.findByText("Claude を無効にしました")).toBeTruthy();
  });

  it("マシンのリポジトリの親フォルダを、その行から変える", async () => {
    show("#/settings");
    fireEvent.click(screen.getByRole("button", { name: /desk のリポジトリの親フォルダを変更/ }));
    fireEvent.change(await screen.findByRole("textbox", { name: "フォルダのパス" }), {
      target: { value: "~/Documents/GitHub" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(posts).toEqual([
        [
          "/api/runners/workspace",
          { host: "desk", project: null, path: "~/Documents/GitHub", previous: "~/src" },
        ],
      ]),
    );
    expect(await screen.findByText(/作業フォルダを保存しました/)).toBeTruthy();
  });

  it("プロジェクトごとに、フォルダの無いマシンを名前で出す", () => {
    show("#/settings", status({ machines: [machine({ missing_projects: ["orchard"] })] }));
    const row = document.querySelector('[data-project="orchard"]') as HTMLElement;
    expect(within(row).getByText("フォルダなし：desk")).toBeTruthy();
  });

  it("マシンの画面では、見込みの空きと実際の使用量を並べる", async () => {
    show("#/machines/desk");
    expect(screen.getByText("あと 4 件")).toBeTruthy();
    expect(screen.getByText(/実行中の Unity の実測値は 4 GB です/)).toBeTruthy();
    expect(screen.getByText("1 時間 5 分")).toBeTruthy();
    await screen.findByText("実行設定を読み込めませんでした");
  });
});
