import { heavyLabel } from "@quartetto/core/pure/machine";

function local(options: Intl.DateTimeFormatOptions) {
  const date = new Intl.DateTimeFormat("ja-JP", options);
  return (iso: string) => {
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? date.format(d) : iso;
  };
}
const clock = { hour: "numeric", minute: "2-digit" } as const;
const day = { month: "numeric", day: "numeric" } as const;
/** 日付と時刻を、見る人の端末の時刻で表示する */
export const formatDateTime = local({ ...day, ...clock });
export const formatHm = local(clock);
const formatDay = local(day);

/** 今日なら時刻だけ、明日なら「明日」を付け、ほかの日は日付から書く */
export function formatWhen(iso: string, now: Date): string {
  const target = formatDay(iso);
  if (target === formatDay(now.toISOString())) return formatHm(iso);
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  return target === formatDay(tomorrow.toISOString())
    ? `明日 ${formatHm(iso)}`
    : formatDateTime(iso);
}

export function relativeText(isoStr: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(isoStr)) / 60_000));
  if (!Number.isFinite(mins)) return "時刻不明";
  if (mins === 0) return "たった今";
  return `${durationText(mins).split(" ").slice(0, 2).join(" ")}前`;
}

export function durationText(minutes: number): string {
  if (minutes < 60) return `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 時間 ${minutes % 60} 分` : `${hours} 時間`;
  return `${Math.floor(hours / 24)} 日`;
}

/** 10 GB 未満は小数で、それ以上は整数で書く */
export function gbText(mb: number): string {
  const gb = mb / 1024;
  return `${gb < 100 ? Math.round(gb * 10) / 10 : Math.round(gb)}`;
}

/** 万の位で丸めた数。無料枠の大きさ (10 万・500 万) と同じ単位でそろえる */
export function tenThousands(n: number): string {
  const man = n / 10_000;
  return `${man < 100 ? Math.round(man * 10) / 10 : Math.round(man)}`;
}

interface Named {
  id: string;
  name: string;
  display_name?: string | null;
  repo?: string | null;
  config?: Record<string, unknown>;
}
export const projectDisplayName = (project: Named): string => project.display_name || project.name;

/** 端末が報告するのはフォルダ名だけなので、リポジトリ名か作業フォルダの名前で突き合わせる */
export function projectOfFolder<P extends Named>(folder: string | null, projects: P[]) {
  if (!folder) return undefined;
  const name = folder.toLowerCase();
  const last = (path: unknown) =>
    typeof path === "string" ? path.split(/[\\/]/).filter(Boolean).at(-1)?.toLowerCase() : null;
  return projects.find(
    (p) =>
      last(p.repo) === name ||
      p.id.toLowerCase() === name ||
      Object.values((p.config?.repo_paths ?? {}) as Record<string, unknown>).some(
        (path) => last(path) === name,
      ),
  );
}

export const heavyName = (workload: string, folder: string | null, project?: Named) => ({
  kind: heavyLabel(workload),
  name: project ? projectDisplayName(project) : (folder ?? ""),
});

const TOOL_NAMES: Record<string, string> = {
  unity: "Unity",
  unreal: "Unreal Engine",
  xcode: "Xcode",
  claude: "Claude",
  agy: "Antigravity",
  codex: "Codex",
};
/** マシンのラベル (tool:unity など) を、製品の名前で表示する */
export const toolLabel = (label: string): string => {
  const id = label.replace(/^tool:/, "");
  return TOOL_NAMES[id] ?? id;
};
