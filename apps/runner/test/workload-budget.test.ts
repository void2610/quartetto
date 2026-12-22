import { WORKLOADS, assessWorkload } from "@quartetto/core/pure/workloads";
const unity = WORKLOADS.find((w) => w.id === "unity");
if (!unity) throw new Error("Unity の設定が必要です");
const UNITY_BIG_MB = unity.alertMb;
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";
import {
  type HostScan,
  hostScanScript,
  localFullWorkloads,
  parseHostScan,
  parseProcesses,
  refusalMessage,
  slotsFor,
} from "../src/workload-budget.js";
import { AGENT_CONFIG } from "./fixtures.js";

const budgetRefusal = (host: string, scan: HostScan, data?: unknown) =>
  refusalMessage(host, scan, assessWorkload(data, scan));
const BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
const ps = (pid: number, rssKb: number, args: string) => `${pid} ${rssKb} ${BIN} ${args}`;
const MB = 1024;
const GB = 1024 * MB;

const CI = ps(
  100,
  3 * GB,
  "-batchMode -projectPath /Users/user/ActionsRunner/mac-a-server/_work/color-journal -runTests",
);
const WORKER = ps(
  101,
  170 * MB,
  "-adb2 -batchMode -noUpm -name AssetImportWorker2 -projectPath /Users/user/ActionsRunner/mac-a-server/_work/color-journal -logFile x",
);
const HUB = "200 99999 /Applications/Unity Hub.app/Contents/MacOS/Unity Hub";
const OTHER = "300 1000 /usr/bin/ssh mac-a";

function scanOut(opts: { memGb?: number; unity?: boolean; lines: string[] }): string {
  return [
    `QT_MEM=${(opts.memGb ?? 16) * 1024 * 1024 * 1024}`,
    ...(opts.unity === undefined ? [] : [`QT_UNITY_PROJECT=${opts.unity ? 1 : 0}`]),
    "QT_PS",
    ...opts.lines,
    "",
  ].join("\n");
}

describe("Unity のプロセスの読み取り", () => {
  it("エディターと AssetImportWorker だけを拾い、Unity Hub や別のコマンドは拾わない", () => {
    const procs = parseProcesses([CI, WORKER, HUB, OTHER].join("\n"));
    expect(procs.map((p) => p.pid)).toEqual([100, 101]);
    expect(procs[0]).toMatchObject({
      rssMb: 3072,
      projectPath: "/Users/user/ActionsRunner/mac-a-server/_work/color-journal",
      worker: false,
    });
    expect(procs[1]?.worker).toBe(true);
  });

  it("-projectPath が無ければ null", () => {
    expect(parseProcesses(ps(1, 1024, "-batchMode"))[0]?.projectPath).toBeNull();
  });

  it("メモリと Unity のプロジェクトかどうかも読む", () => {
    const scan = parseHostScan(scanOut({ memGb: 16, unity: true, lines: [CI] }));
    expect(scan.memMb).toBe(16384);
    expect(scan.detected?.id).toBe("unity");
    expect(parseHostScan(scanOut({ lines: [] })).detected).toBeNull();
  });

  it("確かめる作業フォルダの危ない文字は無視する", () => {
    expect(hostScanScript({ workDir: '$HOME/a"; rm -rf /' })).not.toContain("QT_UNITY_PROJECT");
    expect(hostScanScript({ workDir: "$HOME/Documents/GitHub/game" })).toContain(
      "ProjectVersion.txt",
    );
  });
});

describe("Unity の同時に動かせる数", () => {
  it.each([
    [16 * 1024, 5],
    [32 * 1024, 12],
    [8 * 1024, 2],
    [null, 5],
  ])("メモリ %s MB → 枠 %s", (mem, want) => {
    expect(slotsFor(mem, unity.estimateMb)).toBe(want);
  });
});

describe("Worker を始める前の枠の確認", () => {
  const second = ps(110, 2 * GB, "-projectPath /Users/user/Documents/GitHub/other");

  it("枠がいっぱいなら、数とプロジェクトを添えて断る", () => {
    const scan = parseHostScan(scanOut({ memGb: 8, unity: true, lines: [CI, WORKER, second] }));
    const refusal = budgetRefusal("mac-a", scan);
    expect(refusal).toContain("mac-a で Unity が 2 個動いていて、枠 (2) がいっぱい");
    expect(refusal).toContain("color-journal");
    expect(refusal).toContain("/Users/user/Documents/GitHub/other");
  });

  it("AssetImportWorker は数に入れない", () => {
    const scan = parseHostScan(scanOut({ unity: true, lines: [CI, WORKER, WORKER] }));
    expect(budgetRefusal("mac-a", scan)).toBeNull();
  });

  it("Unity のプロジェクトでなければ、動いていても断らない", () => {
    const scan = parseHostScan(scanOut({ unity: false, lines: [CI, second] }));
    expect(budgetRefusal("mac-a", scan)).toBeNull();
  });
});

it("見回りの出力から、最後の操作の秒数と前面のアプリを読む", () => {
  const scan = parseHostScan(`${scanOut({ lines: [] })}QT_IDLE=42\nQT_FRONT="pid"=2739\n`);
  expect(scan).toMatchObject({ humanIdleSec: 42, frontPid: 2739 });
});

describe("異なる重い作業が同じ Mac のメモリを使う", () => {
  const unreal =
    "501 1048576 /UE/UnrealEditor.app/Contents/MacOS/UnrealEditor /src/My Game/Demo.uproject";
  const build = "502 1048576 /usr/bin/xcodebuild -project /src/Demo/App.xcodeproj";
  it("見積もりの合計を使い、台に余裕があれば通す", () => {
    const scan = parseHostScan(scanOut({ unity: true, lines: [unreal, build] }));
    expect(budgetRefusal("host", scan)).toContain("Unreal Editor");
    expect(budgetRefusal("host", { ...scan, memMb: 32768 })).toBeNull();
    expect(scan.procs.map((p) => p.projectPath)).toEqual(["/src/My Game", "/src/Demo"]);
  });
  it("登録していない作業も必要量を指定でき、普通のタスクは妨げない", () => {
    const scan = parseHostScan(scanOut({ memGb: 8, lines: [CI] }));
    expect(budgetRefusal("host", scan, { memory_mb: 3072 })).toBeNull();
    expect(budgetRefusal("host", scan, { memory_mb: 3073 })).toBeTruthy();
    expect(budgetRefusal("host", scan, { workload: "unreal" })).toBeTruthy();
    expect(budgetRefusal("host", scan)).toBeNull();
  });
  it("検出した Unreal、指定したビルドにも稼働中の実測を反映する", () => {
    const scan = parseHostScan(
      `QT_UNREAL_PROJECT=1\n${scanOut({ lines: [ps(101, 11 * GB, "-batchMode")] })}`,
    );
    expect(budgetRefusal("host", scan)).toContain("Unreal Editor");
    expect(budgetRefusal("host", scan, { workload: "xcodebuild" })).toContain("Xcode");
  });
});

it("自分の台でいま始められない重い作業を返し、調べられなければ空きがあるとみなす", async () => {
  const scan = (lines: string[], memGb = 16, exitCode = 0) =>
    localFullWorkloads({
      processRun: async () => ({ exitCode, stdout: scanOut({ memGb, lines }), stderr: "" }),
    } as unknown as Caps);
  const other = ps(110, 2 * GB, "-projectPath /Users/user/Documents/GitHub/other");
  expect(await scan([])).toEqual([]);
  expect(await scan([CI, WORKER, other], 8)).toEqual(["unity", "unreal", "xcodebuild"]);
  expect(await scan([CI, other], 8, 1)).toEqual([]);
});
