// Mac のメモリに収まる数まで Unity を同時に動かす。Worker の開始前の枠の確認と、1つのプロセスの膨張の検知
import { type LeaseWithContext, workerHostConfigOf } from "@quartetto/core/pure/executor";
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
/** メモリが読めなかった Mac で使う枠 (16GB の Conductor の Mac と同じ) */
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
}

export interface UnityScan {
  memMb: number | null;
  /** 作業フォルダが Unity のプロジェクトか。フォルダを渡さなかったときは null */
  isUnityProject: boolean | null;
  procs: UnityProc[];
  /** その Mac の最後の操作からの秒数 (ioreg の HIDIdleTime)。読めなければ null */
  humanIdleSec: number | null;
  /** 前面のアプリの名前。読めなければ null */
  frontApp: string | null;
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
  const idle = /^QT_IDLE=(\d+)$/m.exec(stdout)?.[1];
  const front = /^QT_FRONT=.*"LSDisplayName"="([^"]*)"/m.exec(stdout)?.[1];
  return {
    memMb: mem ? Math.floor(Number(mem) / 1024 / 1024) : null,
    isUnityProject: proj === undefined ? null : proj === "1",
    procs,
    humanIdleSec: idle === undefined ? null : Number(idle),
    frontApp: front ?? null,
  };
}

/** プロセスが実際に使っているメモリ (footprint が読めなければ rss) */
export function unityUsedMb(p: UnityProc): number {
  return Math.max(p.footprintMb ?? 0, p.rssMb);
}

/** workDir は Mac 側のシェルで $HOME を展開して使う形。危ない文字を含むときは確かめずに通す */
// 閉じてよいかは「いま作業に使われているか」で決めるので、人間の最後の操作と前面のアプリも読む
export const HUMAN_USE_SCAN_LINES = [
  `echo "QT_IDLE=$(/usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ {print int($NF/1000000000); exit}')"`,
  'echo "QT_FRONT=$(/usr/bin/lsappinfo info -only name "$(/usr/bin/lsappinfo front)" 2>/dev/null)"',
];

export function unityScanScript(opts: { workDir?: string; footprint?: boolean } = {}): string {
  const workDir = opts.workDir;
  const lines = ['echo "QT_MEM=$(/usr/sbin/sysctl -n hw.memsize 2>/dev/null)"'];
  if (workDir && /^[\w$/. -]+$/.test(workDir)) {
    lines.push(
      `[ -f "${workDir}/ProjectSettings/ProjectVersion.txt" ] && echo QT_UNITY_PROJECT=1 || echo QT_UNITY_PROJECT=0`,
    );
  }
  lines.push("echo QT_PS", "PATH=/bin:/usr/bin:$PATH ps -axo pid=,rss=,command=");
  if (opts.footprint) {
    // rss は圧縮・スワップに出た分を含まず、膨らんだ Unity が小さく見えるため、footprint で測る
    lines.push(
      "for p in $(/bin/ps -axo pid=,command= | /usr/bin/awk '/Unity\\.app\\/Contents\\/MacOS\\/Unity( |$)/ {print $1}'); do",
      "  /usr/bin/footprint -p $p 2>/dev/null | /usr/bin/grep -m 1 'Footprint:' | /usr/bin/sed 's/^/QT_FP /'",
      "done",
      ...HUMAN_USE_SCAN_LINES,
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
  const host = workerHostConfigOf(lease).ssh_host;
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
  humanIdleSec: number | null;
  frontApp: string | null;
  /** そのプロジェクトで動いている lease (Worker・Muse)。無ければ null */
  leaseId: string | null;
}

/** 人間がこの時間より前に操作していれば、その Mac で作業中とみなす */
export const HUMAN_ACTIVE_SEC = 30 * 60;

/** いま作業に使われているか。人間がその Mac を最近操作したか、そのプロジェクトで lease が動いていれば使われている */
export function unityInUse(b: UnityBloat): boolean {
  if (b.leaseId) return true;
  return b.humanIdleSec === null || b.humanIdleSec < HUMAN_ACTIVE_SEC;
}

export function unityBloatText(b: UnityBloat): string {
  const head = `${b.host} の Unity (pid ${b.pid}) が ${gb(b.usedMb)} まで膨らんでいます (しきい値 ${gb(UNITY_BIG_MB)})。プロジェクト: ${b.projectPath ?? "不明"}。`;
  const idle =
    b.humanIdleSec === null
      ? "最後の操作は読めず"
      : `最後の操作から ${Math.floor(b.humanIdleSec / 60)} 分`;
  const front = b.frontApp ? `、前面は ${b.frontApp}` : "";
  const lease = b.leaseId ? `、${b.leaseId} が使用中` : "、使っている Worker なし";
  const usage = `${idle}${front}${lease}`;
  return unityInUse(b)
    ? `${head}作業中 (${usage})。閉じない・閉じさせない (知らせるだけ)`
    : `${head}いまは使われていないとみられる (${usage})。閉じるかは Conductor が判断する`;
}

interface LeaseDir {
  id: string;
  dir: string;
}

/** 動いている lease と、そのプロジェクトのフォルダ名 (リポジトリ名か local.path の末尾) */
async function activeLeaseDirs(caps: Caps, hubUrl: string): Promise<LeaseDir[]> {
  const [leasesOut, projectsOut] = await Promise.all([
    hubGet(caps.fetch, hubUrl, "/v1/leases", { status: "active" }).catch(() => null),
    hubGet(caps.fetch, hubUrl, "/v1/projects").catch(() => null),
  ]);
  const projects = new Map<string, string>();
  for (const pr of ((projectsOut as { items?: unknown[] } | null)?.items ?? []) as {
    id: string;
    repo?: string | null;
    config?: { local?: { path?: unknown } };
  }[]) {
    const local = pr.config?.local?.path;
    const base = (typeof local === "string" ? local : (pr.repo ?? ""))
      .replace(/\/+$/, "")
      .split("/")
      .pop();
    if (base) projects.set(pr.id, base);
  }
  return (
    ((leasesOut as { items?: unknown[] } | null)?.items ?? []) as {
      id: string;
      project_id: string;
    }[]
  )
    .map((l) => ({ id: l.id, dir: projects.get(l.project_id) ?? "" }))
    .filter((l) => l.dir);
}

/** projectPath のフォルダ名が lease のプロジェクトと同じなら、その lease が使っている */
export function leaseUsing(leases: readonly LeaseDir[], projectPath: string | null): string | null {
  const base = projectPath?.replace(/\/+$/, "").split("/").pop();
  if (!base) return null;
  return leases.find((l) => l.dir === base)?.id ?? null;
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
  const leases = await activeLeaseDirs(caps, hubUrl);
  const found: UnityBloat[] = [];
  for (const host of claudeLocalHosts(executors)) {
    const out = await runShellOnHost(caps, host, unityScanScript({ footprint: true }), {
      timeoutMs: 60_000,
    }).catch(() => null);
    if (!out || out.result.exitCode !== 0) continue;
    const scan = parseUnityScan(out.result.stdout);
    for (const p of scan.procs) {
      const used = unityUsedMb(p);
      if (used > UNITY_BIG_MB)
        found.push({
          host,
          pid: p.pid,
          usedMb: used,
          projectPath: p.projectPath,
          humanIdleSec: scan.humanIdleSec,
          frontApp: scan.frontApp,
          leaseId: leaseUsing(leases, p.projectPath),
        });
    }
  }
  return found;
}
