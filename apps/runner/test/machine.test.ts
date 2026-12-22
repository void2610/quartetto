import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { platformDays, platformUsage } from "../monitor/platform-usage.js";
import type { ProcessRun } from "../src/caps.js";
import { elapsedMinutes, macMemoryUsedMb, machineMeter, parseWindows } from "../src/machine.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ok = (stdout: string) => ({
  exitCode: 0,
  stdout,
  stderr: "",
  isStdoutTruncated: false,
  isStderrTruncated: false,
});
const UNITY = "/Applications/Unity/Hub/Editor/6000/Unity.app/Contents/MacOS/Unity";
const first = `QT_SWAP=total = 7168.00M  used = 5860.25M  free = 1307.75M  (encrypted)
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages active:                               65536.
Pages wired down:                           65536.
Pages occupied by compressor:               65536.
QT_MEM=34359738368
QT_PS
 10 1048576 ${UNITY} -projectPath /Users/someone/src/game-a
 11 1048576 ${UNITY} -adb2 -projectPath /Users/someone/src/game-a
 12 1048576 ${UNITY} -batchmode -projectPath /Users/someone/actions-runner/_work/game-b/game-b
 13 1048576 ${UNITY} -projectPath /Users/someone/src/game-c
`;
const second = `   10    02:35:10
   12       05:00
   13  1-00:00:30
QT_FP Unity [10]: 64-bit    Footprint: 6 GB (16384 bytes per page)
QT_FP Unity [12]: 64-bit    Footprint: 3900 MB (16384 bytes per page)
QT_SSH
13
`;

it("Mac では、重い作業のメモリを圧縮前の量で、開いた経路と一緒に報告する", async () => {
  const run = vi.fn<ProcessRun>(async (argv) =>
    ok(argv[2]?.includes("vm.swapusage") ? first : second),
  );
  const measure = machineMeter({ processRun: run }, "darwin");
  const report = await measure();
  expect(report?.memory.used_mb).toBe(3072);
  expect(report?.swap).toEqual({ total_mb: 7168, used_mb: 5860 });
  expect(report?.heavy).toEqual([
    { workload: "unity", folder: "game-a", memory_mb: 6144, origin: "local", minutes: 155 },
    { workload: "unity", folder: "game-b", memory_mb: 3900, origin: "ci", minutes: 5 },
    { workload: "unity", folder: "game-c", memory_mb: 1024, origin: "ai", minutes: 1440 },
  ]);
  expect(report?.unity_room).toBe(9);
  expect(JSON.stringify(report)).not.toContain("someone");
  await measure();
  // 測れたものは5分のあいだ測り直さない
  expect(run.mock.calls.at(-1)?.[0][2]).not.toContain("footprint -p 10 ");
});

it("測れないときは、Runner を止めずに空で返す", async () => {
  const measure = machineMeter({ processRun: async () => ({ ...ok(""), exitCode: 1 }) }, "darwin");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await measure()).toBeUndefined();
  expect(await measure()).toBeUndefined();
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});

it("Windows の値を読み、取り込み用の子プロセスは数えない", () => {
  const gb = 1024 ** 3;
  const report = parseWindows(
    JSON.stringify({
      total_kb: 16 * 1024 * 1024,
      free_kb: 4 * 1024 * 1024,
      page_mb: 4096,
      page_used_mb: 512,
      load: 50,
      cores: 16,
      disk: 465 * gb,
      disk_free: 65 * gb,
      procs: [
        {
          name: "Unity.exe",
          bytes: 5 * gb,
          command: '"C:\\Unity\\Unity.exe" -projectPath "C:\\src\\game a"',
          minutes: 12,
        },
        {
          name: "Unity.exe",
          bytes: gb,
          command: "Unity.exe -adb2 -projectPath C:\\src\\b",
          minutes: 1,
        },
        {
          name: "UnrealEditor.exe",
          bytes: 7 * gb,
          command: '"C:\\UE\\UnrealEditor.exe" "C:\\src\\shooter\\Shooter.uproject"',
          minutes: 3,
        },
      ],
    }),
  );
  expect(report).toMatchObject({
    load: 8,
    memory: { total_mb: 16384, used_mb: 12288 },
    disk: { free_mb: 65 * 1024 },
    heavy: [
      { workload: "unity", folder: "game a", memory_mb: 5120, origin: "local" },
      { workload: "unreal", folder: "shooter", memory_mb: 7168 },
    ],
  });
});

it("経過時間とメモリの書式を読む", () => {
  expect(elapsedMinutes("05:00")).toBe(5);
  expect(elapsedMinutes("2-03:04:05")).toBe(2 * 1440 + 184);
  expect(elapsedMinutes("?")).toBeNull();
  expect(macMemoryUsedMb("")).toBe(0);
});

const reply = {
  data: {
    viewer: {
      accounts: [
        {
          workers: [
            { dimensions: { date: "2026-01-02" }, sum: { requests: 5 } },
            { dimensions: { date: "2026-01-01" }, sum: { requests: 3 } },
          ],
          d1: [{ dimensions: { date: "2026-01-02" }, sum: { rowsRead: 7, rowsWritten: 2 } }],
        },
      ],
    },
  },
};

it("Cloudflare の使用量を日付ごとにまとめ、配信の設定がある端末からだけ送る", async () => {
  expect(platformDays(reply)).toEqual([
    { date: "2026-01-01", requests: 3, rows_read: 0, rows_written: 0 },
    { date: "2026-01-02", requests: 5, rows_read: 7, rows_written: 2 },
  ]);
  expect(() => platformDays({ data: null, errors: [{}] })).toThrow();

  const dir = mkdtempSync(join(tmpdir(), "qt-platform-"));
  dirs.push(dir);
  const env = { QT_CONNECTION_FILE: join(dir, "connection.json"), CLOUDFLARE_API_TOKEN: "t" };
  const hub = vi.fn(async () => ({ status: 200, ok: true, text: "{}" }));
  const request = vi.fn(async () => Response.json(reply));
  const tick = platformUsage({ fetch: hub }, "https://hub.example", env, request as never);
  const now = new Date("2026-01-02T00:00:00Z");
  expect(await tick(now)).toBe(false);
  expect(request).not.toHaveBeenCalled();
  writeFileSync(join(dir, "instance.json"), JSON.stringify({ cloudflare: { account_id: "a" } }));
  expect(await tick(now)).toBe(true);
  expect(await tick(new Date(+now + 60_000))).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
  expect(hub).toHaveBeenCalledTimes(1);
});
