// qt-muse の状態と報告の整形 (MU-03, MU-04)。ドライバから分離した部分。
// サイドチャット走査の控え (前回の表示と走査結果) の読み書きもここに置く。
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { autoPermissionApproval } from "@quartetto/core/pure/permission-approval";
import { type QtReport, type QtReportOwner, parseQtReport } from "@quartetto/core/pure/report";
import { type PanelAttributionState, isPanelBusy, isPanelStatusUnknown } from "./panel.js";

export type MuseTaskState =
  | "running"
  | "needs_approval"
  | "needs_input"
  | "muse_error"
  | "done"
  | "failed"
  | "driver_error";

/** Muse 側の応答エラーの文面のパターン (2026-11-30 実測の文と同種のもの)。
 *  最後の Muse の発言の行がこれに当たれば、作業が途中で途切れたエラーとみなす */
export const MUSE_ERROR_PATTERNS: readonly RegExp[] = [
  /回答中に問題が発生しました/,
  /問題が発生しました.*もう一度お試しください/,
  /something went wrong (while|during|generating).*response/i,
  /an error occurred (while|during) generating/i,
  /error generating (a )?response/i,
];

/** 文の中から Muse 側のエラーの行を取り出す。無ければ null */
export function detectMuseError(text: string): string | null {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && MUSE_ERROR_PATTERNS.some((re) => re.test(trimmed))) return trimmed;
  }
  return null;
}

/** 発言の並びの最後の発言から Muse 側のエラーを探す。
 *  Conductor の発言 (指示書など) の中の引用はエラーとみなさない */
export function museErrorInMessages(messages: readonly string[]): string | null {
  const last = messages[messages.length - 1] ?? "";
  if (!last || isConductorMessage(last)) return null;
  return detectMuseError(last);
}

/** 許可のカードのボタンの文 (部分一致)。「このタスクに許可」は入力欄の上の承認カードの主ボタン
 *  (2026-12-12 実測。「常に許可」は通常の承認では押さないので入れない) */
export const APPROVE_BUTTON_PARTS: readonly string[] = [
  "このタスクに許可",
  "許可する",
  "承認する",
  "一度だけ許可",
  "このサイトで常に許可",
];
export const DENY_BUTTON_PARTS: readonly string[] = ["許可しない", "承認しない", "拒否する"];

/** 承認で押さないサインインの先。見慣れないブラウザからのサインインでアカウントがロックされる (2026-12-08 apple.com で実測) */
export const SIGN_IN_BLOCKED_DOMAINS: readonly string[] = ["apple.com"];

/** 許可のカードがサインインの先を許すものなら、承認で押さない理由を返す。押してよければ null */
export function approveBlockedReason(cardText: string | null): string | null {
  if (!cardText?.includes("サインイン")) return null;
  const domain = SIGN_IN_BLOCKED_DOMAINS.find((d) => cardText.includes(d));
  return domain
    ? `${domain} へのサインインの許可は押しません (アカウントがロックされます)。人間に頼んでください`
    : null;
}

/** カードの本文に混ざる双方向分離記号 (U+2066〜U+2069・U+200E・U+200F) を取り除く */
export function stripBidiMarks(text: string): string {
  return text.replace(/[\u2066-\u2069\u200e\u200f]/g, "");
}

/** 「MuseにXとの情報共有を許可しますか」のカードから X を取り出す。記号で包まれた形でも読む */
export function permissionCardDomain(cardText: string | null): string | null {
  if (!cardText) return null;
  return stripBidiMarks(cardText).match(/Museに([^\s]+?)との情報共有/)?.[1] ?? null;
}

/** カードは発生元以外の画面にも出るため、本文の発生元の行から持ち主の見出しを取り出す */
export function permissionCardOriginTitle(cardText: string | null): string | null {
  const title = cardText?.match(/このタスクはサイドチャット「([^」]+)」から来ています/)?.[1];
  return title?.trim() ? title.trim() : null;
}

/** 自分の名前と他人の名前の集まり。カードの発生元 (スレッドの見出しとは限らず、そのターンの作業名のことがある) の照合先 */
export interface PermissionNameSets {
  own: readonly string[];
  other: readonly string[];
}

/** 名前の集まりを作る。空と重なりを取り除き、両方にある名前は自分のものとして扱うため other から外す */
export function buildPermissionNameSets(input: {
  currentTitle?: string | null;
  otherTitles?: readonly string[];
  ownPanelTitles?: readonly string[];
  otherPanelTitles?: readonly string[];
}): PermissionNameSets {
  const clean = (names: readonly (string | null | undefined)[]) => [
    ...new Set(names.map((n) => n?.trim()).filter((n): n is string => Boolean(n))),
  ];
  const own = clean([input.currentTitle, ...(input.ownPanelTitles ?? [])]);
  const other = clean([...(input.otherTitles ?? []), ...(input.otherPanelTitles ?? [])]).filter(
    (name) => !own.includes(name),
  );
  return { own, other };
}

/**
 * 発生元が他人の名前とだけ一致するときに限り別スレッドのものとする。
 * 自分の名前と一致する・どちらとも一致しない・読めないときは宛先のものとする
 * (見落とすと Worker が黙って止まるが、誤って自分のものとすれば Conductor が起こされて気づけるため)。
 */
export function permissionCardBelongsToNames(
  cardText: string | null,
  names: PermissionNameSets,
): boolean {
  const origin = permissionCardOriginTitle(cardText ? stripBidiMarks(cardText) : null);
  if (!origin) return true;
  if (names.own.includes(origin)) return true;
  return !names.other.includes(origin);
}

/** 許可カードの要素1つ分。background は背景の属性がある形かどうか */
export interface ApprovalSurface {
  background: boolean;
  text: string;
  labels: readonly string[];
}

/**
 * 両方の形の要素を分ける。許可／許可しないの対がある要素は背景の属性の有無によらず本物の求めとし、
 * 持ち主の判定で自分のものと他人のものに分ける。対の無い要素 (審査だけのバナー等) は求めにしない。
 */
export function classifyApprovalSurfaces(
  surfaces: readonly ApprovalSurface[],
  names: PermissionNameSets,
): { ownCardText: string | null; otherCardText: string | null } {
  const classified = classifyApprovalSurfacesIndexed(surfaces, names);
  return {
    ownCardText: classified.own?.text ?? null,
    otherCardText: classified.other?.text ?? null,
  };
}

function classifyApprovalSurfacesIndexed(
  surfaces: readonly ApprovalSurface[],
  names: PermissionNameSets,
): {
  own: { index: number; text: string } | null;
  other: { index: number; text: string } | null;
} {
  let own: { index: number; text: string } | null = null;
  let other: { index: number; text: string } | null = null;
  surfaces.forEach((surface, index) => {
    const text = stripBidiMarks(surface.text).trim().slice(0, 1000);
    if (!text) return;
    if (!permissionCardPaired([surface.labels]) && !permissionCardTextHasButtonPair(text)) return;
    if (permissionCardBelongsToNames(text, names)) own ??= { index, text };
    else other ??= { index, text };
  });
  return { own, other };
}

/** 押すボタンの候補。候補の決め方は呼び出し側 (approve はカード本文で決める) が持つ */
export interface PermissionPressCandidate {
  part: string;
  exact: boolean;
}

export type PermissionPressDecision =
  | { kind: "press"; surfaceIndex: number; cardText: string; buttonLabel: string | null }
  | { kind: "other"; surfaceIndex: number; cardText: string; originTitle: string | null }
  | { kind: "none" };

/** ほかのスレッドのカードを押さないよう、押してよいのは自分のものと持ち主を決められないものだけにする */
export function decidePermissionPress(
  surfaces: readonly ApprovalSurface[],
  names: PermissionNameSets,
  candidatesForCard: (cardText: string) => readonly PermissionPressCandidate[],
): PermissionPressDecision {
  const classified = classifyApprovalSurfacesIndexed(surfaces, names);
  if (classified.own) {
    const labels = surfaces[classified.own.index]?.labels ?? [];
    let buttonLabel: string | null = null;
    for (const candidate of candidatesForCard(classified.own.text)) {
      const label = labels.find((l) =>
        buttonLabelMatches(l.trim(), candidate.part, candidate.exact),
      );
      if (label) {
        buttonLabel = label.trim();
        break;
      }
    }
    return {
      kind: "press",
      surfaceIndex: classified.own.index,
      cardText: classified.own.text,
      buttonLabel,
    };
  }
  if (classified.other) {
    return {
      kind: "other",
      surfaceIndex: classified.other.index,
      cardText: classified.other.text,
      originTitle: permissionCardOriginTitle(classified.other.text),
    };
  }
  return { kind: "none" };
}

/** ほかのスレッドのカードしか見えないときに、押さなかった理由と持ち主を書く */
export function permissionOtherThreadMessage(
  label: string,
  originTitle: string | null,
  cardText: string,
): string {
  const head = cardText.replace(/\s+/g, " ").trim().slice(0, 160);
  return `${label}ボタンは押しません。見えている許可のカードは別のスレッド「${originTitle ?? "不明"}」のものです: ${head}`;
}

/** 「このサイトで常に許可」を押してよいか。カードの先が指定のドメインそのものの情報共有のときだけ null */
export function approveSiteBlockedReason(cardText: string | null, domain: string): string | null {
  const signIn = approveBlockedReason(cardText);
  if (signIn) return signIn;
  if (cardText?.includes("サインイン")) return "サインインの許可は、常に許可では押しません";
  const cardDomain = permissionCardDomain(cardText);
  if (cardDomain !== domain) {
    return `許可のカードの先（${cardDomain ?? "読めません"}）が ${domain} と違うので、常に許可は押しません`;
  }
  return null;
}

/**
 * 見張りが自動で「このサイトで常に許可」を押してよいか。
 * 押す直前に実際のカードの文を自動で押してよい表と照らし、合うときだけ null。
 * 表に無い求め (Cloudflare の execute など) は「一度だけ許可」も含め押さない
 */
export function autoApproveBlockedReason(cardText: string | null): string | null {
  if (autoPermissionApproval(cardText)) return null;
  const head = (cardText ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  return `自動で押してよい表に無い承認なので押しません${head ? `: ${head}` : "（カードの文が読めません）"}`;
}

/** ボタンの文が探す語に合うか。exact は前後の空白を除いた全体の一致 (素の「許可」が「このサイトで常に許可」に当たらないように) */
export function buttonLabelMatches(label: string, part: string, exact: boolean): boolean {
  return exact ? label.trim() === part : label.includes(part);
}

/** ボタンの文の並びに許可のカード (許可する/許可しない等) が残っているか */
export function permissionCardPresent(buttonLabels: readonly string[]): boolean {
  return buttonLabels.some((label) =>
    [...APPROVE_BUTTON_PARTS, ...DENY_BUTTON_PARTS].some((part) => label.includes(part)),
  );
}

/** カードの本文に許可と許可しないのボタンの対があるか。対の無い表示 (審査だけのバナー等) は許可の求めとしない */
export function permissionCardTextHasButtonPair(text: string | null): boolean {
  if (!text) return false;
  const approve =
    APPROVE_BUTTON_PARTS.some((part) => text.includes(part)) ||
    text.split("\n").some((line) => line.trim() === "許可" || line.trim() === "Allow");
  const deny = DENY_BUTTON_PARTS.some((part) => text.includes(part));
  return approve && deny;
}

const PERMISSION_CARD_TEXT_MAX = 1000;

/** 許可と拒否のボタンが同じ枠の中に対であるか。別の場所のボタンを組み合わせない */
export function permissionCardPaired(labelsByAncestor: readonly (readonly string[])[]): boolean {
  return labelsByAncestor.some((labels) => {
    const approve = labels.some(
      (l) =>
        APPROVE_BUTTON_PARTS.some((p) => l.includes(p)) ||
        l.trim() === "許可" ||
        l.trim() === "Allow",
    );
    const deny = labels.some((l) => DENY_BUTTON_PARTS.some((p) => l.includes(p)));
    return approve && deny;
  });
}

/** 許可しないボタンから外へたどった祖先の文の並びから、カードの本文を選ぶ。ボタン2つだけを包む枠は本文を持たないので飛ばす */
export function pickPermissionCardText(ancestorTexts: readonly string[]): string | null {
  const buttonsOnly = (t: string) =>
    // 「常に許可」は押さないボタンだが、ボタンだけの枠を見分けるためには取り除く
    [...APPROVE_BUTTON_PARTS, ...DENY_BUTTON_PARTS, "常に許可", "許可", "Allow"]
      .reduce((rest, part) => rest.split(part).join(""), t)
      .trim().length === 0;
  let fallback = "";
  for (const raw of ancestorTexts) {
    const t = raw.trim();
    if (!t) continue;
    fallback = t;
    if (t.length > PERMISSION_CARD_TEXT_MAX) break;
    const hasApprove = APPROVE_BUTTON_PARTS.some((part) => t.includes(part));
    const hasDeny = DENY_BUTTON_PARTS.some((part) => t.includes(part));
    if (hasApprove && hasDeny && !buttonsOnly(t)) return t;
  }
  return fallback ? fallback.slice(0, PERMISSION_CARD_TEXT_MAX) : null;
}

/** 承認ボタンが見つからなかったときの理由分け。求めがどこにも無いのか、
 *  指定スレッド・別のスレッドにあるのに押せるボタンが無いのかを分けて書く */
export function permissionButtonMissingMessage(input: {
  /** 探したボタンの呼び名 (承認・許可しない など) */
  label: string;
  /** 指定スレッドで見えた承認カードの本文。無ければ null */
  targetCardText: string | null;
  /** 別のスレッドで見えた承認カード。無ければ null */
  otherThreadCard: { title: string; text: string } | null;
  /** パネルの表示 (アバターの下)。「承認が必要です」なら求め自体は出ている */
  panelStatus?: string | null;
}): string {
  const head = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160);
  if (input.targetCardText) {
    return `${input.label}ボタンが見つかりません。指定したスレッドに承認の求めはありますが、押せるボタンが見えません: ${head(input.targetCardText)}`;
  }
  if (input.otherThreadCard) {
    return `${input.label}ボタンが見つかりません。指定したスレッドには承認の求めが無く、別のスレッド「${input.otherThreadCard.title}」にあります: ${head(input.otherThreadCard.text)}`;
  }
  if (input.panelStatus?.includes("承認が必要")) {
    return `${input.label}ボタンが見つかりません。パネルは「${input.panelStatus}」ですが、指定したスレッドにも他のサイドチャットにも承認カードが見えず、どのスレッドの求めか分かりません`;
  }
  return `${input.label}ボタンが見つかりません。承認の求めが画面のどこにもありません（指定したスレッドにも他のサイドチャットにもありません）`;
}

/** 発言が Conductor (人間側) のものか。Muse の画面では自分の発言が「自分:」で始まる */
export function isConductorMessage(message: string): boolean {
  return message.trimStart().startsWith("自分:");
}

export interface MuseStatus {
  state: MuseTaskState;
  last_messages: string[];
  approval_request?: string;
  /** 許可のカードが求めている内容の文 (カードの本文そのもの) */
  permission_request?: string;
  /** 許可の求めが出ているサイドチャットの見出し (開いている会話に無いときだけ) */
  permission_chat_title?: string;
  /** Muse 側の応答エラーの文 (state が muse_error のとき) */
  muse_error?: string;
  report?: QtReport | null;
  diagnostics?: string;
  /** MU-20: 右のパネルのアバターの下の表示 (このスレッドの状態)。活動項目を確定できなければ unknown */
  panel_status?: string | null;
  /** 活動項目の候補はあるが、このスレッドのものと確定できないときだけ unknown */
  panel_state?: "unknown";
  /** 会話の列に停止ボタン (または生成中属性) が見えるか。panel の busy とは別信号 */
  stop_visible?: boolean;
  /** panel_status が作業中の表示なら true、idle なら false、読めなければ null */
  busy?: boolean | null;
  /** WK-10 改: このスレッドのものと確定できた項目だけから作る最後の経過。
   *  確定できないときは driver が入れないため、他のスレッドの項目の文がここに出ることはない */
  panel_active_last?: string | null;
  /** このスレッドのものと確定できた項目の最近の手順 (古い順)。会話にまだ出ていない作業中の動きを見るのに使う */
  panel_active_lines?: string[];
  /** 項目の照合に使った、送った時刻の並び (画面の区切りと控えを合わせたもの)。
   *  項目が拾えなかったときに、どの時刻で照合したかを外から見分けられるようにする */
  sent_ats?: string[];
  /** このスレッドのものと確定できた項目のうち、済みの印が付いていないものの数。確定できない候補だけなら null */
  thread_open_items?: number | null;
  /** 照合できた未完了項目があり、このスレッドが作業中と読めるか。照合できない項目では true にならない */
  thread_item_running?: boolean;
  /** 実行中に送って控えた文のうち、実行が終わっても会話に入らなかったものの頭 */
  queued_reply_lost?: string[];
}

/** ページから読んだ生の観測 */
export interface RawObservation {
  /** このスレッドを担う lease。分かっていれば、報告に書き落とされた lease_id・task_id を補う */
  owner?: QtReportOwner;
  /** 停止ボタンが見える = 実行中 */
  stopVisible: boolean;
  /** 承認依頼の文面。無ければ null */
  approvalText: string | null;
  /** 発言の末尾 (最大3件) */
  messages: string[];
  /** エラー表示の文面。無ければ null */
  errorText: string | null;
  /** 許可のカードの本文。カードが無ければ null (未指定なら approvalText で代用) */
  permissionText?: string | null;
  /** 会話の列に承認側のボタン (許可する等) が実際に見えるか。true のときだけ needs_approval にする */
  approvalButtonPresent?: boolean;
  /** 別のサイドチャットで見つけた許可の求め。approvalButtonPresent が false なら needs_approval にしない */
  sideChatPermission?: {
    title: string;
    text: string;
    approvalButtonPresent: boolean;
  } | null;
  /** MU-20: 右のパネルのアバターの下の表示。読めなければ null */
  panelStatus?: string | null;
  /** 活動項目とこのスレッドの対応。unknown のときは項目の文を status に出さない */
  panelState?: PanelAttributionState;
  /** このスレッドのものと確定できた項目の経過の行だけ (driver が照合して入れる)。
   *  確定できない項目の行をここへ入れてはいけない (ほかのスレッドの実行中で running にしないため) */
  panelActiveLines?: string[];
  /** WK-10 改: このスレッドのものと確定できた項目の最後の経過。確定できなければ null */
  panelActiveLast?: string | null;
  /** 項目の照合に使った、送った時刻の並び。status の sent_ats としてそのまま返す */
  sentAts?: string[];
  /** このスレッドのものと確定できた項目のうち、済みの印が付いていないものの数。
   *  1 以上なら、停止ボタンも panel の作業中表示も出ない長いコマンドの実行中でも running と読む
   *  (2026-12-12 実測: ツール実行中は停止ボタン自体が DOM に無く、アバターの下は「リンク済み」) */
  threadOpenItems?: number | null;
  /** 実行中に送って控えた文のうち、会話に入らずに消えたものの頭 */
  queuedLost?: string[];
}

/** 最後の Conductor の発言より後の Muse の発言から、新しい順に qt-report を探す。
 *  Muse は1つの応答を吹き出しに分けて出すことがあり、報告が最後の吹き出しに無いことがある */
export function reportSinceConductor(
  messages: readonly string[],
  owner?: QtReportOwner,
): QtReport | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] ?? "";
    if (isConductorMessage(message)) return null;
    const report = parseQtReport(message, owner);
    if (report) return report;
  }
  return null;
}

/** 別のサイドチャット走査の候補か。ボタン付きカードが会話にあれば候補でなく、ボタン無しカードや作業中の信号があるときだけ候補になる。実際に走査するかは decideSideChatScan が変わっていない時間と控えで決める */
export function shouldScanSideChats(
  obs: Pick<
    RawObservation,
    | "permissionText"
    | "approvalText"
    | "approvalButtonPresent"
    | "stopVisible"
    | "threadOpenItems"
    | "panelStatus"
  >,
): boolean {
  const cardInConversation = Boolean(obs.permissionText || obs.approvalText);
  if (cardInConversation && obs.approvalButtonPresent === true) return false;
  if (cardInConversation) return true;
  return obs.stopVisible || (obs.threadOpenItems ?? 0) >= 1 || isPanelBusy(obs.panelStatus ?? null);
}

/** 最後の発言と表示がこれだけ変わらなければ、別のサイドチャットを走査してよい */
export const SIDE_CHAT_SCAN_STALE_MS = 5 * 60_000;
/** 同じ lease で一度走査したら、これだけ走査し直さない (見つけた承認待ちは控えから返す) */
export const SIDE_CHAT_SCAN_CACHE_MS = 10 * 60_000;
/** 走査1回の時間の上限。超えたらそこまでの結果で返してプロファイルを放す */
export const SIDE_CHAT_SCAN_TIMEOUT_MS = 30_000;

/** 走査で見つけた許可の求め */
export interface SideChatScanFound {
  title: string;
  text: string;
}

/** lease ごとの控え。前回の表示の指紋と、それが変わっていない始まり、最後の走査とその結果 */
export interface SideChatScanRecord {
  fingerprint: string;
  unchanged_since: string;
  last_scan_at?: string;
  found?: SideChatScanFound | null;
}

/** 最後の発言と表示から指紋を作る。本文そのものは控えに残さない */
export function sideChatScanFingerprint(parts: {
  messages: readonly string[];
  panelStatus?: string | null;
  panelActiveLines?: readonly string[];
  threadOpenItems?: number | null;
  stopVisible?: boolean;
}): string {
  const raw = JSON.stringify([
    parts.messages,
    parts.panelStatus ?? null,
    parts.panelActiveLines ?? [],
    parts.threadOpenItems ?? null,
    parts.stopVisible ?? false,
  ]);
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

export interface SideChatScanDecision {
  /** いま走査するか */
  scan: boolean;
  /** 走査せず控えから返す許可の求め。無ければ null */
  cached: SideChatScanFound | null;
  /** 控えに書き戻す値。走査したときは結果を足してから書き戻す */
  record: SideChatScanRecord;
}

/**
 * 走査してよいかを決める。走査するのは、作業中の信号があるのにカードが見えず
 * (candidate)、最後の発言と表示が5分以上変わっておらず、同じ lease の前回の
 * 走査から10分以上たっているときだけ。前回が無い・表示が変わったときは、
 * その時刻から変わっていない時間を数え直す。
 */
export function decideSideChatScan(input: {
  candidate: boolean;
  fingerprint: string;
  previous: SideChatScanRecord | null;
  now: Date;
}): SideChatScanDecision {
  const { candidate, fingerprint, previous, now } = input;
  const unchanged =
    previous !== null &&
    previous.fingerprint === fingerprint &&
    !Number.isNaN(new Date(previous.unchanged_since).getTime());
  const record: SideChatScanRecord = {
    fingerprint,
    unchanged_since: unchanged ? previous.unchanged_since : now.toISOString(),
    ...(previous?.last_scan_at ? { last_scan_at: previous.last_scan_at } : {}),
    // 表示が変わったら、前に見つけた承認待ちはもう古いので返さない。
    // ただし走査した時刻は残し、10分は走査し直さない
    found: unchanged ? (previous.found ?? null) : null,
  };
  if (!candidate || !unchanged) return { scan: false, cached: null, record };
  const staleFor = now.getTime() - new Date(record.unchanged_since).getTime();
  if (staleFor < SIDE_CHAT_SCAN_STALE_MS) return { scan: false, cached: null, record };
  const lastScanAt = record.last_scan_at ? new Date(record.last_scan_at).getTime() : Number.NaN;
  if (!Number.isNaN(lastScanAt) && now.getTime() - lastScanAt < SIDE_CHAT_SCAN_CACHE_MS) {
    return { scan: false, cached: record.found ?? null, record };
  }
  return { scan: true, cached: null, record };
}

const SIDE_CHAT_SCAN_DIR =
  process.env.QT_MUSE_SCAN_DIR ?? join(homedir(), ".local", "share", "qt-muse", "side-chat-scan");

function sideChatScanPath(key: string, dir: string): string {
  const safe = /^[A-Za-z0-9_-]+$/.test(key)
    ? key
    : createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(dir, `${safe}.json`);
}

function parseSideChatScanRecord(raw: Partial<SideChatScanRecord>): SideChatScanRecord | null {
  if (typeof raw.fingerprint !== "string" || typeof raw.unchanged_since !== "string") {
    return null;
  }
  const found =
    raw.found && typeof raw.found.title === "string" && typeof raw.found.text === "string"
      ? { title: raw.found.title, text: raw.found.text }
      : null;
  return {
    fingerprint: raw.fingerprint,
    unchanged_since: raw.unchanged_since,
    ...(typeof raw.last_scan_at === "string" ? { last_scan_at: raw.last_scan_at } : {}),
    found,
  };
}

/** lease ごとの走査の控えを読む。無ければ・読めなければ null */
export function readSideChatScanRecord(
  key: string,
  dir: string = SIDE_CHAT_SCAN_DIR,
): SideChatScanRecord | null {
  try {
    return parseSideChatScanRecord(
      JSON.parse(readFileSync(sideChatScanPath(key, dir), "utf8")) as Partial<SideChatScanRecord>,
    );
  } catch {
    return null;
  }
}

/** lease ごとの走査の控えを書く。書けなくても状態の読み取りは失敗にしない */
export function writeSideChatScanRecord(
  key: string,
  record: SideChatScanRecord,
  dir: string = SIDE_CHAT_SCAN_DIR,
): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(sideChatScanPath(key, dir), JSON.stringify(record));
  } catch {
    // 控えは走査を絞るためのものにすぎない
  }
}

/** 見つけた求めと走査時刻だけを消す。指紋と変わっていない始まりは、次の status ですぐ走査し直せるよう残す */
export function clearedSideChatScanRecord(record: SideChatScanRecord): SideChatScanRecord {
  return { fingerprint: record.fingerprint, unchanged_since: record.unchanged_since, found: null };
}

/** カードの本文が同じ求めか。読み取り方で空白と双方向記号だけが違う形を同じとみなす */
export function samePermissionCardText(a: string, b: string): boolean {
  const normalize = (text: string) => stripBidiMarks(text).replace(/\s+/g, " ").trim();
  return normalize(a) === normalize(b);
}

/** lease の控えの found と last_scan_at を消す。控えが無ければ何もしない */
export function clearSideChatScanFound(key: string, dir: string = SIDE_CHAT_SCAN_DIR): boolean {
  const record = readSideChatScanRecord(key, dir);
  if (!record || (!record.found && !record.last_scan_at)) return false;
  writeSideChatScanRecord(key, clearedSideChatScanRecord(record), dir);
  return true;
}

/** 押したカードと同じ本文の found を控え全体から消す。approve は lease を受け取らないことがあるため */
export function clearSideChatScanFoundByText(
  text: string,
  dir: string = SIDE_CHAT_SCAN_DIR,
): number {
  let cleared = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      try {
        const record = parseSideChatScanRecord(
          JSON.parse(readFileSync(path, "utf8")) as Partial<SideChatScanRecord>,
        );
        if (!record?.found || !samePermissionCardText(record.found.text, text)) continue;
        writeFileSync(path, JSON.stringify(clearedSideChatScanRecord(record)));
        cleared++;
      } catch {
        // 読めない控えは、その lease の次の status で上書きされる
      }
    }
  } catch {
    // 控えの置き場が無ければ消すものも無い
  }
  return cleared;
}

/** 控えの求めを確かめ直した結果。found はボタン付きで持ち主の合うカードがそのチャットにあったときだけ */
export type CachedPermissionRecheck =
  | { kind: "found"; title: string; text: string }
  | { kind: "missing" }
  | { kind: "timeout" };

export type CachedPermissionResolution =
  | { kind: "keep"; found: SideChatScanFound }
  | { kind: "replace"; found: SideChatScanFound }
  | { kind: "rescan" }
  | { kind: "drop" };

/** 確かめ直しの結果で、控えを返す・新しい本文に替える・走査し直す・返さないを決める */
export function resolveCachedPermissionRecheck(
  cached: SideChatScanFound,
  rechecked: CachedPermissionRecheck,
): CachedPermissionResolution {
  if (rechecked.kind === "timeout") return { kind: "drop" };
  if (rechecked.kind === "missing") return { kind: "rescan" };
  const found = { title: rechecked.title, text: rechecked.text };
  return samePermissionCardText(cached.text, rechecked.text)
    ? { kind: "keep", found: cached }
    : { kind: "replace", found };
}

/** 照合できた未完了項目から、このスレッドが作業中と読めるか。
 *  経過の行だけ (threadOpenItems 無し) では作業中としない: 行が照合を通った証拠にならないため */
export function threadItemRunning(obs: RawObservation): boolean {
  return (
    obs.panelState !== "unknown" && obs.panelStatus !== "unknown" && (obs.threadOpenItems ?? 0) >= 1
  );
}

/** 観測を MU-04 の状態へ写す。done のときは最後の応答から qt-report を取り出す */
export function toMuseStatus(obs: RawObservation): MuseStatus {
  const panelUnknown = obs.panelState === "unknown" || obs.panelStatus === "unknown";
  const panelStatus = panelUnknown ? "unknown" : obs.panelStatus;
  const threadOpenItems = panelUnknown ? null : obs.threadOpenItems;
  // 照合に使った時刻の並びは、どの状態でも返す (項目が拾えなかったときの見分けのため)
  const sent = {
    ...(obs.sentAts === undefined ? {} : { sent_ats: obs.sentAts }),
    ...(obs.queuedLost?.length ? { queued_reply_lost: obs.queuedLost } : {}),
    // 判定には使わず、見張りが急かしの判断に使う信号としてそのまま返す
    stop_visible: obs.stopVisible,
    busy:
      panelUnknown || isPanelStatusUnknown(panelStatus ?? null)
        ? null
        : isPanelBusy(panelStatus ?? null),
    ...(panelStatus === undefined ? {} : { panel_status: panelStatus }),
    ...(panelUnknown ? { panel_state: "unknown" as const } : {}),
    ...(threadOpenItems === undefined ? {} : { thread_open_items: threadOpenItems }),
    thread_item_running: threadItemRunning(obs),
  };
  // 許可のカードが出ている間は返信が入らないため、エラーより先にカードを返す。
  // Conductor がカードを閉じてから、エラーの続きの催促ができる
  const hasReport = reportSinceConductor(obs.messages, obs.owner) !== null;
  if (obs.permissionText && obs.approvalButtonPresent === true && !hasReport) {
    return {
      state: "needs_approval",
      last_messages: obs.messages,
      approval_request: obs.permissionText,
      permission_request: obs.permissionText,
      ...sent,
    };
  }
  if (obs.approvalText && obs.approvalButtonPresent === true && !hasReport) {
    return {
      state: "needs_approval",
      last_messages: obs.messages,
      approval_request: obs.approvalText,
      ...sent,
    };
  }
  // 別のサイドチャットにボタン付きの許可の求めがあれば、見出しを添えて needs_approval とする (2026-12-12)
  if (obs.sideChatPermission?.approvalButtonPresent) {
    return {
      state: "needs_approval",
      last_messages: obs.messages,
      approval_request: obs.sideChatPermission.text,
      permission_request: obs.sideChatPermission.text,
      permission_chat_title: obs.sideChatPermission.title,
      ...sent,
    };
  }
  // Muse 側の応答エラーは driver の失敗 (failed) と分ける。mod が自分で続きを頼める
  const museError = obs.errorText ?? museErrorInMessages(obs.messages);
  if (museError) {
    return { state: "muse_error", last_messages: obs.messages, muse_error: museError, ...sent };
  }
  const panel = {
    ...(panelStatus === undefined ? {} : { panel_status: panelStatus }),
    ...(panelUnknown
      ? { panel_active_last: null }
      : obs.panelActiveLast === undefined
        ? {}
        : { panel_active_last: obs.panelActiveLast }),
    ...(panelUnknown || obs.panelActiveLines === undefined || obs.panelActiveLines.length === 0
      ? {}
      : { panel_active_lines: obs.panelActiveLines }),
    ...(threadOpenItems === undefined ? {} : { thread_open_items: threadOpenItems }),
    ...sent,
  };
  if (obs.stopVisible) {
    return { state: "running", last_messages: obs.messages, ...panel };
  }
  // 照合できた未完了項目があれば作業中。報告が出ていれば報告を優先する (項目の完了表示は遅れる)
  if (threadItemRunning(obs) && !reportSinceConductor(obs.messages, obs.owner)) {
    return { state: "running", last_messages: obs.messages, ...panel };
  }
  const last = obs.messages[obs.messages.length - 1] ?? "";
  // FIX-51: qt-report は Muse の発言からだけ読む。最後の発言が Conductor の指示書なら、
  // その中の見本を報告と読まず、パネルが作業中なら running、そうでなければ返事待ち (needs_input) とする
  if (isConductorMessage(last)) {
    // 活動項目を確定できない unknown 自体は、作業中とも返事待ちとも決める信号にしない。
    // 最後の発言が Conductor という従来の形で返し、見張り側では unknown で判定を早めも遅らせもしない。
    // パネル自体が読めない null や「接続中…」は、従来どおり running に倒す
    if (panelUnknown) return { state: "needs_input", last_messages: obs.messages, ...panel };
    return isPanelBusy(panelStatus ?? null) || isPanelStatusUnknown(panelStatus ?? null)
      ? { state: "running", last_messages: obs.messages, ...panel }
      : { state: "needs_input", last_messages: obs.messages, ...panel };
  }
  const report = reportSinceConductor(obs.messages, obs.owner);
  // 会話に出さずに VM で作業を続けている間も、アバターの下にはこのスレッドの状態が出る (MU-20)。
  // 活動の項目は照合できたものだけを上の threadItemRunning で使う
  if (!report && !panelUnknown && isPanelBusy(panelStatus ?? null)) {
    return { state: "running", last_messages: obs.messages, ...panel };
  }
  // FIX-44: パネルの状態が分からない (接続中… や null) ときは done に倒さず running とする
  if (!report && !panelUnknown && isPanelStatusUnknown(panelStatus ?? null)) {
    return { state: "running", last_messages: obs.messages, ...panel };
  }
  // 応答が済んでいて報告があるか、少なくとも発言があれば done とみなす
  return { state: "done", last_messages: obs.messages, report, ...panel };
}
