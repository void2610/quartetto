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
// 指示の時刻に近く今日の項目が1件だけで、その指示の後に会話へ Muse の発言や作業の跡が出たとき、
// または項目やその詳細に lease・task・作業ブランチ・作業場所の固有の文字列が出たときに確定できる。
// Muse は発言を出さずに道具や裏のコマンドだけを進めることがあるため、会話側の跡が無いことだけでは
// 他のスレッドの項目とは決められない。時刻だけが合って裏付けが無い項目は unknown とし、
// 項目の文は返さず、作業中かどうかの判定にも使わない。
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

/** 活動項目をこのスレッドのものと確定できたか。候補はあるが確定できなければ unknown */
export type PanelAttributionState = "matched" | "unknown" | "none";

export interface PanelAttribution<T extends RawPanelItem> {
  state: PanelAttributionState;
  items: T[];
  /** 送った時刻に合う今日の項目。詳細の固有文字列を確かめる候補として使う */
  candidates: T[];
}

/** 会話の発言の並び。human の sentAt は、その発言の前にある今日の時刻の区切り */
export interface ConversationEntry {
  role: "human" | "assistant";
  sentAt?: string | null;
}

/** ページの評価で取る、項目1つ分の生の値 */
export interface RawPanelItem {
  lines: string[];
  iconPath: string | null;
  day: string | null;
  /** 項目やその中にある、スレッドを指すリンク・属性。実画面では付いていないため null */
  link?: string | null;
  /** 項目を押して開いた詳細の行。固有文字列の照合だけに使い、確定できない項目では返さない */
  detailLines?: string[];
}

const TIME_RE = /^\d{1,2}:\d{2}$/;
const DAY_RE = /^(今日|昨日|Today|Yesterday|\d{1,2}月\d{1,2}日|.*曜日)$/;
const TODAY_DAYS = ["今日", "Today"];

/** パネルの文字の 1 行目はアバター名、2 行目がスレッドの状態。2 行目が日の見出しなら状態なし */
export function panelStatus(lines: readonly string[]): string | null {
  const second = lines[1]?.trim();
  if (!second || DAY_RE.test(second) || TIME_RE.test(second)) return null;
  return second;
}

/** 1 行目はアバター名で持ち主を示さないため、活動項目の作業名を自分の名前と他人の名前の集まりで照らす */
export function panelStatusForThread(
  lines: readonly string[],
  itemTitles: readonly (string | null | undefined)[],
  names: { own: readonly string[]; other: readonly string[] },
): string | null {
  const status = panelStatus(lines);
  if (status === null) return null;
  const own = new Set(names.own.map((name) => name.trim()).filter(Boolean));
  const other = new Set(names.other.map((name) => name.trim()).filter(Boolean));
  const titles = itemTitles.map((title) => title?.trim() ?? "");
  if (titles.some((title) => own.has(title))) return status;
  return titles.length > 0 && titles.every((title) => other.has(title)) ? "unknown" : status;
}

/** 作業場所や task id から取り出した、タスクの見分けの断片 (tsk_ の後ろ) */
function taskSuffixesIn(text: string): string[] {
  const suffixes: string[] = [];
  for (const match of text.matchAll(/(?:quartetto-tsk|qt-work\/tsk_|tsk_)([0-9a-z]+)/gi)) {
    if (match[1]) suffixes.push(match[1].toLowerCase());
  }
  return suffixes;
}

/** 作業場所は task id の頭だけのことがあるため前方一致で自分のものとし、自分の id が無ければ別タスクとして扱う */
export function textHasForeignTask(text: string, ownTaskId: string | null | undefined): boolean {
  const suffixes = taskSuffixesIn(text);
  if (suffixes.length === 0) return false;
  const own = ownTaskId?.trim().toLowerCase().replace(/^tsk_/, "") ?? "";
  if (!own) return true;
  return suffixes.some((suffix) => !own.startsWith(suffix) && !suffix.startsWith(own));
}

/** 活動の項目やその詳細に、別のタスクの作業場所や task id が出ているか */
export function panelItemHasForeignTask<T extends RawPanelItem>(
  item: T,
  ownTaskId: string | null | undefined,
): boolean {
  return textHasForeignTask([...item.lines, ...(item.detailLines ?? [])].join("\n"), ownTaskId);
}

/** パネルの状態が作業中かどうか分からない表示か (接続中… など)。読めなかった null も分からない側に倒す */
export function isPanelStatusUnknown(status: string | null): boolean {
  if (!status || status === "unknown") return true;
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
 * 送った時刻のうち、その指示の後に会話へ Muse の発言や作業の跡が出たものを返す。
 * 区切りと送った時刻が合えばその区切りの最初の human 発言、合わなければ区切りが送った時刻より前の最後の human 発言をその指示とみなす。
 * activeTrace は停止ボタン・生成中・許可のカードのような、いま会話の列にある作業の跡。
 */
export function backedSentAts(
  entries: readonly ConversationEntry[],
  sentAts: readonly string[],
  activeTrace = false,
): string[] {
  let latestHuman = -1;
  entries.forEach((entry, index) => {
    if (entry.role === "human") latestHuman = index;
  });
  const backed: string[] = [];
  for (const sentAt of new Set(sentAts)) {
    if (!TIME_RE.test(sentAt)) continue;
    const sent = minutesOfDay(sentAt);
    let candidate = entries.findIndex(
      (entry) =>
        entry.role === "human" &&
        typeof entry.sentAt === "string" &&
        TIME_RE.test(entry.sentAt) &&
        minutesOfDay(entry.sentAt) === sent,
    );
    if (candidate < 0) {
      entries.forEach((entry, index) => {
        if (
          entry.role === "human" &&
          typeof entry.sentAt === "string" &&
          TIME_RE.test(entry.sentAt) &&
          minutesOfDay(entry.sentAt) < sent
        ) {
          candidate = index;
        }
      });
    }
    if (candidate < 0) continue;
    const hasAssistantAfter = entries
      .slice(candidate + 1)
      .some((entry) => entry.role === "assistant");
    if (hasAssistantAfter || (activeTrace && candidate === latestHuman)) backed.push(sentAt);
  }
  return backed;
}

const GENERIC_IDENTITY_TOKENS = new Set([
  "main",
  "master",
  "develop",
  "development",
  "trunk",
  "workspace",
]);

/** 項目や詳細に lease・task・作業ブランチ・作業場所の固有の文字列が出ているか */
export function panelItemHasIdentity<T extends RawPanelItem>(
  item: T,
  identityTokens: readonly string[] = [],
): boolean {
  const tokens = [...new Set(identityTokens.map((token) => token.trim().toLowerCase()))].filter(
    (token) => token.length >= 7 && !GENERIC_IDENTITY_TOKENS.has(token),
  );
  if (tokens.length === 0) return false;
  const text = [...item.lines, ...(item.detailLines ?? [])].join("\n").toLowerCase();
  return tokens.some((token) => text.includes(token));
}

/**
 * 指示の時刻から数分のうちに始まった今日の項目を、会話側の裏付けがある時刻か、
 * 項目・詳細の固有文字列でこの lease のものと分かる場合だけ返す。
 * 時刻に合う候補があっても裏付けが無い、または候補が複数あって絞れないときは unknown とする。
 * 追記で最後の時刻が進んでも、最初の指示に裏付けがあればその項目を拾い続ける。
 */
export function attributeThreadPanelItemsBySentAt<T extends RawPanelItem>(
  items: readonly T[],
  sentAt: string | null | readonly string[],
  backedSentAt: readonly string[],
  identityTokens: readonly string[] = [],
  ownTaskId?: string | null,
): PanelAttribution<T> {
  const sentAts = (Array.isArray(sentAt) ? sentAt : [sentAt]).filter(
    (s): s is string => typeof s === "string" && TIME_RE.test(s),
  );
  const backed = new Set(backedSentAt.filter((s) => TIME_RE.test(s)));
  const picked = new Set<T>();
  const candidates = new Set<T>();
  let unknown = false;
  for (const one of new Set(sentAts)) {
    const sent = minutesOfDay(one);
    const near = items.filter((item) => {
      const parsed = parsePanelItem(item);
      if (parsed === null || !TODAY_DAYS.includes(parsed.day ?? "")) return false;
      // 別のタスクの作業場所や task id が出た項目は、時刻が合っても自分のものにしない
      if (ownTaskId !== undefined && panelItemHasForeignTask(item, ownTaskId)) return false;
      const lag = minutesOfDay(parsed.time) - sent;
      return lag >= 0 && lag <= START_LAG_MINUTES;
    });
    for (const item of near) candidates.add(item);
    const identified = near.filter((item) => panelItemHasIdentity(item, identityTokens));
    if (identified.length > 0) {
      for (const item of identified) picked.add(item);
    } else if (near.length === 1 && near[0] && backed.has(one)) {
      picked.add(near[0]);
    } else if (near.length > 0) {
      unknown = true;
    }
  }
  const selected = items.filter((item) => picked.has(item));
  return {
    state: selected.length > 0 ? "matched" : unknown ? "unknown" : "none",
    items: selected,
    candidates: items.filter((item) => candidates.has(item)),
  };
}

export function selectThreadPanelItemsBySentAt<T extends RawPanelItem>(
  items: readonly T[],
  sentAt: string | null | readonly string[],
  backedSentAt: readonly string[],
  identityTokens: readonly string[] = [],
  ownTaskId?: string | null,
): T[] {
  return attributeThreadPanelItemsBySentAt(items, sentAt, backedSentAt, identityTokens, ownTaskId)
    .items;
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
