import { describe, expect, it } from "vitest";
import {
  UNITY_CLOSE_GRACE_SECONDS,
  closeUloopUnity,
  uloopUnityPids,
  unityCloseScript,
} from "../src/unity-close.js";

const BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
const WORK = "/Users/shuya/Documents/GitHub/color-recollection";
const row = (pid: number, ppid: number, args: string) => `${pid} ${ppid} ${BIN} ${args}`;

const ULOOP = row(100, 1, `-projectPath ${WORK} -useHub -launchedByUloop -hubIPC`);
const WORKER = row(101, 100, `-adb2 -batchMode -name AssetImportWorker0 -projectPath ${WORK}`);
const HUMAN = row(200, 1, `-projectPath ${WORK} -useHub`);
const OTHER = row(300, 1, "-projectPath /Users/shuya/Documents/GitHub/other -launchedByUloop");
const HUB = "400 1 /Applications/Unity Hub.app/Contents/MacOS/Unity Hub";

describe("uloopUnityPids", () => {
  it("作業フォルダを開いた -launchedByUloop のエディターと、その子の AssetImportWorker を返す", () => {
    expect(uloopUnityPids([ULOOP, WORKER, HUB].join("\n"), WORK).sort()).toEqual([100, 101]);
  });

  it("-launchedByUloop の無い (人間が開いた) Unity は閉じない", () => {
    expect(uloopUnityPids(HUMAN, WORK)).toEqual([]);
  });

  it("ほかのフォルダの Unity は閉じない", () => {
    expect(uloopUnityPids([OTHER, ULOOP].join("\n"), WORK)).toEqual([100]);
    expect(uloopUnityPids(OTHER, WORK)).toEqual([]);
  });

  it("人間のエディターに付いた worker も拾わない", () => {
    const humanWorker = row(201, 200, `-adb2 -projectPath ${WORK}`);
    expect(uloopUnityPids([HUMAN, humanWorker, ULOOP].join("\n"), WORK)).toEqual([100]);
  });

  it("末尾のスラッシュの違いは同じフォルダとして扱う", () => {
    expect(uloopUnityPids(ULOOP, `${WORK}/`)).toEqual([100]);
  });
});

describe("unityCloseScript", () => {
  it("TERM のあと猶予をおいて、閉じないものだけ KILL する", () => {
    const s = unityCloseScript([100, 101]);
    expect(s).toContain('pids="100 101"');
    expect(s.indexOf("kill -TERM")).toBeLessThan(s.indexOf("kill -KILL"));
    expect(s).toContain(`-lt ${UNITY_CLOSE_GRACE_SECONDS}`);
  });
});

describe("closeUloopUnity", () => {
  it("該当が無ければ kill を走らせない", async () => {
    const scripts: string[] = [];
    const closed = await closeUloopUnity(async (s) => {
      scripts.push(s);
      return HUMAN;
    }, WORK);
    expect(closed).toEqual([]);
    expect(scripts).toHaveLength(1);
  });

  it("該当すれば閉じて pid を返す", async () => {
    const scripts: string[] = [];
    const closed = await closeUloopUnity(async (s) => {
      scripts.push(s);
      return scripts.length === 1 ? [ULOOP, WORKER].join("\n") : "";
    }, WORK);
    expect(closed.sort()).toEqual([100, 101]);
    expect(scripts[1]).toContain("kill -TERM");
  });
});
