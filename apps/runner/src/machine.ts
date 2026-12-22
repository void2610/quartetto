import { statfs } from "node:fs/promises";
import { cpus, freemem, homedir, loadavg, release, totalmem } from "node:os";
import {
  type HeavyOrigin,
  type HeavyProcessReport,
  type MachineReport,
  unityRoom,
} from "@quartetto/core/pure/machine";
import type { Caps } from "./caps.js";
import { openedOverSshScript } from "./muse-unity.js";
import {
  CHECK_EVERY_MS,
  type HeavyProcess,
  hostScanScript,
  parseFootprints,
  parseHostScan,
} from "./workload-budget.js";

const MB = 1024 * 1024;
const TIMEOUT_MS = 20_000;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

const VM_SCRIPT = [
  'echo "QT_SWAP=$(/usr/sbin/sysctl -n vm.swapusage)"',
  "/usr/bin/vm_stat",
  hostScanScript(),
].join("\n");

/** GitHub Actions の Runner は _work/<リポジトリ>/<リポジトリ> の下で作業する */
const CI_PATH = /[\\/]_work[\\/]([^\\/]+)[\\/]/;

/** 画面に出すのはフォルダ名だけにして、利用者名を含むパスを端末の外へ出さない */
const folderOf = (path: string | null) =>
  (path && CI_PATH.exec(path)?.[1]) ?? path?.split(/[\\/]/).filter(Boolean).at(-1) ?? null;

function originOf(path: string | null, ssh: boolean): HeavyOrigin {
  if (path && CI_PATH.test(path)) return "ci";
  return ssh ? "ai" : "local";
}

/** ps の etime ([[日-]時:]分:秒) を分にする */
export function elapsedMinutes(etime: string): number | null {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3]);
}

/** vm_stat の「使用中」。アクティビティモニタの使用済みメモリと同じく、圧縮した分も含める */
export function macMemoryUsedMb(vmStat: string): number {
  const page = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1] ?? 0);
  const pages = ["Pages active", "Pages wired down", "Pages occupied by compressor"].reduce(
    (sum, key) => sum + Number(new RegExp(`${key}:\\s+(\\d+)`).exec(vmStat)?.[1] ?? 0),
    0,
  );
  return Math.round((pages * page) / MB);
}

function macSwap(text: string): MachineReport["swap"] {
  const m = /QT_SWAP=.*total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(text);
  return m ? { total_mb: Math.round(Number(m[1])), used_mb: Math.round(Number(m[2])) } : null;
}

async function diskOf(path: string): Promise<MachineReport["disk"]> {
  const s = await statfs(path).catch(() => null);
  if (!s) return null;
  const mb = (blocks: number) => Math.round((blocks * s.bsize) / MB);
  return { total_mb: mb(s.blocks), free_mb: mb(s.bavail) };
}

interface WindowsState {
  total_kb: number;
  free_kb: number;
  page_mb: number;
  page_used_mb: number;
  load: number | null;
  cores: number;
  disk: number;
  disk_free: number;
  procs: { name: string; bytes: number; command: string | null; minutes: number }[];
}

const WINDOWS_SCRIPT = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8
$o=Get-CimInstance Win32_OperatingSystem;$c=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'"
$p=@(Get-CimInstance Win32_PageFileUsage)
@{total_kb=$o.TotalVisibleMemorySize;free_kb=$o.FreePhysicalMemory
page_mb=[int]($p|Measure-Object AllocatedBaseSize -Sum).Sum;page_used_mb=[int]($p|Measure-Object CurrentUsage -Sum).Sum
load=(Get-CimInstance Win32_Processor|Measure-Object LoadPercentage -Average).Average;cores=[Environment]::ProcessorCount
disk=$c.Size;disk_free=$c.FreeSpace
procs=@(Get-CimInstance Win32_Process -Filter "Name='Unity.exe' OR Name='UnrealEditor.exe'"|%{@{name=$_.Name;bytes=$_.PrivatePageCount;command=$_.CommandLine;minutes=[int]((Get-Date)-$_.CreationDate).TotalMinutes}})
}|ConvertTo-Json -Compress -Depth 4`;

export function parseWindows(text: string): MachineReport {
  const w = JSON.parse(text) as WindowsState;
  const heavy = w.procs.flatMap((p): HeavyProcessReport[] => {
    const command = p.command ?? "";
    // 取り込み用の子プロセスは、本体の一部として数える
    if (/\s-adb2(\s|$)/.test(command)) return [];
    const unity = p.name.toLowerCase() === "unity.exe";
    const path = unity
      ? /-projectPath\s+(?:"([^"]+)"|(\S+))/i.exec(command)
      : /"?([^"]+?)[\\/][^\\/"]+\.uproject/i.exec(command.replace(/^("[^"]*"|\S+)\s*/, ""));
    const dir = path?.[1] ?? path?.[2] ?? null;
    return [
      {
        workload: unity ? "unity" : "unreal",
        folder: folderOf(dir),
        memory_mb: Math.round(p.bytes / MB),
        origin: originOf(dir, false),
        minutes: Math.max(0, p.minutes),
      },
    ];
  });
  return {
    cores: w.cores,
    load: Math.round((((w.load ?? 0) / 100) * w.cores + Number.EPSILON) * 10) / 10,
    memory: {
      total_mb: Math.round(w.total_kb / 1024),
      used_mb: Math.round((w.total_kb - w.free_kb) / 1024),
    },
    swap: w.page_mb > 0 ? { total_mb: w.page_mb, used_mb: w.page_used_mb } : null,
    disk: { total_mb: Math.round(w.disk / MB), free_mb: Math.round(w.disk_free / MB) },
    heavy: heavy.slice(0, 30),
    unity_room: null,
  };
}

/** この端末の今の状態を測る。測れないときは undefined を返し、Runner の本来の仕事は止めない */
export function machineMeter(
  caps: Pick<Caps, "processRun">,
  platform: NodeJS.Platform = process.platform,
) {
  // footprint は大きい Unity で時間がかかるので、同じプロセスは5分に1回だけ測る
  const footprints = new Map<number, { mb: number; at: number }>();

  async function shell(script: string): Promise<string> {
    const { exitCode, stdout } = await caps.processRun(["/bin/sh", "-c", script], {
      timeoutMs: TIMEOUT_MS,
    });
    if (exitCode !== 0) throw new Error(`端末の状態を読めません (exit ${exitCode})`);
    return stdout;
  }

  async function heavyOf(procs: HeavyProcess[], now: number): Promise<HeavyProcessReport[]> {
    for (const pid of footprints.keys())
      if (!procs.some((p) => p.pid === pid)) footprints.delete(pid);
    if (!procs.length) return [];
    const pids = procs.map((p) => p.pid);
    const stale = pids.filter((pid) => now - (footprints.get(pid)?.at ?? 0) >= CHECK_EVERY_MS);
    const out = await shell(
      [
        `/bin/ps -o pid=,etime= -p ${pids.join(",")}`,
        ...stale.map(
          (pid) =>
            `/usr/bin/footprint -p ${pid} 2>/dev/null | /usr/bin/grep -m 1 'Footprint:' | /usr/bin/sed 's/^/QT_FP /'`,
        ),
        "echo QT_SSH",
        openedOverSshScript(pids),
      ].join("\n"),
    );
    const [head = "", ssh = ""] = out.split("QT_SSH\n");
    for (const [pid, mb] of parseFootprints(head)) footprints.set(pid, { mb, at: now });
    const remote = new Set(ssh.split("\n").filter(Boolean).map(Number));
    const elapsed = new Map(
      [...head.matchAll(/^\s*(\d+)\s+([\d:-]+)\s*$/gm)].map((m) => [
        Number(m[1]),
        elapsedMinutes(m[2] ?? ""),
      ]),
    );
    return procs.slice(0, 30).map((p) => ({
      workload: p.workload.id,
      folder: folderOf(p.projectPath),
      memory_mb: footprints.get(p.pid)?.mb ?? p.rssMb,
      origin: originOf(p.projectPath, remote.has(p.pid)),
      minutes: elapsed.get(p.pid) ?? null,
    }));
  }

  async function mac(): Promise<MachineReport> {
    const text = await shell(VM_SCRIPT);
    const scan = parseHostScan(text);
    const procs = scan.procs.filter((p) => !p.worker);
    return {
      cores: cpus().length,
      load: Math.round((loadavg()[0] ?? 0) * 10) / 10,
      memory: { total_mb: Math.round(totalmem() / MB), used_mb: macMemoryUsedMb(text) },
      swap: macSwap(text),
      disk: await diskOf(homedir()),
      heavy: await heavyOf(procs, Date.now()),
      unity_room: unityRoom(
        scan.memMb,
        procs.map((p) => ({ mb: Math.max(p.workload.estimateMb, p.rssMb) })),
      ),
    };
  }

  async function linux(): Promise<MachineReport> {
    // WSL の値は仮想マシンの分だけなので、実際に作業が動く Windows の側を測る
    if (/microsoft/i.test(release())) {
      const { exitCode, stdout } = await caps.processRun(
        [POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT],
        { timeoutMs: TIMEOUT_MS },
      );
      if (exitCode === 0) return parseWindows(stdout);
    }
    const info = await shell("cat /proc/meminfo");
    const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(info)?.[1] ?? 0);
    const swap = kb("SwapTotal");
    return {
      cores: cpus().length,
      load: Math.round((loadavg()[0] ?? 0) * 10) / 10,
      memory: {
        total_mb: Math.round(totalmem() / MB),
        used_mb: Math.round((totalmem() - (kb("MemAvailable") * 1024 || freemem())) / MB),
      },
      swap: swap
        ? {
            total_mb: Math.round(swap / 1024),
            used_mb: Math.round((swap - kb("SwapFree")) / 1024),
          }
        : null,
      disk: await diskOf(homedir()),
      heavy: [],
      unity_room: null,
    };
  }

  let failed = false;
  return async (): Promise<MachineReport | undefined> => {
    try {
      const report = await (platform === "darwin" ? mac() : linux());
      failed = false;
      return report;
    } catch (error) {
      if (!failed) console.error(`端末の状態を測れませんでした: ${String(error)}`);
      failed = true;
      return undefined;
    }
  };
}
