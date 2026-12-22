import { RESERVED_MB, WORKLOADS } from "./workloads.js";

/** だれが開いたか。ci は CI の作業フォルダ、ai は ssh 越し、local はその端末の人 */
export type HeavyOrigin = "ci" | "ai" | "local";

export interface HeavyProcessReport {
  workload: string;
  /** プロジェクトのフォルダ名。パスは端末の外へ出さない */
  folder: string | null;
  /** スワップに出た分も含む */
  memory_mb: number;
  origin: HeavyOrigin;
  minutes: number | null;
}

/** Runner が1分ごとに報告する、その端末の今の状態 */
export interface MachineReport {
  cores: number;
  /** 直近1分の平均で、CPU を使っているか待っている処理の数 */
  load: number;
  memory: { total_mb: number; used_mb: number };
  swap: { total_mb: number; used_mb: number } | null;
  disk: { total_mb: number; free_mb: number } | null;
  heavy: HeavyProcessReport[];
  /** いまの見積もりで、あといくつ Unity を受けるか。測れない端末では null */
  unity_room: number | null;
}

export type Tone = "ok" | "warn" | "bad";

const share = (part: number, whole: number) => (whole > 0 ? Math.max(0, part / whole) : 0);

export interface MachineView {
  /** いま要るメモリ。スワップに出た分も、戻れば要るので足す */
  demand_mb: number;
  /** 重い作業のほか (OS とアプリ) */
  other_mb: number;
  free_mb: number;
  /** 物理メモリに収まらず、スワップに頼っている分 */
  overflow_mb: number;
  memory: Tone;
  load_ratio: number;
  cpu: Tone;
  disk: Tone;
  worst: Tone;
}

const GB = 1024;
const worstOf = (tones: Tone[]): Tone =>
  tones.includes("bad") ? "bad" : tones.includes("warn") ? "warn" : "ok";

export function machineView(m: MachineReport): MachineView {
  const heavy = m.heavy.reduce((sum, p) => sum + p.memory_mb, 0);
  // 重い作業の合計は圧縮前の量なので、端末全体の値を超えることがある。大きい方に合わせて箱を描く
  const demand = Math.max(m.memory.used_mb + (m.swap?.used_mb ?? 0), heavy);
  const total = m.memory.total_mb;
  const ratio = share(m.load, m.cores);
  // 動いていないアプリがスワップに残っているだけでも少し超えるので、大きく超えたときだけ悪いとみなす
  const memory: Tone = demand > total * 1.1 ? "bad" : demand > total * 0.9 ? "warn" : "ok";
  const cpu: Tone = ratio > 1.5 ? "bad" : ratio > 1 ? "warn" : "ok";
  const free = m.disk ? share(m.disk.free_mb, m.disk.total_mb) : 1;
  const freeMb = m.disk?.free_mb ?? Number.POSITIVE_INFINITY;
  const disk: Tone =
    freeMb < 20 * GB || free < 0.03 ? "bad" : freeMb < 50 * GB || free < 0.1 ? "warn" : "ok";
  return {
    demand_mb: demand,
    other_mb: demand - heavy,
    free_mb: Math.max(0, total - demand),
    overflow_mb: Math.max(0, demand - total),
    memory,
    load_ratio: ratio,
    cpu,
    disk,
    worst: worstOf([memory, cpu, disk]),
  };
}

export function heavyLabel(workload: string): string {
  return WORKLOADS.find((w) => w.id === workload)?.label ?? workload;
}

export const HEAVY_ORIGIN_LABELS: Record<HeavyOrigin, string> = {
  ci: "CI",
  ai: "AI",
  local: "手元",
};

/** 受けるかどうかの判定 (assessWorkload) と同じ見積もりで、あといくつ Unity が入るかを数える */
export function unityRoom(memMb: number | null, running: readonly { mb: number }[]): number | null {
  const unity = WORKLOADS.find((w) => w.id === "unity");
  if (memMb === null || !unity) return null;
  const used = running.reduce((sum, p) => sum + p.mb, 0);
  return Math.max(0, Math.floor((memMb - RESERVED_MB - used) / unity.estimateMb));
}
