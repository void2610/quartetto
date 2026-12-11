import { projectEmoji } from "./view.js";

// プロジェクトの色はこのファイルの外へ出さず、部品は目印の部品だけで出す（絵文字のあるプロジェクトに色の四角が出ないように）
const PROJECT_COLORS = ["#0064D4", "#1A7F45", "#B45309", "#D93A3F", "#5B3FD1"];

/** プロジェクトの色は手本のパレットから id のハッシュで決める */
function projectColor(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PROJECT_COLORS[h % PROJECT_COLORS.length] ?? "#5E6166";
}

/**
 * FIX-58: プロジェクトの目印。絵文字があれば 16px を幅 20px の枠の中央に、
 * 無ければ今の色の四角 (10px、角丸 3px) を同じ枠に出す
 */
export function ProjectMark({
  project,
  seed,
}: {
  project?: { id: string; emoji?: string | null } | null;
  seed?: string;
}) {
  const emoji = project ? projectEmoji(project) : null;
  return (
    <span className="proj-mark" aria-hidden="true">
      {emoji ? (
        <span className="proj-mark-emoji">{emoji}</span>
      ) : (
        <span
          className="proj-swatch"
          style={{ margin: 0, background: projectColor(project?.id ?? seed ?? "") }}
        />
      )}
    </span>
  );
}

/** 名前と目印を変える画面の大きな目印。入力中の絵文字をそのまま映す */
export function ProjectTileMark({ projectId, emoji }: { projectId: string; emoji: string }) {
  return (
    <span className="pl-tile" aria-hidden="true">
      {emoji ? (
        <span className="pl-tile-emoji">{emoji}</span>
      ) : (
        <span className="pl-tile-swatch" style={{ background: projectColor(projectId) }} />
      )}
    </span>
  );
}
