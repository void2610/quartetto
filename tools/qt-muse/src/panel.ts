// 右のパネル (MU-20)。アバターの下の状態は開いているスレッドのもの、活動の一覧は全サイドチャット分でスレッドの印が無い
//
// スレッドの見分け方の調査 (2026-11-30):
// - 活動の項目 (button) から取れるのは行の文字・アイコン・日の見出しだけで、
//   スレッドの ID や URL を指す属性 (href / data-*) は項目にもその中にも無い
//   (readPanelRaw が取る link は、将来その属性が付いたときのための控えで、実画面では null)。
// - 項目を押しても画面は遷移せず、その場でダイアログ (role=dialog) が開くだけで、
//   ダイアログの中身 (状態・手順・実行中のもの) にもスレッドの題名や ID は無い。
// - スレッドの中の作業のカードは会話の列のバブルとして出るため、そちらはスレッド固有。
// - Muse は指示を受けた分 (スレッドの会話に出る時刻の区切り) に項目を作り、作業中も項目の時刻は変わらない (2026-12-08 実測)。
// したがって項目とスレッドの対応は、link にスレッドの URL が含まれるときと、
// 今日の項目のうち最後の指示と同じ時刻のものが1件だけのときに確定できる。
// 確定できない項目は「どのスレッドのものか分からない」ものとして、状態の判定には使わない。
// 他のスレッドの項目の文 (実行中のコマンドなど) をこのスレッドの状態として返す事故
// (2026-11-30 00:10〜04:58 に Conductor が確認) はこの規則で防ぐ。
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
  /** 項目やその中にある、スレッドを指すリンク・属性。実画面では付いていないため null */
  link?: string | null;
}

const TIME_RE = /^\d{1,2}:\d{2}$/;
const DAY_RE = /^(今日|昨日|Today|Yesterday|\d{1,2}月\d{1,2}日|.*曜日)$/;
const TODAY_DAYS = ["今日", "Today"];

/** パネルの文字の 1 行目は名前、2 行目がスレッドの状態。2 行目が日の見出しなら状態なし */
export function panelStatus(lines: readonly string[]): string | null {
  const second = lines[1]?.trim();
  if (!second || DAY_RE.test(second) || TIME_RE.test(second)) return null;
  return second;
}

/** パネルの状態が作業中かどうか分からない表示か (接続中… など)。読めなかった null も分からない側に倒す */
export function isPanelStatusUnknown(status: string | null): boolean {
  if (!status) return true;
  return SELECTORS.panelUnknownStatusParts.some((part) => status.includes(part));
}

/** スレッドの URL (/thread/<id>) から ID を取る。取れなければ null */
export function threadIdFromUrl(url: string): string | null {
  return /\/thread\/([0-9a-zA-Z-]+)/.exec(url)?.[1] ?? null;
}

/**
 * 活動の項目のうち、開いているスレッドのものと確定できるものだけを返す。
 * 確定の手がかりは項目の link がそのスレッドの ID を含むことだけ。
 * link が無い項目 (実画面の通常の形) は、他のスレッドのものかもしれないため返さない。
 */
export function selectThreadPanelItems<T extends RawPanelItem>(
  items: readonly T[],
  threadUrl: string,
): T[] {
  const id = threadIdFromUrl(threadUrl);
  if (!id) return [];
  return items.filter((item) => typeof item.link === "string" && item.link.includes(id));
}

/** 指示を送った分から、Muse が項目を始めた分までの遅れの上限。送った分の次の分に始まることがある */
const START_LAG_MINUTES = 3;

export function minutesOfDay(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * 指示の時刻 (会話の時刻の区切り、今日の分は HH:MM) から数分のうちに始まった今日の項目を返す。
 * 送った時刻が複数あるときは、時刻ごとに近くがちょうど 1 件のときだけその項目を採る。
 * 追記で最後の時刻が進んでも、最初の指示で始まった項目を拾い続けるため。
 * ある時刻の間に他のスレッドの項目もあれば、どちらのものか分からないのでその時刻では返さない。
 */
export function selectThreadPanelItemsBySentAt<T extends RawPanelItem>(
  items: readonly T[],
  sentAt: string | null | readonly string[],
): T[] {
  const sentAts = (Array.isArray(sentAt) ? sentAt : [sentAt]).filter(
    (s): s is string => typeof s === "string" && TIME_RE.test(s),
  );
  const picked = new Set<T>();
  for (const one of new Set(sentAts)) {
    const sent = minutesOfDay(one);
    const near = items.filter((item) => {
      const parsed = parsePanelItem(item);
      if (parsed === null || !TODAY_DAYS.includes(parsed.day ?? "")) return false;
      const lag = minutesOfDay(parsed.time) - sent;
      return lag >= 0 && lag <= START_LAG_MINUTES;
    });
    if (near.length === 1 && near[0]) picked.add(near[0]);
  }
  return items.filter((item) => picked.has(item));
}

/**
 * アバターの下の表示 (開いているスレッド自身の状態) だけから作業中かを判定する。
 * 活動の項目の経過の行は、スレッドと確定できない限りここへ渡してはいけない:
 * 他のスレッドの「実行中」で、終わったスレッドが作業中と読まれる事故になる。
 * (FIX-44 で項目の経過を見ていた判定は、この事故のため廃止した)
 */
export function isPanelBusy(status: string | null): boolean {
  if (!status) return false;
  if (isPanelStatusUnknown(status)) return false;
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
