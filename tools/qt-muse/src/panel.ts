// 右のパネル (MU-20)。アバターの下の状態は開いているスレッドのもの、活動の一覧は全サイドチャット分でスレッドの印が無い
import { SELECTORS } from "./selectors.js";

export interface PanelItem {
  /** 見出し (今日・昨日など)。読めなければ null */
  day: string | null;
  time: string;
  title: string;
  detail: string;
  /** 完了のアイコン (丸の中のチェック) なら true。進行中・失敗などは false */
  done: boolean;
}

export interface PanelActive {
  title: string;
  /** 項目を押して開く詳細の文字 (状態・経過の手順・いま実行中のもの) */
  lines: string[];
}

export interface PanelSnapshot {
  /** 開いているスレッドのアバターの下の表示。パネルが無ければ null */
  status: string | null;
  /** status がスレッドに作業が無いときの表示でなければ true */
  busy: boolean;
  items: PanelItem[];
  active: PanelActive[];
}

/** ページの評価で取る、項目1つ分の生の値 */
export interface RawPanelItem {
  lines: string[];
  iconPath: string | null;
  day: string | null;
}

const TIME_RE = /^\d{1,2}:\d{2}$/;
const DAY_RE = /^(今日|昨日|Today|Yesterday|\d{1,2}月\d{1,2}日|.*曜日)$/;

/** パネルの文字の 1 行目は名前、2 行目がスレッドの状態。2 行目が日の見出しなら状態なし */
export function panelStatus(lines: readonly string[]): string | null {
  const second = lines[1]?.trim();
  if (!second || DAY_RE.test(second) || TIME_RE.test(second)) return null;
  return second;
}

export function isPanelBusy(status: string | null): boolean {
  if (!status) return false;
  if (SELECTORS.panelUnknownStatusParts.some((part) => status.includes(part))) return false;
  return !(SELECTORS.panelIdleStatuses as readonly string[]).includes(status);
}

export function parsePanelItem(raw: RawPanelItem): PanelItem | null {
  const lines = raw.lines.map((l) => l.trim()).filter(Boolean);
  const time = lines[lines.length - 1];
  if (!time || !TIME_RE.test(time) || lines.length < 2) return null;
  return {
    day: raw.day,
    time,
    title: lines[0] ?? "",
    detail: lines.slice(1, -1).join(" "),
    done: raw.iconPath?.startsWith(SELECTORS.activityDoneIconPrefix) ?? false,
  };
}
