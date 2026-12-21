export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function jst(options: Intl.DateTimeFormatOptions) {
  const date = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    ...options,
  });
  return (iso: string) => {
    const d = new Date(iso);
    return Number.isFinite(d.getTime()) ? date.format(d) : iso;
  };
}
const monthDay = { month: "numeric", day: "numeric" } as const;
/** 時刻は日本時間で表示する (CN-11) */
export const formatJst = jst(monthDay);
export const formatJstSeconds = jst({ ...monthDay, second: "2-digit" });
/** 時刻を hh:mm (日本時間) で表示する (CN-14, CN-15) */
export const formatHm = jst({});

/** 最後の更新からの経過時間 */
export function elapsedText(updatedAt: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(updatedAt)) / 60_000));
  if (!Number.isFinite(mins)) return "時刻不明";
  if (mins === 0) return "たった今";
  if (mins < 60) return `${mins}分前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}時間${mins % 60}分前`;
  return `${Math.floor(hours / 24)}日前`;
}

/** PR の ref (owner/repo#123) から GitHub の PR へのリンクを作る。作れなければ null */
export function prUrl(ref: string): string | null {
  if (ref.startsWith("https://")) return ref;
  const m = /^([^/\s]+)\/([^#\s]+)#(\d+)$/.exec(ref);
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : null;
}

/** 成果物の行の下の1行に出す ref。URL は長くて行からはみ出すので、ホストだけにする */
export function artifactRefLabel(kind: string, ref: string): string {
  if (/^https?:\/\//.test(ref)) {
    try {
      return new URL(ref).host;
    } catch {
      return ref;
    }
  }
  if (ref.includes("@")) return ref.split("@").at(-1) ?? ref;
  if (kind === "commit" && ref.length > 7) return ref.slice(0, 7);
  return ref;
}

/** PR の番号 (owner/repo#123 の 123) */
export function prNumber(ref: string): string | null {
  const m = /#(\d+)$/.exec(ref);
  return m ? (m[1] as string) : null;
}

/** 手本の相対表記 (2時間前) */
export function relativeText(isoStr: string, now: Date): string {
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(isoStr)) / 60_000));
  if (!Number.isFinite(mins)) return "時刻不明";
  if (mins === 0) return "たった今";
  if (mins < 60) return `${mins}分前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}時間前`;
  return `${Math.floor(hours / 24)}日前`;
}
