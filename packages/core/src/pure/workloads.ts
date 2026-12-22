/** 作業名は Hub のタスク、プロセスの判定、通知の重複排除で共用する。 */
export interface Workload extends Demand {
  refusalCode?: string;
  alertMb: number;
  binary: string;
  projectMarker?: string;
  projectPath?: (command: string) => string | null;
  childFlag?: string;
}

export const WORKLOADS: readonly Workload[] = [
  {
    id: "unity",
    allowFirst: true,
    refusalCode: "unity_slots_full",
    label: "Unity",
    estimateMb: 2560,
    alertMb: 8192,
    binary: "Unity.app/Contents/MacOS/Unity",
    projectMarker: "ProjectSettings/ProjectVersion.txt",
    projectPath: (cmd) => /-projectPath\s+(.+?)(?=\s+-[A-Za-z]|$)/.exec(cmd)?.[1] ?? null,
    childFlag: "-adb2",
  },
  {
    id: "unreal",
    label: "Unreal Editor",
    estimateMb: 8192,
    alertMb: 16384,
    binary: "UnrealEditor.app/Contents/MacOS/UnrealEditor",
    projectMarker: "*.uproject",
    projectPath: (cmd) => /UnrealEditor\s+"?(.+)\/[^/]+?\.uproject\b/.exec(cmd)?.[1] ?? null,
  },
  {
    id: "xcodebuild",
    label: "Xcode ビルド",
    estimateMb: 4096,
    alertMb: 8192,
    binary: "xcodebuild",
    projectPath: (cmd) =>
      /-(?:workspace|project)\s+"?(.+?)\/[^/]+?\.xc(?:workspace|odeproj)\b/.exec(cmd)?.[1] ?? null,
  },
];

export interface Demand {
  allowFirst?: boolean;
  id: string;
  label: string;
  estimateMb: number;
}

export const RESERVED_MB = 2048;
export const FALLBACK_MEMORY_MB = 16384;
export const CHECK_EVERY_MS = 5 * 60_000;

export interface WorkloadScan {
  memMb: number | null;
  detected: Workload | null;
  procs: readonly {
    workload: Workload;
    worker: boolean;
    rssMb: number;
    footprintMb: number | null;
  }[];
}

export function usedMb(p: Pick<WorkloadScan["procs"][number], "rssMb" | "footprintMb">): number {
  return Math.max(p.footprintMb ?? 0, p.rssMb);
}

function taskOptions(data: unknown) {
  const task = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const profile = WORKLOADS.find((w) => w.id === task.workload);
  const mb = task.memory_mb;
  return {
    profile,
    override: typeof mb === "number" && Number.isSafeInteger(mb) && mb > 0 ? mb : null,
  };
}

export function hasWorkloadOverride(data: unknown): boolean {
  const { profile, override } = taskOptions(data);
  return Boolean(profile || override);
}

export interface WorkloadDecision {
  outcome: "allow" | "first" | "block" | "unmatched" | "unavailable";
  label: string;
  matchedBy: string;
  estimateMb: number;
  budgetMb: number;
  reservedMb: number;
  usedMb: number;
  assumed: boolean;
  code?: string;
}

// 履歴の説明は判定時の値だけで組み立てる。台の情報やコマンドラインを保存しない。
export function assessWorkload(data: unknown, scan: WorkloadScan | null): WorkloadDecision {
  const { profile, override } = taskOptions(data);
  const rule = profile ?? scan?.detected;
  const estimateMb = override ?? rule?.estimateMb ?? 0;
  const running = scan?.procs.filter((p) => !p.worker) ?? [];
  const used = running.reduce((sum, p) => sum + Math.max(p.workload.estimateMb, usedMb(p)), 0);
  const budgetMb = Math.max(0, (scan?.memMb ?? FALLBACK_MEMORY_MB) - RESERVED_MB);
  const matchedBy = [
    profile ? `workload = ${profile.id}` : rule?.projectMarker,
    override ? "memory_mb" : null,
  ]
    .filter(Boolean)
    .join(" + ");
  const result = {
    label: rule?.label ?? (override ? "指定した作業" : ""),
    matchedBy,
    estimateMb,
    budgetMb,
    reservedMb: RESERVED_MB,
    usedMb: used,
    assumed: scan?.memMb == null,
  };
  if (!scan) return { ...result, outcome: "unavailable" };
  if (!estimateMb) return { ...result, outcome: "unmatched" };
  if (used + estimateMb <= budgetMb) return { ...result, outcome: "allow" };
  if (!running.length && rule?.allowFirst && !override) return { ...result, outcome: "first" };
  return { ...result, outcome: "block", code: workloadFullReason(rule?.id ?? "") };
}

/** 空きが無いときの理由の名前 */
export function workloadFullReason(id: string): string {
  return WORKLOADS.find((w) => w.id === id)?.refusalCode ?? "workload_memory_full";
}

/** この台でいま始められない重い作業の id */
export function fullWorkloads(scan: WorkloadScan | null): string[] {
  return WORKLOADS.filter(
    ({ id }) => assessWorkload({ workload: id }, scan).outcome === "block",
  ).map(({ id }) => id);
}
