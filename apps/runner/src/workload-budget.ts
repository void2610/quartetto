import { type LeaseWithContext, workerHostConfigOf } from "@quartetto/core/pure/worker";
import {
  CHECK_EVERY_MS,
  FALLBACK_MEMORY_MB,
  RESERVED_MB,
  WORKLOADS,
  type Workload,
  type WorkloadDecision,
  assessWorkload,
  hasWorkloadOverride,
  usedMb,
} from "@quartetto/core/pure/workloads";
import {
  projectLocalOf,
  workspaceOverride,
  workspacePath,
} from "@quartetto/core/pure/workspace-path";
import { browserWorkHost, workDirShell } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import { runShellOnHost } from "./host-shell.js";
import { relayHostsOf } from "./host-sweep.js";
import { hubGet, hubPatch } from "./hub-client.js";
import { state } from "./state.js";
export { CHECK_EVERY_MS, usedMb } from "@quartetto/core/pure/workloads";

export interface HeavyProcess {
  workload: Workload;
  pid: number;
  /** ps の rss。圧縮・スワップに出た分を含まないため、膨らんだ Unity でも小さく見える */
  rssMb: number;
  /** footprint の値 (圧縮・スワップ分を含む)。測っていなければ null */
  footprintMb: number | null;
  projectPath: string | null;
  /** AssetImportWorker (-adb2)。エディター本体の子で、数には入れない */
  worker: boolean;
}

export interface HostScan {
  memMb: number | null;
  detected: Workload | null;
  procs: HeavyProcess[];
  /** その Mac の最後の操作からの秒数 (ioreg の HIDIdleTime)。読めなければ null */
  humanIdleSec: number | null;
  /** 前面のアプリの名前。読めなければ null */
  frontApp: string | null;
}

export function slotsFor(memMb: number | null, estimateMb: number): number {
  return Math.max(1, Math.floor(((memMb ?? FALLBACK_MEMORY_MB) - RESERVED_MB) / estimateMb));
}

export function parseProcesses(ps: string): HeavyProcess[] {
  const procs: HeavyProcess[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m?.[3]) continue;
    const command = m[3];
    const workload = WORKLOADS.find((w) => {
      const end = command.indexOf(w.binary);
      if (end < 0 || (end > 0 && command[end - 1] !== "/")) return false;
      return (
        !command.slice(0, end).includes(" -") &&
        /^(?:\s|$)/.test(command.slice(end + w.binary.length))
      );
    });
    if (!workload) continue;
    procs.push({
      pid: Number(m[1]),
      rssMb: Math.floor(Number(m[2]) / 1024),
      footprintMb: null,
      workload,
      projectPath: workload.projectPath?.(command) ?? null,
      worker: workload.childFlag ? command.split(/\s+/).includes(workload.childFlag) : false,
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

export function parseHostScan(stdout: string): HostScan {
  const mem = /^QT_MEM=(\d+)$/m.exec(stdout)?.[1];
  const detected =
    WORKLOADS.find((w) => stdout.split("\n").includes(`QT_${w.id.toUpperCase()}_PROJECT=1`)) ??
    null;
  const fp = parseFootprints(stdout);
  const procs = parseProcesses(stdout.split("QT_PS\n")[1] ?? "").map((p) => ({
    ...p,
    footprintMb: fp.get(p.pid) ?? null,
  }));
  const idle = /^QT_IDLE=(\d+)$/m.exec(stdout)?.[1];
  const front = /^QT_FRONT=.*"LSDisplayName"="([^"]*)"/m.exec(stdout)?.[1];
  return {
    memMb: mem ? Math.floor(Number(mem) / 1024 / 1024) : null,
    detected,
    procs,
    humanIdleSec: idle === undefined ? null : Number(idle),
    frontApp: front ?? null,
  };
}

/** workDir は Mac 側のシェルで $HOME を展開して使う形。危ない文字を含むときは確かめずに通す */
// 閉じてよいかは「いま作業に使われているか」で決めるので、人間の最後の操作と前面のアプリも読む
export const HUMAN_USE_SCAN_LINES = [
  `echo "QT_IDLE=$(/usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ {print int($NF/1000000000); exit}')"`,
  'echo "QT_FRONT=$(/usr/bin/lsappinfo info -only name "$(/usr/bin/lsappinfo front)" 2>/dev/null)"',
];

export function hostScanScript(opts: { workDir?: string; footprint?: boolean } = {}): string {
  const workDir = opts.workDir;
  const lines = ['echo "QT_MEM=$(/usr/sbin/sysctl -n hw.memsize 2>/dev/null)"'];
  if (workDir && workspacePath(workDir.replace(/^\$HOME\//, "~/"))) {
    for (const w of WORKLOADS) {
      if (!w.projectMarker) continue;
      const marker = w.projectMarker.replace("*", '"*"');
      lines.push(
        `for f in "${workDir}/${marker}"; do if [ -f "$f" ]; then echo QT_${w.id.toUpperCase()}_PROJECT=1; break; fi; done`,
      );
    }
  }
  lines.push("echo QT_PS", "PATH=/bin:/usr/bin:$PATH ps -axo pid=,rss=,command=");
  if (opts.footprint) {
    const patterns = WORKLOADS.map((w) =>
      w.binary.replaceAll(".", "\\.").replaceAll("/", "\\/"),
    ).join("|");
    lines.push(
      `for p in $(/bin/ps -axo pid=,command= | /usr/bin/awk '/(\\/| )(${patterns})( |$)/ {print $1}'); do`,
      "  /usr/bin/footprint -p $p 2>/dev/null | /usr/bin/grep -m 1 'Footprint:' | /usr/bin/sed 's/^/QT_FP /'",
      "done",
      ...HUMAN_USE_SCAN_LINES,
    );
  }
  return lines.join("\n");
}

const gb = (mb: number): string => `${(mb / 1024).toFixed(1)}GB`;
const where = (p: HeavyProcess): string => p.projectPath ?? "プロジェクト不明";

export function budgetRefusal(host: string, scan: HostScan, data?: unknown): string | null {
  return refusalMessage(host, scan, assessWorkload(data, scan));
}

function refusalMessage(host: string, scan: HostScan, demand: WorkloadDecision): string | null {
  if (demand.outcome !== "block") return null;
  const running = scan.procs.filter((p) => !p.worker);
  const { usedMb: used, budgetMb: available } = demand;
  const list = running
    .map((p) => `${p.workload.label} pid ${p.pid} ${gb(usedMb(p))} ${where(p)}`)
    .join(" / ");
  const slots = slotsFor(scan.memMb, demand.estimateMb);
  const reason =
    running.length >= slots && running.every((p) => p.workload.label === demand.label)
      ? `${demand.label} が ${running.length} 個動いていて、枠 (${slots}) がいっぱいです`
      : `${demand.label} に必要な ${gb(demand.estimateMb)} を確保できません (予算 ${gb(Math.max(0, available))}、使用見込み ${gb(used)})`;
  return `${host} で ${reason} (${list})。ほかの重い作業が終わってから始めること`;
}

async function readScan(caps: Caps, lease: LeaseWithContext, host: unknown) {
  if (typeof host !== "string" || !host) return null;
  let workDir: string | undefined;
  try {
    workDir = workDirShell(lease);
  } catch {
    if (!hasWorkloadOverride(lease.task?.data)) return null;
  }
  const out = await runShellOnHost(caps, host, hostScanScript({ workDir })).catch(() => null);
  if (!out || out.result.exitCode !== 0 || !/^QT_PS$/m.test(out.result.stdout)) return null;
  return parseHostScan(out.result.stdout);
}

export async function checkWorkloadBudget(caps: Caps, lease: LeaseWithContext, hubUrl?: string) {
  const assigned = browserWorkHost(lease);
  const host = assigned ? assigned.config?.ssh_host : workerHostConfigOf(lease).ssh_host;
  const scan = await readScan(caps, lease, host);
  const decision = assessWorkload(lease.task?.data, scan);
  // 実行前から開いていた Unity はこの依頼の後片付けに含めない。
  const external_ref = {
    workload_check: decision,
    ...(assigned && scan
      ? { muse_unity_clear: !scan.procs.some((p) => p.workload.id === "unity" && !p.worker) }
      : {}),
  };
  const reason = scan && refusalMessage(String(host), scan, decision);
  if (!reason || !decision.code) return { external_ref };
  // 拒否すると起動成功時の保存を通らない。記録が失敗しても予算の判定は変えない。
  if (lease.lease.external_ref?.runner_request_id)
    Object.assign(lease.lease.external_ref, external_ref);
  else if (hubUrl)
    await hubPatch(caps.fetch, hubUrl, `/v1/leases/${lease.lease.id}`, {
      external_ref_patch: external_ref,
    }).catch(() => null);
  return { refusal: { reason, code: decision.code } };
}

export interface MemoryAlert {
  workload: Workload;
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
export function workloadInUse(b: MemoryAlert): boolean {
  if (b.leaseId) return true;
  return b.humanIdleSec === null || b.humanIdleSec < HUMAN_ACTIVE_SEC;
}

export function memoryAlertText(b: MemoryAlert): string {
  const head = `${b.host} の ${b.workload.label} (pid ${b.pid}) が ${gb(b.usedMb)} まで膨らんでいます (しきい値 ${gb(b.workload.alertMb)})。プロジェクト: ${b.projectPath ?? "不明"}。`;
  const idle =
    b.humanIdleSec === null
      ? "最後の操作は読めず"
      : `最後の操作から ${Math.floor(b.humanIdleSec / 60)} 分`;
  const front = b.frontApp ? `、前面は ${b.frontApp}` : "";
  const lease = b.leaseId ? `、${b.leaseId} が使用中` : "、使っている Worker なし";
  const usage = `${idle}${front}${lease}`;
  return workloadInUse(b)
    ? `${head}作業中 (${usage})。閉じない・閉じさせない (知らせるだけ)`
    : `${head}いまは使われていないとみられる (${usage})。閉じるかは 利用者が判断する`;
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
  type Project = { id: string; repo?: string | null; config?: Record<string, unknown> };
  type Lease = {
    id: string;
    project_id: string;
    host_id?: string;
    external_ref?: Record<string, unknown>;
  };
  const projects = new Map(
    ((projectsOut as { items?: Project[] } | null)?.items ?? []).map((pr) => [pr.id, pr]),
  );
  return ((leasesOut as { items?: Lease[] } | null)?.items ?? []).flatMap((lease) => {
    const project = projects.get(lease.project_id);
    const recorded = lease.external_ref?.workdir;
    const path =
      typeof recorded === "string"
        ? recorded
        : (workspaceOverride(project?.config, lease.host_id ?? "") ??
          projectLocalOf(project?.config, lease.host_id)?.path ??
          project?.repo);
    const dir = path?.replace(/\/+$/, "").split("/").pop();
    return dir ? [{ id: lease.id, dir }] : [];
  });
}

/** projectPath のフォルダ名が lease のプロジェクトと同じなら、その lease が使っている */
export function leaseUsing(leases: readonly LeaseDir[], projectPath: string | null): string | null {
  const base = projectPath?.replace(/\/+$/, "").split("/").pop();
  if (!base) return null;
  return leases.find((l) => l.dir === base)?.id ?? null;
}

/** しきい値を超えた重い作業のプロセスを各 Mac から集める (5分おき) */
export async function scanMemoryAlerts(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<MemoryAlert[]> {
  if (state.memoryCheckedAt && now - state.memoryCheckedAt < CHECK_EVERY_MS) return [];
  state.memoryCheckedAt = now;
  const hostsOut = await hubGet(caps.fetch, hubUrl, "/v1/hosts").catch(() => null);
  if (!hostsOut) return [];
  const leases = await activeLeaseDirs(caps, hubUrl);
  const found: MemoryAlert[] = [];
  const hosts = new Set(
    relayHostsOf(hostsOut)
      .filter((h) => h.config?.platform === "darwin")
      .map((h) => h.sshHost),
  );
  for (const host of hosts) {
    const out = await runShellOnHost(caps, host, hostScanScript({ footprint: true }), {
      timeoutMs: 60_000,
    }).catch(() => null);
    if (!out || out.result.exitCode !== 0) continue;
    const scan = parseHostScan(out.result.stdout);
    for (const p of scan.procs) {
      const used = usedMb(p);
      if (used > p.workload.alertMb)
        found.push({
          host,
          workload: p.workload,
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
