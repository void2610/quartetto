// Mac のメモリに収まる数まで Unity を同時に動かす。Worker の開始前の枠の確認と、1つのプロセスの膨張の検知
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "./caps.js";
import { workDirShell } from "./executors/claude-local.js";
import { runShellOnHost } from "./host-shell.js";
import { claudeLocalHosts } from "./host-sweep.js";
import { hubGet } from "./hub-client.js";
import { state } from "./state.js";

/** 1つの Unity のプロセスのメモリ (footprint) がこれを超えたら Conductor に知らせる */
export const UNITY_BIG_MB = 8192;
export const UNITY_CHECK_EVERY_MS = 5 * 60_000;
/** OS・常駐・Worker の claude などに残すメモリ */
export const UNITY_RESERVED_MB = 6144;
/** Unity のエディター1つが PlayMode のテストを回すときの見積り (実測は docs/operations.md) */
export const UNITY_PER_EDITOR_MB = 4096;
/** メモリが読めなかった Mac で使う枠 (16GB の mac01 と同じ) */
export const UNITY_FALLBACK_SLOTS = 2;

export interface UnityProc {
  pid: number;
  /** ps の rss。圧縮・スワップに出た分を含まないため、膨らんだ Unity でも小さく見える */
  rssMb: number;
  /** footprint の値 (圧縮・スワップ分を含む)。測っていなければ null */
  footprintMb: number | null;
  projectPath: string | null;
  /** AssetImportWorker (-adb2)。エディター本体の子で、数には入れない */
  worker: boolean;
  /** Worker の道具 (uloop) が開いたもの。印が無ければ人間が開いたもので、閉じてはいけない */
  launchedByUloop: boolean;
}

export interface UnityScan {
  memMb: number | null;
  /** 作業フォルダが Unity のプロジェクトか。フォルダを渡さなかったときは null */
  isUnityProject: boolean | null;
  procs: UnityProc[];
}

const UNITY_BIN_RE = /Unity\.app\/Contents\/MacOS\/Unity(?:\s|$)/;
const PROJECT_PATH_RE = /-projectPath\s+(.+?)(?=\s+-[A-Za-z]|$)/;

/** 同時に動かせるエディターの数 (メモリから OS 等の分を引き、1つ分の見積りで割る。最低 1) */
export function unitySlotsFor(memMb: number | null): number {
  if (memMb === null) return UNITY_FALLBACK_SLOTS;
  return Math.max(1, Math.floor((memMb - UNITY_RESERVED_MB) / UNITY_PER_EDITOR_MB));
}

/** ps の出力 (pid rss command) から Unity のエディターとその子を取る */
export function parseUnityProcs(ps: string): UnityProc[] {
  const procs: UnityProc[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m?.[3] || !UNITY_BIN_RE.test(m[3])) continue;
    const command = m[3];
    procs.push({
      pid: Number(m[1]),
      rssMb: Math.floor(Number(m[2]) / 1024),
      footprintMb: null,
      projectPath: PROJECT_PATH_RE.exec(command)?.[1] ?? null,
      worker: /\s-adb2(\s|$)/.test(command),
      launchedByUloop: /\s-launchedByUloop(\s|$)/.test(command),
    });
  }
  return procs;
}

const FOOTPRINT_UNIT_MB: Record<string, number> = {
  B: 1 / 1048576,
  KB: 1 / 1024,
  MB: 1,
  GB: 1024,
  TB: 1048576,
};

/** `QT_FP Unity [75455]: 64-bit    Footprint: 89 GB (...)` の行を pid → MB にする */
function parseFootprints(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const m of stdout.matchAll(
    /^QT_FP .*\[(\d+)\].*Footprint:\s+([\d.]+)\s*(B|KB|MB|GB|TB)\b/gm,
  )) {
    out.set(Number(m[1]), Math.floor(Number(m[2]) * (FOOTPRINT_UNIT_MB[m[3] ?? "MB"] ?? 1)));
  }
  return out;
}

export function parseUnityScan(stdout: string): UnityScan {
  const mem = /^QT_MEM=(\d+)$/m.exec(stdout)?.[1];
  const proj = /^QT_UNITY_PROJECT=([01])$/m.exec(stdout)?.[1];
  const fp = parseFootprints(stdout);
  const procs = parseUnityProcs(stdout.split("QT_PS\n")[1] ?? "").map((p) => ({
    ...p,
    footprintMb: fp.get(p.pid) ?? null,
  }));
  return {
    memMb: mem ? Math.floor(Number(mem) / 1024 / 1024) : null,
    isUnityProject: proj === undefined ? null : proj === "1",
    procs,
  };
}

/** プロセスが実際に使っているメモリ (footprint が読めなければ rss) */
export function unityUsedMb(p: UnityProc): number {
  return Math.max(p.footprintMb ?? 0, p.rssMb);
}

/** workDir は Mac 側のシェルで $HOME を展開して使う形。危ない文字を含むときは確かめずに通す */
export function unityScanScript(opts: { workDir?: string; footprint?: boolean } = {}): string {
  const workDir = opts.workDir;
  const lines = ['echo "QT_MEM=$(/usr/sbin/sysctl -n hw.memsize 2>/dev/null)"'];
  if (workDir && /^[\w$/. -]+$/.test(workDir)) {
    lines.push(
      `[ -f "${workDir}/ProjectSettings/ProjectVersion.txt" ] && echo QT_UNITY_PROJECT=1 || echo QT_UNITY_PROJECT=0`,
    );
  }
  lines.push("echo QT_PS", "/bin/ps -axo pid=,rss=,command=");
  if (opts.footprint) {
    // rss は圧縮・スワップに出た分を含まず、膨らんだ Unity が小さく見えるため、footprint で測る
    lines.push(
      "for p in $(/bin/ps -axo pid=,command= | /usr/bin/awk '/Unity\\.app\\/Contents\\/MacOS\\/Unity( |$)/ {print $1}'); do",
      "  /usr/bin/footprint -p $p 2>/dev/null | /usr/bin/grep -mac01 'Footprint:' | /usr/bin/sed 's/^/QT_FP /'",
      "done",
    );
  }
  return lines.join("\n");
}

const gb = (mb: number): string => `${(mb / 1024).toFixed(1)}GB`;
const where = (p: UnityProc): string => p.projectPath ?? "プロジェクト不明";

/** 枠がいっぱいなら断る理由。Unity のプロジェクトでなければ、または枠が空いていれば null */
export function unitySlotRefusal(host: string, scan: UnityScan): string | null {
  if (!scan.isUnityProject) return null;
  const slots = unitySlotsFor(scan.memMb);
  const editors = scan.procs.filter((p) => !p.worker);
  if (editors.length < slots) return null;
  const list = editors.map((p) => `pid ${p.pid} ${gb(unityUsedMb(p))} ${where(p)}`).join(" / ");
  return `${host} で Unity が ${editors.length} 個動いていて、枠 (${slots}) がいっぱいです (${list})。CI や別の Worker の Unity が終わってから始めること`;
}

/** claude-local の Worker を始める前の確認。断る理由を返す。読めなかったときは通す */
export async function unitySlotCheck(caps: Caps, lease: LeaseWithContext): Promise<string | null> {
  if (lease.executor.kind !== "claude-local") return null;
  const host = lease.executor.config.ssh_host;
  if (typeof host !== "string" || !host) return null;
  const out = await runShellOnHost(
    caps,
    host,
    unityScanScript({ workDir: workDirShell(lease) }),
  ).catch(() => null);
  if (!out || out.result.exitCode !== 0) return null;
  return unitySlotRefusal(host, parseUnityScan(out.result.stdout));
}

export interface UnityBloat {
  host: string;
  pid: number;
  usedMb: number;
  projectPath: string | null;
  launchedByUloop: boolean;
}

export function unityBloatText(b: UnityBloat): string {
  const owner = b.launchedByUloop
    ? "Worker が開いたもの"
    : "人間が開いたもの。閉じない・閉じさせない (知らせるだけ)";
  return `${b.host} の Unity (pid ${b.pid}) が ${gb(b.usedMb)} まで膨らんでいます (しきい値 ${gb(UNITY_BIG_MB)})。プロジェクト: ${b.projectPath ?? "不明"}。${owner}`;
}

/** しきい値を超えた Unity のプロセスを各 Mac から集める (5分おき) */
export async function scanUnityBloat(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<UnityBloat[]> {
  if (state.unityCheckedAt && now - state.unityCheckedAt < UNITY_CHECK_EVERY_MS) return [];
  state.unityCheckedAt = now;
  const executors = await hubGet(caps.fetch, hubUrl, "/v1/executors").catch(() => null);
  if (!executors) return [];
  const found: UnityBloat[] = [];
  for (const host of claudeLocalHosts(executors)) {
    const out = await runShellOnHost(caps, host, unityScanScript({ footprint: true }), {
      timeoutMs: 60_000,
    }).catch(() => null);
    if (!out || out.result.exitCode !== 0) continue;
    for (const p of parseUnityScan(out.result.stdout).procs) {
      const used = unityUsedMb(p);
      if (used > UNITY_BIG_MB)
        found.push({
          host,
          pid: p.pid,
          usedMb: used,
          projectPath: p.projectPath,
          launchedByUloop: p.launchedByUloop,
        });
    }
  }
  return found;
}
