import { describe, expect, it } from "vitest";
import {
  type CompanionKindDef,
  closeCompanionProcesses,
  companionPids,
  registerCompanionKind,
} from "../src/companion-processes.js";
const WORK = "/work/app";
const UNITY_BIN = "/Applications/Unity/Hub/Editor/6000.3.10f1/Unity.app/Contents/MacOS/Unity";
const PS = [
  `100 1 ${UNITY_BIN} -projectPath ${WORK} -useHub -launchedByUloop -hubIPC`,
  `101 100 ${UNITY_BIN} -adb2 -batchMode -name AssetImportWorker0 -projectPath ${WORK}`,
  `200 1 ${UNITY_BIN} -projectPath ${WORK} -useHub`,
  `300 1 node ${WORK}/node_modules/vite/bin/vite.js --root ${WORK}`,
  "301 300 /usr/local/bin/esbuild --service=0.25.0 --ping",
  `400 1 /usr/bin/xcodebuild -project ${WORK}/App.xcodeproj -scheme App -destination platform=iOS Simulator`,
  "401 400 /Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
  "500 1 node /other/project/node_modules/vite/bin/vite.js --root /other/project",
].join("\n");

describe("companionPids", () => {
  it("Unity・開発用サーバー・iOS シミュレーターの根と子を種類ごとに返す", () => {
    const groups = companionPids(PS, WORK);
    const byKind = new Map(groups.map((g) => [g.kind, g.pids.sort()]));
    expect(byKind.get("unity-editor")).toEqual([100, 101]);
    expect(byKind.get("dev-server")).toEqual([300, 301]);
    expect(byKind.get("ios-simulator")).toEqual([400, 401]);
  });

  it("人間の Unity と、ほかのフォルダの開発用サーバーは拾わない", () => {
    const all = companionPids(PS, WORK).flatMap((g) => g.pids);
    expect(all).not.toContain(200);
    expect(all).not.toContain(500);
  });
});

describe("closeCompanionProcesses", () => {
  it("種類ごとに TERM のスクリプトを流し、止めた分を返す", async () => {
    const scripts: string[] = [];
    const closed = await closeCompanionProcesses(async (s) => {
      scripts.push(s);
      return scripts.length === 1 ? PS : "";
    }, WORK);
    expect(closed.map((c) => c.kind).sort()).toEqual([
      "dev-server",
      "ios-simulator",
      "unity-editor",
    ]);
    expect(scripts).toHaveLength(4);
    for (const s of scripts.slice(1)) {
      expect(s).toContain("kill -TERM");
      expect(s.indexOf("kill -TERM")).toBeLessThan(s.indexOf("kill -KILL"));
    }
    const unityScript = scripts.find((s) => s.includes('pids="100 101"'));
    expect(unityScript).toContain("-lt 30");
  });

  it("種類の定義を足すだけで、検出と後片付けに効く", async () => {
    const kinds: CompanionKindDef[] = [];
    registerCompanionKind(
      {
        kind: "custom-server",
        graceSeconds: 3,
        roots: (procs, workdir) =>
          procs
            .filter((p) => p.command.includes(workdir) && p.command.includes("myserver"))
            .map((p) => p.pid),
      },
      kinds,
    );
    const ps = [`900 1 myserver --root ${WORK}`, "901 900 myserver-worker"].join("\n");
    expect(companionPids(ps, WORK, kinds)).toEqual([
      { kind: "custom-server", graceSeconds: 3, pids: [900, 901] },
    ]);
    const scripts: string[] = [];
    const closed = await closeCompanionProcesses(
      async (s) => {
        scripts.push(s);
        return scripts.length === 1 ? ps : "";
      },
      WORK,
      kinds,
    );
    expect(closed).toEqual([{ kind: "custom-server", pids: [900, 901] }]);
    expect(scripts[1]).toContain("-lt 3");
  });
});
