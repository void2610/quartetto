import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";
import {
  HUMAN_ACTIVE_SEC,
  UNITY_BIG_MB,
  UNITY_CHECK_EVERY_MS,
  leaseUsing,
  parseUnityProcs,
  parseUnityScan,
  scanUnityBloat,
  unityBloatText,
  unityInUse,
  unityScanScript,
  unitySlotRefusal,
  unitySlotsFor,
} from "../src/unity-budget.js";
import { EXECUTOR_CONFIG } from "./fixtures.js";

const BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
const ps = (pid: number, rssKb: number, args: string) => `${pid} ${rssKb} ${BIN} ${args}`;
const MB = 1024;
const GB = 1024 * MB;

const CI = ps(
  100,
  3 * GB,
  "-batchMode -projectPath /Users/user/ActionsRunner/mac-a-server/_work/color-recollection -runTests",
);
const WORKER = ps(
  101,
  170 * MB,
  "-adb2 -batchMode -noUpm -name AssetImportWorker2 -projectPath /Users/user/ActionsRunner/mac-a-server/_work/color-recollection -logFile x",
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
    const procs = parseUnityProcs([CI, WORKER, HUB, OTHER].join("\n"));
    expect(procs.map((p) => p.pid)).toEqual([100, 101]);
    expect(procs[0]).toMatchObject({
      rssMb: 3072,
      projectPath: "/Users/user/ActionsRunner/mac-a-server/_work/color-recollection",
      worker: false,
    });
    expect(procs[1]?.worker).toBe(true);
  });

  it("-projectPath が無ければ null", () => {
    expect(parseUnityProcs(ps(1, 1024, "-batchMode"))[0]?.projectPath).toBeNull();
  });

  it("メモリと Unity のプロジェクトかどうかも読む", () => {
    const scan = parseUnityScan(scanOut({ memGb: 16, unity: true, lines: [CI] }));
    expect(scan.memMb).toBe(16384);
    expect(scan.isUnityProject).toBe(true);
    expect(parseUnityScan(scanOut({ lines: [] })).isUnityProject).toBeNull();
  });

  it("確かめる作業フォルダの危ない文字は無視する", () => {
    expect(unityScanScript({ workDir: '$HOME/a"; rm -rf /' })).not.toContain("QT_UNITY_PROJECT");
    expect(unityScanScript({ workDir: "$HOME/Documents/GitHub/game" })).toContain(
      "ProjectVersion.txt",
    );
  });
});

describe("Unity の同時に動かせる数", () => {
  it.each([
    [16 * 1024, 2],
    [32 * 1024, 6],
    [8 * 1024, 1],
    [null, 2],
  ])("メモリ %s MB → 枠 %s", (mem, want) => {
    expect(unitySlotsFor(mem)).toBe(want);
  });
});

describe("Worker を始める前の枠の確認", () => {
  const second = ps(110, 2 * GB, "-projectPath /Users/user/Documents/GitHub/other");

  it("枠がいっぱいなら、数とプロジェクトを添えて断る", () => {
    const scan = parseUnityScan(scanOut({ unity: true, lines: [CI, WORKER, second] }));
    const refusal = unitySlotRefusal("mac-a", scan);
    expect(refusal).toContain("mac-a で Unity が 2 個動いていて、枠 (2) がいっぱい");
    expect(refusal).toContain("color-recollection");
    expect(refusal).toContain("/Users/user/Documents/GitHub/other");
  });

  it("AssetImportWorker は数に入れない", () => {
    const scan = parseUnityScan(scanOut({ unity: true, lines: [CI, WORKER, WORKER] }));
    expect(unitySlotRefusal("mac-a", scan)).toBeNull();
  });

  it("Unity のプロジェクトでなければ、動いていても断らない", () => {
    const scan = parseUnityScan(scanOut({ unity: false, lines: [CI, second] }));
    expect(unitySlotRefusal("mac-a", scan)).toBeNull();
  });
});

function bloatCaps(psLines: string[], extra: string[] = []): { caps: Caps; runs: string[] } {
  const runs: string[] = [];
  const fetch = (async () => ({
    ok: true,
    status: 200,
    text: JSON.stringify({
      items: [
        {
          id: "mac-a",
          start: "relay",
          labels: ["tool:claude"],
          enabled: true,
          config: { ...EXECUTOR_CONFIG["claude-local"], ssh_host: "mac-a" },
        },
      ],
    }),
  })) as unknown as HubFetch;
  const caps = {
    fetch,
    selfHost: async () => ({ relayHost: null, hostname: null }),
    processRun: async (argv: string[]) => {
      runs.push(argv.join(" "));
      return {
        exitCode: 0,
        stdout: `${scanOut({ lines: psLines })}${extra.join("\n")}\n`,
        stderr: "",
      };
    },
  } as unknown as Caps;
  return { caps, runs };
}

describe("Unity のプロセスの膨張の検知", () => {
  beforeEach(() => {
    state.unityCheckedAt = null;
  });
  const big = ps(
    500,
    (UNITY_BIG_MB + 1024) * MB,
    "-projectPath /Users/user/Documents/GitHub/color-recollection",
  );

  it("しきい値を超えたプロセスを、プロジェクトと量を含む文で返し、5分は繰り返さない", async () => {
    const { caps } = bloatCaps([CI, big]);
    const found = await scanUnityBloat(caps, "https://hub", 1_000_000);
    expect(found).toEqual([
      {
        host: "mac-a",
        pid: 500,
        usedMb: UNITY_BIG_MB + 1024,
        projectPath: "/Users/user/Documents/GitHub/color-recollection",
        humanIdleSec: null,
        frontApp: null,
        leaseId: null,
      },
    ]);
    const text = unityBloatText(found[0] as (typeof found)[number]);
    expect(text).toContain("/Users/user/Documents/GitHub/color-recollection");
    expect(text).toContain("9.0GB");
    // 人間の最後の操作が読めなければ、作業中とみなして閉じさせない
    expect(text).toContain("作業中");
    expect(await scanUnityBloat(caps, "https://hub", 1_000_000 + UNITY_CHECK_EVERY_MS - 1)).toEqual(
      [],
    );
  });

  it("ps の rss が小さくても、footprint (圧縮・スワップ分を含む) がしきい値を超えていれば返す", async () => {
    const small = ps(600, 1 * GB, "-projectPath /Users/user/Documents/GitHub/color-recollection");
    const { caps } = bloatCaps(
      [small],
      ["QT_FP Unity [600]: 64-bit    Footprint: 89 GB (16384 bytes per page)"],
    );
    const found = await scanUnityBloat(caps, "https://hub", 1_000_000);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ pid: 600, usedMb: 89 * 1024 });
  });

  it("しきい値以下なら何も返さない", async () => {
    const { caps } = bloatCaps([CI, WORKER]);
    expect(await scanUnityBloat(caps, "https://hub", 1_000_000)).toEqual([]);
  });
});

describe("閉じてよいかは、いま作業に使われているかで決める", () => {
  const base = {
    host: "mac-b",
    pid: 9239,
    usedMb: 8.3 * 1024,
    projectPath: "/Users/user/Documents/GitHub/color-recollection",
    frontApp: "Unity",
    leaseId: null,
  };

  it("人間が30分以内に操作していれば、誰が開いたかにかかわらず作業中", () => {
    expect(unityInUse({ ...base, humanIdleSec: 120 })).toBe(true);
    expect(unityBloatText({ ...base, humanIdleSec: 120 })).toContain("閉じない・閉じさせない");
  });

  it("人間が長く操作しておらず、使っている lease も無ければ、使われていないとみる", () => {
    const b = { ...base, humanIdleSec: HUMAN_ACTIVE_SEC + 60, frontApp: "Finder" };
    expect(unityInUse(b)).toBe(false);
    expect(unityBloatText(b)).toContain("いまは使われていないとみられる");
  });

  it("そのプロジェクトで lease が動いていれば、人間が操作していなくても作業中", () => {
    const b = { ...base, humanIdleSec: HUMAN_ACTIVE_SEC * 10, leaseId: "lse_0123456789abcdef" };
    expect(unityInUse(b)).toBe(true);
    expect(unityBloatText(b)).toContain("lse_0123456789abcdef が使用中");
  });

  it("lease はプロジェクトのフォルダ名で突き合わせる", () => {
    const leases = [{ id: "lse_a", dir: "color-recollection" }];
    expect(leaseUsing(leases, "/Users/user/Documents/GitHub/color-recollection/")).toBe("lse_a");
    expect(leaseUsing(leases, "/Users/user/Documents/GitHub/particle-culture")).toBeNull();
    expect(leaseUsing(leases, null)).toBeNull();
  });

  it("見回りの出力から、最後の操作の秒数と前面のアプリを読む", () => {
    const scan = parseUnityScan(
      `${scanOut({ lines: [] })}QT_IDLE=42\nQT_FRONT="LSDisplayName"="Unity"\n`,
    );
    expect(scan.humanIdleSec).toBe(42);
    expect(scan.frontApp).toBe("Unity");
  });
});
