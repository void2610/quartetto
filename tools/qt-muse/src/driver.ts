// Muse の Web 画面を Playwright で操作するドライバ (MU-01, MU-02, MU-06)。
// プロファイルはリポジトリに入れない。初回だけ人間が手動でログインする。
// 実画面の形 (2026-11-28 確認): 送信は Enter。タスクは /thread/<uuid> の URL を持つ。
// 入力欄は textarea[aria-label="メッセージ"]、発言は .hatch-chat-groupable-bubble。
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import {
  type PressedPermissionApproval,
  pressedPermissionApproval,
} from "@quartetto/core/pure/permission-approval";
import { type QtReportOwner, parseQtReport } from "@quartetto/core/pure/report";
import { type BrowserContext, type Locator, type Page, chromium, errors } from "playwright-core";
import { type ApiResult, callMuseApi } from "./api.js";
import {
  type ApproveButtonCandidate,
  bypassCandidates,
  manualApproveCandidates,
} from "./approve-choice.js";
import {
  type FileEntry,
  type FileRow,
  childRange,
  childScope,
  findChildRow,
  findRowBySegments,
  isExpanded,
  normalizeFilePath,
  pathSegments,
  stripExportNote,
  waitForFileRow,
} from "./files.js";
import { acquireLock } from "./lock.js";
import {
  type ConversationEntry,
  type PanelActive,
  type PanelItem,
  type PanelSnapshot,
  type RawPanelItem,
  attributeThreadPanelItemsBySentAt,
  backedSentAts,
  isPanelBusy,
  panelItemHasForeignTask,
  panelStatus,
  panelStatusForThread,
  parsePanelItem,
  selectThreadPanelItems,
  textHasForeignTask,
  threadIdFromUrl,
} from "./panel.js";
import {
  type ThreadRecheck,
  type ThreadRowRef,
  recheckThreadByTitle,
  scanOtherThreads,
} from "./permission-scan.js";
import { stopProfileBrowser } from "./profile-reset.js";
import { recordQueuedReply, settleQueuedReplies } from "./queued-reply.js";
import {
  PAGE_SCREENS,
  PERMISSION_TAB_NAMES,
  type RecordOutput,
  type RecordedRequest,
  SETTINGS_SCREENS,
  type ScreenRecord,
  dedupeNames,
  dedupeRequests,
  isSafeAction,
  sanitizeUrlPath,
  shapeOfBody,
} from "./record.js";
import { freshHumanReply, replyLanded } from "./reply-landed.js";
import { permissionMismatch } from "./runner.js";
import { MUSE_BASE_URL, SELECTORS } from "./selectors.js";
import {
  combineSentAts,
  recordSentAt,
  recordedSentAts,
  sentAtsFromDividerTexts,
} from "./sent-at.js";
import {
  type ApprovalSurface,
  DENY_BUTTON_PARTS,
  type MuseStatus,
  type PermissionNameSets,
  type RawObservation,
  SIDE_CHAT_SCAN_TIMEOUT_MS,
  approveBlockedReason,
  approveSiteBlockedReason,
  buildPermissionNameSets,
  buttonLabelMatches,
  classifyApprovalSurfaces,
  clearSideChatScanFound,
  clearSideChatScanFoundByText,
  decidePermissionPress,
  decideSideChatScan,
  detectMuseError,
  permissionButtonMissingMessage,
  permissionCardBelongsToNames,
  permissionCardOriginTitle,
  permissionCardPaired,
  permissionCardTextHasButtonPair,
  permissionOtherThreadMessage,
  pickPermissionCardText,
  readSideChatScanRecord,
  resolveCachedPermissionRecheck,
  shouldScanSideChats,
  sideChatScanFingerprint,
  stripBidiMarks,
  toMuseStatus,
  writeSideChatScanRecord,
} from "./state.js";
import { BeforeMuseSend, museSignInRequired, recoverSideChat, submitSideChat } from "./submit.js";
import { parseUsageText } from "./usage-parse.js";

export { replyLanded };

export const PROFILE_DIR =
  process.env.QT_MUSE_PROFILE ?? join(homedir(), ".local", "share", "qt-muse", "profile");
export const DIAGNOSTICS_DIR =
  process.env.QT_MUSE_DIAGNOSTICS ?? join(homedir(), ".local", "share", "qt-muse", "diagnostics");

/** FIX-31: 既定は headless (ウィンドウを開かずフォーカスも奪わない)。
 *  QT_MUSE_HEADFUL=1 のときだけ画面ありで起動する (初回ログインなど人間が操作するとき) */
export const REPLY_LANDED_TIMEOUT_MS = 30_000;

// 重い端末では画面の表示が遅れるため、送信全体の期限を環境変数で延ばせるようにする
export function museSubmitBudgetMs(env: Record<string, string | undefined> = process.env) {
  const value = Number(env.QT_MUSE_SUBMIT_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 30_000 ? Math.min(value, 600_000) : 240_000;
}
const REPLY_PERSISTED_WAIT_MS = 20_000;

/** 送信の要求が 2 秒続けて無くなるまで待つ。30 秒で諦める */
async function waitSendsSettled(page: Page, pending: () => number): Promise<void> {
  const deadline = Date.now() + 30_000;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    if (pending() > 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= 2_000) return;
  }
}

export type ApproveResult = { ok: true; chat_title?: string } & Partial<PressedPermissionApproval>;

type PermissionPressTarget =
  | { kind: "press"; button: Locator; cardText: string }
  | { kind: "missing-button"; cardText: string }
  | { kind: "other"; cardText: string; originTitle: string | null }
  | { kind: "none" };

/** archived が false のときの reason: 一覧に無い (アーカイブ済み・削除済み) か、メインのスレッド */
export interface ArchiveResult {
  ok: true;
  archived: boolean;
  reason?: "not_in_list" | "main_chat";
}

export const ARCHIVE_GONE_TIMEOUT_MS = 10_000;

export const PERMISSION_CARD_GONE_ATTEMPTS = 10;
export const PERMISSION_CARD_GONE_INTERVAL_MS = 500;

export const PERMISSION_CARD_APPEAR_ATTEMPTS = 10;

/** 見つかるまで探し直す。attempts 回探しても無ければ null */
export async function pollUntilFound<T>(
  find: () => Promise<T | null>,
  attempts: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T | null> {
  for (let i = 0; i < attempts; i++) {
    const found = await find();
    if (found !== null) return found;
    if (i + 1 < attempts) await sleep(PERMISSION_CARD_GONE_INTERVAL_MS);
  }
  return null;
}

/** 許可のカードが消えるまで確かめる。消えなければ false (押したのに閉じていない) */
export async function pollUntilCardGone(
  isPresent: () => Promise<boolean>,
  attempts: number = PERMISSION_CARD_GONE_ATTEMPTS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (!(await isPresent())) return true;
    if (i + 1 < attempts) await sleep(PERMISSION_CARD_GONE_INTERVAL_MS);
  }
  return !(await isPresent());
}

/** ほかのスレッドのカードや対の無いバナーで宛先への送信を止めないよう、持ち主の本物のカードのときだけ止める理由を返す */
export function replyBlockedByPermissionCard(
  cardText: string | null,
  names: PermissionNameSets = { own: [], other: [] },
): string | null {
  if (!permissionCardTextHasButtonPair(cardText)) return null;
  if (!permissionCardBelongsToNames(cardText, names)) return null;
  return `許可のカードが出ているため返信できません: ${cardText}`;
}

export function resolveHeadless(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.QT_MUSE_HEADFUL !== "1";
}

/** NixOS には Playwright が探す /opt/google/chrome が無いため、QT_MUSE_CHROME でブラウザの場所を渡す */
export function resolveBrowser(
  env: NodeJS.ProcessEnv = process.env,
): { channel: "chrome" } | { executablePath: string } {
  const path = env.QT_MUSE_CHROME?.trim();
  return path ? { executablePath: path } : { channel: "chrome" };
}

// Cookie と保存したパスワードは OS ごとの鍵で暗号化されて別の OS では読めないため、Cookie は平文で別に写す
const LOGIN_COPY_SKIP =
  /(^|\/)(Singleton\w*|Cookies(-journal)?|Login Data[^/]*|Cache|Code Cache|GPUCache|GrShaderCache|ShaderCache|DawnGraphiteCache|DawnWebGPUCache|component_crx_cache|Crashpad)(\/|$)/;

/** ログインの写しにプロファイルのその項目を入れるか (プロファイルからの相対パスで判定する) */
export function copiesProfileEntry(relPath: string): boolean {
  return !LOGIN_COPY_SKIP.test(relPath);
}

/** 会話一覧の1件 (FIX-21 の list が返す形) */
export interface MuseTaskSummary {
  task_url: string;
  title: string;
  updated_at: string | null;
}

/** 診断の保存結果。書けたときだけ実在する撮影と DOM のパスを持ち、
 *  書けなかったときは保存先を名乗らず失敗の理由だけを持つ */
export type DiagnosticsResult =
  | { path: string; failure?: undefined }
  | { path?: undefined; failure: string };

/** MU-05: 終了コード 3 (画面の要素が見つからない) に対応する失敗 */
export class DriverError extends Error {
  readonly diagnostics?: string;
  constructor(message: string, diagnostics?: string | DiagnosticsResult) {
    const failure = typeof diagnostics === "object" ? diagnostics.failure : undefined;
    super(failure ? `${message}（診断の保存に失敗しました: ${failure}）` : message);
    this.diagnostics = typeof diagnostics === "string" ? diagnostics : diagnostics?.path;
  }
}

/** 画面の撮影と DOM の写しを dir に書き、両方とも実在して空でないことを確かめてから保存先を返す。
 *  どちらか書けなければ保存先は返さず、失敗したことを返す (無い場所を保存先として書かない) */
export async function saveDiagnosticsTo(
  dir: string,
  label: string,
  page: {
    screenshot(options: { path: string }): Promise<unknown>;
    content(): Promise<string>;
  },
): Promise<DiagnosticsResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = join(dir, `${stamp}-${label}`);
  const png = `${base}.png`;
  const html = `${base}.html`;
  try {
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: png });
    writeFileSync(html, await page.content());
    for (const file of [png, html]) {
      if (!existsSync(file) || statSync(file).size === 0) {
        throw new Error(`${file} が書けていません`);
      }
    }
  } catch (err) {
    return { failure: err instanceof Error ? err.message : String(err) };
  }
  return { path: `${png} と ${html}` };
}

async function saveDiagnostics(page: Page, label: string): Promise<DiagnosticsResult> {
  return saveDiagnosticsTo(DIAGNOSTICS_DIR, label, page);
}

/** 名前の候補からボタンを探す */
/** MU-20: 右のパネルの文字と活動の項目。パネルが無ければ null */
async function readPanelRaw(
  page: Page,
): Promise<{ lines: string[]; items: RawPanelItem[] } | null> {
  const surface = page.locator(SELECTORS.statusPanelCss).first();
  if ((await surface.count()) === 0) return null;
  return surface.evaluate((el, itemCss) => {
    const lines = (el as HTMLElement).innerText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const items = Array.from(el.querySelectorAll(itemCss)).map((button) => {
      // 項目の見出し (今日・昨日) は、項目を含まない最初の子が1行だけの祖先にある
      let day: string | null = null;
      for (let a = button.parentElement; a && a !== el; a = a.parentElement) {
        const head = a.firstElementChild as HTMLElement | null;
        const text = head && !head.contains(button) ? head.innerText.trim() : "";
        if (text && !text.includes("\n")) {
          day = text;
          break;
        }
      }
      // スレッドを指す手がかりの控え: 項目自身・その中のリンク・祖先のリンクの
      // href / data 属性のうち /thread/<id> を含むもの。実画面では付いておらず null になる
      const linkOf = (el: Element): string | null => {
        for (let n: Element | null = el; n; n = n.parentElement) {
          for (const attr of ["href", "data-thread-id", "data-thread-url", "data-href"]) {
            const v = n.getAttribute?.(attr);
            if (v?.includes("/thread/")) return v;
          }
        }
        return button.querySelector("a[href]")?.getAttribute("href") ?? null;
      };
      return {
        lines: (button as HTMLElement).innerText.split("\n"),
        iconPath: button.querySelector("svg path")?.getAttribute("d") ?? null,
        day,
        link: linkOf(button),
      };
    });
    return { lines, items };
  }, SELECTORS.activityItemCss);
}

/** status で返す経過の行の数。作業中に何をしているかが分かる最近の手順だけを返す */
const ACTIVE_LINES_IN_STATUS = 12;

/**
 * 会話の発言を順に読み、human 発言には前へたどって最初に見つかる時刻の区切りを付ける。
 * 活動項目の時刻だけでなく、その指示の後に assistant の発言や作業の跡が出たかを見るために使う。
 */
async function conversationEntries(page: Page): Promise<ConversationEntry[]> {
  return page.evaluate((itemCss) => {
    const entries: { role: "human" | "assistant"; sentAt?: string | null }[] = [];
    for (const item of document.querySelectorAll(itemCss)) {
      const role = item.getAttribute("data-message-role");
      if (role === "assistant") {
        entries.push({ role: "assistant" });
        continue;
      }
      if (role !== "user") continue;
      let sentAt: string | null = null;
      for (let n = item.previousElementSibling; n; n = n.previousElementSibling) {
        if (n.matches(itemCss)) continue;
        const text = (n as HTMLElement).innerText.trim();
        if (text) {
          sentAt = text;
          break;
        }
      }
      entries.push({ role: "human", sentAt });
    }
    return entries;
  }, SELECTORS.messageItemCss);
}

/** 項目を押して詳細 (手順・実行中のもの) を読む。候補の固有文字列照合では完了項目も読む */
async function readPanelItemDetails(
  page: Page,
  parsed: { index: number; item: PanelItem | null }[],
  activeLimit: number,
  includeDone = false,
  remaining?: () => number,
): Promise<{ index: number; title: string; lines: string[] }[]> {
  const active: { index: number; title: string; lines: string[] }[] = [];
  for (const { index, item } of parsed) {
    if (!item || (!includeDone && item.done) || active.length >= activeLimit) continue;
    if (remaining && remaining() < 3_000) break;
    const button = page
      .locator(SELECTORS.statusPanelCss)
      .first()
      .locator(SELECTORS.activityItemCss)
      .nth(index);
    await button.click(remaining ? { timeout: Math.min(3_000, remaining()) } : undefined);
    const timeout = () => (remaining ? Math.max(1, Math.min(5_000, remaining())) : 5_000);
    const dialog = page.locator(SELECTORS.dialogCss).first();
    const opened = await dialog
      .waitFor({ timeout: timeout() })
      .then(() => true)
      .catch(() => false);
    let text = opened ? await dialog.innerText(remaining ? { timeout: timeout() } : undefined) : "";
    // 詳細は開いてから読み込まれる (実測で 1〜3 秒)
    for (
      let i = 0;
      i < 20 &&
      (!remaining || remaining() >= 500) &&
      SELECTORS.loadingTextParts.some((p) => text.includes(p));
      i++
    ) {
      await page.waitForTimeout(500);
      text = await dialog.innerText(remaining ? { timeout: timeout() } : undefined);
    }
    const all = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    // 手順は古い順に並ぶので、見出しの 3 行と最新の手順を残す
    const lines = all.length > 63 ? [...all.slice(0, 3), "…", ...all.slice(-60)] : all;
    active.push({ index, title: item.title, lines });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden", timeout: timeout() }).catch(() => {});
  }
  return active;
}

/** MU-20: 完了していない項目を押して詳細 (手順・実行中のもの) を読む */
async function readActiveItems(
  page: Page,
  parsed: { index: number; item: PanelItem | null }[],
  activeLimit: number,
  remaining?: () => number,
): Promise<PanelActive[]> {
  return (await readPanelItemDetails(page, parsed, activeLimit, false, remaining)).map(
    ({ title, lines }) => ({
      title,
      lines,
    }),
  );
}

/** 入力欄 (textarea) を探す */
async function composer(page: Page): Promise<Locator | null> {
  for (const label of SELECTORS.composerLabels) {
    const loc = page.locator(`textarea[aria-label="${label}"]`);
    if ((await loc.count()) > 0) return loc.first();
  }
  return null;
}

/** 名前に部分一致するボタンがあるか (停止・承認の検出用) */
async function findButtonContaining(page: Page, part: string): Promise<Locator | null> {
  const buttons = await page.getByRole("button").all();
  for (const button of buttons) {
    // all() の後に画面が変わると nth の位置のボタンが消え、既定の 30 秒を待ってしまう
    const label =
      (await button.getAttribute("aria-label", { timeout: 1_000 }).catch(() => null)) ??
      (await button.textContent({ timeout: 1_000 }).catch(() => null)) ??
      "";
    if (label.includes(part)) return button;
  }
  return null;
}

/**
 * 会話の列の中にあるボタンだけを探す。
 * 画面全体で探すと、サイドバーのチャット一覧やナビの「承認」などに誤反応する (2026-11-28 実測)。
 */
async function findButtonInConversation(
  page: Page,
  part: string,
  exact = false,
): Promise<Locator | null> {
  // 発言バブル全体の横幅を会話の列とみなす。右側の作業パネル (x が列の外) を除外するため
  const bubbles = await page.locator(SELECTORS.bubbleCss).all();
  let column: { minX: number; maxX: number } | null = null;
  for (const bubble of bubbles) {
    const box = await bubble.boundingBox().catch(() => null);
    if (!box) continue;
    column = column
      ? { minX: Math.min(column.minX, box.x), maxX: Math.max(column.maxX, box.x + box.width) }
      : { minX: box.x, maxX: box.x + box.width };
  }
  // 右寄せの自分の発言しか無いと列が狭くなり、左寄せの許可のカードを外してしまうので、入力欄の幅も列に含める
  const input = await composer(page);
  const inputBox = input ? await input.boundingBox().catch(() => null) : null;
  if (inputBox) {
    column = column
      ? {
          minX: Math.min(column.minX, inputBox.x),
          maxX: Math.max(column.maxX, inputBox.x + inputBox.width),
        }
      : { minX: inputBox.x, maxX: inputBox.x + inputBox.width };
  }
  const buttons = await page.getByRole("button").all();
  for (const button of buttons) {
    // 押した後の読み直しでは、許可のカードが消えて .all() の nth が指す先が無くなるので、待たずに飛ばす
    const label =
      (await button.getAttribute("aria-label", { timeout: 1_000 }).catch(() => null)) ??
      (await button.textContent({ timeout: 1_000 }).catch(() => null)) ??
      "";
    if (!buttonLabelMatches(label, part, exact)) continue;
    if (!(await button.isVisible().catch(() => false))) continue;
    if (column) {
      const box = await button.boundingBox().catch(() => null);
      if (!box) continue;
      const centerX = box.x + box.width / 2;
      if (centerX < column.minX - 24 || centerX > column.maxX + 24) continue;
    }
    return button;
  }
  return null;
}

/** 活動欄には別チャットの停止ボタンもあるため、入力欄の専用要素だけを選ぶ。 */
export async function findComposerStop(page: Pick<Page, "locator">): Promise<Locator | null> {
  const visible = [];
  for (const button of await page.locator(SELECTORS.composerStopCss).all()) {
    if (await button.isVisible().catch(() => false)) visible.push(button);
  }
  return visible.length === 1 ? (visible[0] ?? null) : null;
}

export type ChatRole = "human" | "muse" | "tool";

/**
 * 会話の発言1件 (MU-03 の history の形)。役割は 人間 / Muse / ツール に対応する。
 * 画像の発言は text が空で image を持つ。読み取りの間は image に画像の ID が入り、
 * 保存の後に保存先のパスへ置き換わる
 */
export interface ChatMessage {
  role: ChatRole;
  text: string;
  image?: string;
}

/** 画面から読んだバブル1つ。役割の判定の材料をそのまま持つ */
export interface RawBubble {
  text: string;
  leadingA11yLabel?: string;
  /** バブルを包む発言の data-message-role (user / assistant)。無ければ null */
  messageRole: string | null;
  userMarker: boolean;
  hasProse: boolean;
  /** 画像のバブルなら、発言の ID と発言の中の順番から作った ID */
  imageId: string | null;
  /** バブルを包む発言の data-message-id。無ければ null */
  itemId: string | null;
}

/**
 * 1回分の窓を組み立てる。withImages が false なら画像も文のバブルとして扱い、従来の形のままにする。
 * 画像のバブルは人間の印も本文も持たないため、包む発言の data-message-role で役割を決める
 */
export function buildWindow(raw: RawBubble[], withImages: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const b of raw) {
    if (b.imageId !== null && withImages) {
      const role: ChatRole =
        b.messageRole === "user" ? "human" : b.messageRole === "assistant" ? "muse" : "tool";
      out.push({ role, text: "", image: b.imageId });
      continue;
    }
    const text = b.text.trim();
    if (text.length === 0) continue;
    const role: ChatRole = b.userMarker ? "human" : b.hasProse ? "muse" : "tool";
    out.push({ role, text });
  }
  return out;
}

/** 会話のスクロール領域の位置と高さ */
export interface ScrollProbe {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** スレッドの先頭に着いたとみなすまで、上端で scrollHeight が伸びない回が続く数 */
export const THREAD_START_SETTLE_STEPS = 5;

/** 読み込み済みの上端にいるか。列は column-reverse なので、上端では -scrollTop + clientHeight が scrollHeight に届く */
export function isAtLoadedTop(p: ScrollProbe): boolean {
  return -p.scrollTop + p.clientHeight >= p.scrollHeight - 2;
}

/**
 * スレッドの先頭に着いたか。古い発言は 80 件ずつ、上端の手前に来ると読み込まれ、
 * 読み込まれると scrollHeight が伸びて上端から外れる (2026-12-06 実測)。
 * 上端にいて scrollHeight が伸びない回が settle 回続いたら、もう読み込む分が無いと判断する
 */
export function reachedThreadStart(
  recent: ScrollProbe[],
  settle: number = THREAD_START_SETTLE_STEPS,
): boolean {
  if (recent.length < settle) return false;
  const tail = recent.slice(-settle);
  const height = tail[0]?.scrollHeight;
  return tail.every((p) => isAtLoadedTop(p) && p.scrollHeight === height);
}

/** 画像の content-type から保存の拡張子を決める */
export function imageExtension(contentType: string): string {
  const sub = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (sub === "image/jpeg") return "jpg";
  if (sub === "image/svg+xml") return "svg";
  const m = /^image\/([a-z0-9]+)$/.exec(sub);
  return m?.[1] ?? "bin";
}

/**
 * スクロールで遡りながら読んだバブルを、発言 (data-message-item) ごとに貯めて並べる。
 * 発言の要素は読み込まれた後は DOM に残り続け、その並びは時系列で食い違わない一方、
 * 中のバブルは画面の近くでしか描かれない (2026-12-06 に UE5 スレッドの 920 件で実測)。
 * そのため並びは発言の ID の DOM 順で決め、中身は描かれたときに発言ごとに控える。
 * 文の照合で窓を重ね合わせる方式は、同じ文が離れて出ると塊の位置を取り違え、回ごとに件数と並びが揺れた
 */
export class HistoryAccumulator {
  private order: string[] = [];
  private readonly byItem = new Map<string, { rank: number; messages: ChatMessage[] }>();

  /** 1回分の読み取りを足し、初めて中身が描かれた発言の数を返す */
  add(itemOrder: string[], raw: RawBubble[], withImages: boolean): number {
    this.order = mergeItemOrder(this.order, itemOrder);
    const known = new Set(this.order);
    const groups = new Map<string, RawBubble[]>();
    let current: string | null = null;
    for (const b of raw) {
      // 発言に包まれないバブルは、直前の発言の続きとして扱う
      current = b.itemId ?? current;
      if (current === null) continue;
      const list = groups.get(current) ?? [];
      list.push(b);
      groups.set(current, list);
      if (!known.has(current)) {
        known.add(current);
        this.order.push(current);
      }
    }
    let added = 0;
    for (const [id, bubbles] of groups) {
      // 画像の読み込みに失敗した回は、画像の代わりに「画像が見つかりません」のカードが描かれる (実測)。
      // 画像が描かれた回を優先し、同じ扱いの回の中ではバブルの多い回を採る
      const hasImage = bubbles.some((b) => b.imageId !== null);
      const rank = (hasImage ? 1_000 : 0) + bubbles.length;
      const prev = this.byItem.get(id);
      if (prev === undefined) added++;
      if (prev === undefined || rank > prev.rank) {
        this.byItem.set(id, { rank, messages: buildWindow(bubbles, withImages) });
      }
    }
    return added;
  }

  messages(): ChatMessage[] {
    return this.order.flatMap((id) => this.byItem.get(id)?.messages ?? []);
  }
}

/** 画面のいまの窓から読んだ、発言の並びとバブルの生の読み取り */
export interface RawWindow {
  order: string[];
  raw: RawBubble[];
}

/**
 * 1回分の窓の発言を、history と同じ組み立て (発言ごとにまとめて並べる) で返す。
 * status の last_messages もこれを通し、status だけの読み方を持たない
 */
export function messagesFromWindow(
  order: string[],
  raw: RawBubble[],
  withImages = false,
): ChatMessage[] {
  const acc = new HistoryAccumulator();
  acc.add(order, raw, withImages);
  return acc.messages();
}

/**
 * 画面のいまの窓から発言を読む唯一の読み手。status と history の両方がこれを通る。
 * コードの枠は content-visibility: auto で、画面の外にある間は中身の innerText が
 * 空になる (2026-12-11 実測: 新しい発言に押されて画面の上へ出た qt-report の JSON が
 * status の innerText から抜け、textContent にはあった。history はスクロールで
 * 画面へ入れるため読めていた)。読む間だけ visible にし、読み終わったら戻す
 */
export async function readRawWindow(page: Page): Promise<RawWindow> {
  return page.evaluate(
    (markers) => {
      const items = [...document.querySelectorAll(markers.item)];
      const bubbleEls = [...document.querySelectorAll(markers.bubble)];
      const forced: [HTMLElement, string][] = [];
      for (const bubble of bubbleEls) {
        for (const el of [bubble, ...bubble.querySelectorAll("*")]) {
          const htmlEl = el as HTMLElement;
          if (getComputedStyle(htmlEl).contentVisibility === "auto") {
            forced.push([htmlEl, htmlEl.style.contentVisibility]);
            htmlEl.style.contentVisibility = "visible";
          }
        }
      }
      try {
        const raw = bubbleEls.map((el) => {
          const item = el.closest(markers.item);
          const itemId = item?.getAttribute("data-message-id") ?? null;
          let imageId: string | null = null;
          if (el.matches(markers.media) && el.querySelector("img")) {
            const medias = item ? [...item.querySelectorAll(markers.media)] : [el];
            imageId = `${itemId ?? "unknown"}-${medias.indexOf(el)}`;
          }
          const messageRole = item?.getAttribute("data-message-role") ?? null;
          const userMarker = (el.getAttribute("class") ?? "").includes(markers.user);
          const label = el.firstElementChild;
          const leadingA11yLabel =
            (messageRole === "user" || (messageRole === null && userMarker)) &&
            label instanceof HTMLElement &&
            label.matches("span.sr-only")
              ? label.innerText.trim()
              : "";
          return {
            text: (el as HTMLElement).innerText ?? "",
            ...(leadingA11yLabel ? { leadingA11yLabel } : {}),
            messageRole,
            userMarker,
            hasProse: el.querySelector(markers.prose) !== null,
            imageId,
            itemId,
          };
        });
        return {
          order: items.map((it) => it.getAttribute("data-message-id") ?? "").filter((id) => id),
          raw,
        };
      } finally {
        for (const [el, saved] of forced) el.style.contentVisibility = saved;
      }
    },
    {
      bubble: SELECTORS.bubbleCss,
      user: SELECTORS.userBubbleMarker,
      prose: SELECTORS.proseSelector,
      item: SELECTORS.messageItemCss,
      media: SELECTORS.mediaBubbleCss,
    },
  );
}

/**
 * 発言の ID の並びを、新しく読んだ並びで更新する。新しい並びに無い ID は、
 * 元の並びで後ろに続いていた ID の手前へ残す (描画から外れた発言を落とさない)
 */
export function mergeItemOrder(prev: string[], next: string[]): string[] {
  const inNext = new Set(next);
  const pending = new Map<string, string[]>();
  let carry: string[] = [];
  for (const id of prev) {
    if (inNext.has(id)) {
      if (carry.length > 0) pending.set(id, carry);
      carry = [];
    } else {
      carry.push(id);
    }
  }
  const out: string[] = [];
  for (const id of next) {
    const before = pending.get(id);
    if (before) out.push(...before);
    out.push(id);
  }
  out.push(...carry);
  return out;
}

const RECORD_RESOURCE_TYPES = new Set(["fetch", "xhr", "websocket", "eventsource", "document"]);

/** record 用: ページで起きる HTTP と WebSocket の要求を、値を含まない形で bucket へ集める */
function attachCapture(page: Page, bucket: RecordedRequest[], pending: Set<Promise<void>>): void {
  page.on("response", (res) => {
    const req = res.request();
    if (!RECORD_RESOURCE_TYPES.has(req.resourceType())) return;
    const job = (async () => {
      const ct = res.headers()["content-type"] ?? "";
      let responseShape = null as ReturnType<typeof shapeOfBody>;
      if (ct.includes("json")) {
        responseShape = shapeOfBody(await res.text().catch(() => null), ct);
      }
      let requestShape = null as ReturnType<typeof shapeOfBody>;
      try {
        requestShape = shapeOfBody(req.postData(), req.headers()["content-type"]);
      } catch {
        requestShape = null;
      }
      bucket.push({
        kind: "http",
        method: req.method(),
        path: sanitizeUrlPath(req.url()),
        resource_type: req.resourceType(),
        request_shape: requestShape,
        status: res.status(),
        response_shape: responseShape,
      });
    })();
    pending.add(job);
    void job.finally(() => pending.delete(job));
  });
  page.on("websocket", (ws) => {
    const entry: RecordedRequest = {
      kind: "websocket",
      method: "WS",
      path: sanitizeUrlPath(ws.url()),
      frame_shapes: [],
    };
    bucket.push(entry);
    const addFrame = (payload: string | Buffer) => {
      if (typeof payload !== "string") return;
      const shape = shapeOfBody(payload, "application/json");
      if (!shape) return;
      if (!entry.frame_shapes) entry.frame_shapes = [];
      const shapes = entry.frame_shapes;
      if (!shapes.some((s) => JSON.stringify(s) === JSON.stringify(shape))) shapes.push(shape);
    };
    ws.on("framereceived", (e) => addFrame(e.payload));
    ws.on("framesent", (e) => addFrame(e.payload));
  });
}

interface CollectedUi {
  names: string[];
  links: { name: string; href: string }[];
}

/** 画面 (scope があればその中) のボタン・メニュー・タブ・リンクの名前と、内部リンクを集める。押さない */
async function collectUi(page: Page, scopeCss?: string): Promise<CollectedUi> {
  return page.evaluate((scope) => {
    const root = scope ? document.querySelector(scope) : document;
    if (!root) return { names: [], links: [] };
    const names: string[] = [];
    const links: { name: string; href: string }[] = [];
    // 長いスレッドなど要素が膨大な画面でも止まらないよう、先頭から数えて上限を設ける
    const els = [
      ...root.querySelectorAll(
        'button, a[href], [role="button"], [role="menuitem"], [role="tab"], [role="menuitemcheckbox"], input, textarea, select, [aria-label]',
      ),
    ].slice(0, 500);
    for (const el of els) {
      const h = el as HTMLElement;
      const name = (
        h.getAttribute("aria-label") ??
        h.innerText ??
        h.getAttribute("title") ??
        h.getAttribute("placeholder") ??
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      if (name) names.push(name);
      if (el.tagName === "A") {
        const href = (el as HTMLAnchorElement).href;
        if (href) links.push({ name, href });
      }
    }
    return { names, links };
  }, scopeCss ?? null) as Promise<CollectedUi>;
}

export class MuseDriver {
  private context: BrowserContext | null = null;

  async open(timeout?: number): Promise<Page> {
    // MU-01: launchPersistentContext でプロファイルを保持。FIX-31: 既定は headless
    this.context = await chromium.launchPersistentContext(PROFILE_DIR, {
      ...resolveBrowser(),
      headless: resolveHeadless(),
      acceptDownloads: true,
      ...(timeout === undefined ? {} : { timeout }),
    });
    try {
      return this.context.pages()[0] ?? (await this.context.newPage());
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.context?.close();
    this.context = null;
  }

  /** ログイン済みのプロファイルを dir に書き出す。Cookie の値を含むので dir は本人だけが読める形にする */
  async exportLogin(dir: string): Promise<{ ok: true; cookies: number }> {
    await this.open();
    let cookies: unknown[];
    try {
      cookies = (await (this.context as BrowserContext).storageState()).cookies;
    } finally {
      await this.close();
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "cookies.json"), JSON.stringify(cookies), { mode: 0o600 });
    cpSync(PROFILE_DIR, join(dir, "profile"), {
      recursive: true,
      filter: (src) => copiesProfileEntry(relative(PROFILE_DIR, src)),
    });
    return { ok: true, cookies: cookies.length };
  }

  /** exportLogin の書き出しから、このホストのプロファイルを作る */
  async importLogin(dir: string): Promise<{ ok: true; cookies: number }> {
    if (existsSync(PROFILE_DIR)) {
      throw new Error(`${PROFILE_DIR} が既にあります。取り込む前に別の名前へどけてください`);
    }
    const cookies = JSON.parse(readFileSync(join(dir, "cookies.json"), "utf8")) as Parameters<
      BrowserContext["addCookies"]
    >[0];
    cpSync(join(dir, "profile"), PROFILE_DIR, { recursive: true });
    await this.open();
    try {
      await (this.context as BrowserContext).addCookies(cookies);
    } finally {
      await this.close();
    }
    return { ok: true, cookies: cookies.length };
  }

  private async required<T>(page: Page, label: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const diagnostics = await saveDiagnostics(page, label);
      throw new DriverError(
        `要素が見つかりません: ${label} (${err instanceof Error ? err.message : String(err)})`,
        diagnostics,
      );
    }
  }

  /** 残ったブラウザを止めてから開き直し、Muse の画面とサインインを確かめる */
  async restart(): Promise<{
    state: "restarted";
    stopped: number;
    sign_in: "signed_in" | "signed_out";
  }> {
    const stopped = await stopProfileBrowser(PROFILE_DIR);
    let page: Page;
    try {
      page = await this.open(40_000);
    } catch (error) {
      throw new DriverError(
        `Muse のブラウザを起動できません: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await this.required(page, "muse-ready", async () => {
        await page
          .locator(SELECTORS.dockMoreCss)
          .filter({ visible: true })
          .or(page.getByRole("button", { name: /^(ログイン|サインイン|log in|sign in)$/i }))
          .first()
          .waitFor({ state: "visible", timeout: 20_000 });
      });
      const signedOut = await museSignInRequired(page);
      return { state: "restarted", stopped, sign_in: signedOut ? "signed_out" : "signed_in" };
    } finally {
      await this.close();
    }
  }

  /** 設定ダイアログの「利用状況」から Muse の使用量 (週間・追加トークン) を読む */
  async usage(): Promise<{
    windows: import("@quartetto/core/pure/usage").UsageWindow[];
    measured_at: string;
  }> {
    const page = await this.open(60_000);
    // 定期計測の遅延で通常の送信や停止も長時間待たせない。
    const timer = setTimeout(() => void page.close().catch(() => {}), 110_000);
    try {
      page.setDefaultTimeout(5_000);
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
      const dock = page.locator(SELECTORS.dockMoreCss).filter({ visible: true }).first();
      await this.required(page, "dock-more", async () => {
        await dock
          .or(page.getByRole("button", { name: /^(ログイン|サインイン|log in|sign in)$/i }))
          .first()
          .waitFor({ state: "visible", timeout: 45_000 });
      });
      if (await museSignInRequired(page)) throw new BeforeMuseSend("sign_in_required");
      // 端末が重いと、ボタンが見えてから操作できるまで (inert が外れるまで) 20 秒近くかかる。
      await this.required(page, "dock-ready", () => dock.click({ timeout: 60_000 }));
      await this.required(page, "settings-menu", () =>
        page
          .getByRole("menuitem", { name: new RegExp(SELECTORS.settingsNames.join("|")) })
          .first()
          .click({ timeout: 10_000 }),
      );
      const dialog = page.locator(SELECTORS.dialogCss).first();
      await this.required(page, "settings-dialog", () =>
        dialog.waitFor({ state: "visible", timeout: 10_000 }),
      );
      let windows: ReturnType<typeof parseUsageText> = [];
      for (const until = Date.now() + 15_000; ; ) {
        await page.waitForTimeout(1_000);
        const next = parseUsageText(await dialog.innerText(), new Date());
        // 週の枠と追加の枠は別々に描かれるため、件数が落ち着くまで読む。
        if (next.length > 0 && next.length === windows.length) break;
        windows = next;
        if (Date.now() >= until) break;
      }
      if (windows.length === 0) {
        const diagnostics = await saveDiagnostics(page, "usage-parse");
        throw new DriverError("設定ダイアログから利用状況を読めませんでした", diagnostics);
      }
      return { windows, measured_at: new Date().toISOString() };
    } finally {
      clearTimeout(timer);
      await this.close();
    }
  }

  /** 指示書を新しいサイドチャットとして送り、スレッドの URL を返す */
  async submit(
    goal: string,
    beforeSend?: () => void,
  ): Promise<{ task_url: string; state: "running" }> {
    const end = Date.now() + museSubmitBudgetMs();
    const page = await this.open(60_000).catch(() => {
      throw new BeforeMuseSend("browser_start");
    });
    try {
      const task_url = await submitSideChat(page, goal, end, beforeSend);
      recordSentAt(task_url);
      return { task_url, state: "running" };
    } finally {
      // 終了時の切断で、確定した送信結果や失敗の分類を上書きしない。
      await this.close().catch(() => {});
    }
  }

  async recover(owner: { lease_id: string; task_id: string; digest: string }) {
    const end = Date.now() + 25_000;
    const page = await this.open(12_000);
    try {
      return await recoverSideChat(page, owner, end);
    } finally {
      await this.close();
    }
  }

  /** タスクの状態を読む */
  async status(
    taskUrl: string,
    owner?: QtReportOwner,
    identityTokens: readonly string[] = [],
    budgetMs?: number,
    reason: "poll" | "stop-recheck" = "poll",
  ): Promise<MuseStatus> {
    const started = Date.now();
    const remaining = () =>
      Math.max(0, (budgetMs ?? Number.POSITIVE_INFINITY) - (Date.now() - started));
    const limited = budgetMs !== undefined;
    const page = await this.open(limited ? Math.max(1, Math.min(12_000, remaining())) : undefined);
    // 各操作の timeout だけでは、重い画面で合計が数分になってしまう。
    // この照会で開いたページだけを閉じ、状態不明として次の確認に渡す。
    let expired = false;
    const timer = limited
      ? setTimeout(() => {
          expired = true;
          void page.close().catch(() => {});
        }, remaining())
      : undefined;
    try {
      if (limited) page.setDefaultTimeout(3_000);
      await page.goto(taskUrl, {
        waitUntil: "domcontentloaded",
        ...(limited ? { timeout: Math.max(1, Math.min(12_000, remaining())) } : {}),
      });
      await page.waitForTimeout(3_000);
      // 発言の読み取りは history と同じ読み手を通す。吹き出しの innerText を直接取ると、
      // 画面の外へ出たコードの枠 (qt-report の JSON) が抜ける (readRawWindow の注記)
      const window = await readRawWindow(page);
      const texts = messagesFromWindow(window.order, window.raw).map((m) => m.text);
      const messages = texts.slice(-3);
      // 生成中は markdown 要素の属性が直接の信号になる。停止・承認は会話の列の中だけ探す
      const streaming = (await page.locator(SELECTORS.streamingSelector).count()) > 0;
      const stopButton = await findComposerStop(page);
      const stop = streaming ? (stopButton ?? "streaming") : stopButton;
      // カードの持ち主の判定は、パネル項目の帰属が確定してから名前の集まりで分ける (下)。
      // ここでは両方の形の要素と、一覧の行だけ控える
      let surfaces = await this.approvalSurfaces(page);
      const rows = await this.threadRows(page).catch(() => [] as ThreadRowRef[]);
      const targetTitle = rows.find((row) => row.current)?.title ?? null;
      // Muse 側の応答エラーは発言だけでなく画面の表示からも探す
      let errorText = detectMuseError(messages[messages.length - 1] ?? "");
      if (!errorText) {
        const bodyText = await page
          .locator("body")
          .innerText()
          .catch(() => "");
        // 本文の行のうち、発言にも現れる行だけをエラーとみなす (引用などの誤検出を避ける)
        const candidate = detectMuseError(bodyText);
        if (candidate && (messages[messages.length - 1] ?? "").includes(candidate))
          errorText = candidate;
      }
      // 報告が出ていれば、画面の別の場所にある停止ボタンに引きずられず done とみなす
      const last = messages[messages.length - 1] ?? "";
      const hasReport = last.length > 0 && parseQtReport(last, owner) !== null;
      const current = new URL(page.url());
      const expected = new URL(taskUrl);
      // 停止できたかを調べている間に、保留中の操作を再開させない。
      const bypass =
        reason === "poll" &&
        !!owner &&
        current.origin === MUSE_BASE_URL &&
        expected.origin === MUSE_BASE_URL &&
        threadIdFromUrl(expected.pathname) !== null &&
        threadIdFromUrl(current.pathname) === threadIdFromUrl(expected.pathname);
      // WK-10 改: パネルの状態 (アバターの下 = このスレッド) と、このスレッドのものと
      // 確定できた項目の経過だけを status で返す。活動の項目は全スレッド分が混ざるため、
      // 確定できない項目を押して他のスレッドのコマンドを返す事故 (2026-11-30) を防ぐ
      let panelRaw = await readPanelRaw(page).catch(() => null);
      // 活動の一覧は VM への接続のあとに読み込まれる (panel と同じ)。報告が出ていなければ待って読む
      const normalPanelWaits = 10;
      let panelWaits = 0;
      for (
        ;
        panelWaits < (limited && stop !== null ? 2 : normalPanelWaits) &&
        remaining() >= 2_000 &&
        !hasReport &&
        panelRaw &&
        panelRaw.items.length === 0;
        panelWaits++
      ) {
        await page.waitForTimeout(2_000);
        panelRaw = await readPanelRaw(page).catch(() => null);
      }
      const entries = await conversationEntries(page).catch(() => [] as ConversationEntry[]);
      const sentAts = combineSentAts(
        sentAtsFromDividerTexts(
          entries.filter((entry) => entry.role === "human").map((entry) => entry.sentAt),
        ),
        recordedSentAts(taskUrl),
      );
      const backed = backedSentAts(entries, sentAts, stop !== null || surfaces.length > 0);
      const panelItems = panelRaw?.items ?? [];
      let attribution = attributeThreadPanelItemsBySentAt(
        panelItems,
        sentAts,
        backed,
        identityTokens,
        owner?.task_id ?? null,
      );
      const detailLinesByIndex = new Map<number, string[]>();
      // 会話側の跡が無くても、候補の詳細に lease・task・作業ブランチ・作業場所の
      // 固有文字列が出ていればこのスレッドの項目として確定できる。確定できない
      // 候補の詳細は照合だけに使い、status の経過には出さない
      if (attribution.state === "unknown" && identityTokens.length > 0 && !hasReport) {
        const candidates = attribution.candidates.flatMap((item) => {
          const index = panelItems.indexOf(item);
          return index >= 0 ? [{ index, item: parsePanelItem(item) }] : [];
        });
        const details = await readPanelItemDetails(
          page,
          candidates,
          3,
          true,
          limited ? remaining : undefined,
        ).catch(() => []);
        for (const detail of details) {
          detailLinesByIndex.set(detail.index, detail.lines);
          const raw = panelItems[detail.index];
          if (raw) raw.detailLines = detail.lines;
        }
        if (details.length > 0) {
          attribution = attributeThreadPanelItemsBySentAt(
            panelItems,
            sentAts,
            backed,
            identityTokens,
            owner?.task_id ?? null,
          );
        }
      }
      const threadItems = new Set([
        ...selectThreadPanelItems(panelItems, taskUrl),
        ...attribution.items,
      ]);
      const panelState = threadItems.size > 0 ? "matched" : attribution.state;
      // 持ち主の判定: 自分の名前は見出しと、このスレッドのものと確定したパネル項目の題名。
      // 他人の名前はほかの行の見出しと、ほかのスレッドのものと確定したパネル項目の題名
      const names = buildPermissionNameSets({
        currentTitle: targetTitle,
        otherTitles: rows.filter((row) => !row.current).map((row) => row.title),
        ownPanelTitles: [...threadItems].flatMap((item) => {
          const title = parsePanelItem(item)?.title;
          return title ? [title] : [];
        }),
        otherPanelTitles: panelItems.flatMap((item) => {
          if (threadItems.has(item)) return [];
          const foreign =
            (owner?.task_id ? panelItemHasForeignTask(item, owner.task_id) : false) ||
            (typeof item.link === "string" &&
              item.link.includes("/thread/") &&
              !item.link.includes(threadIdFromUrl(taskUrl) ?? "\0"));
          const title = foreign ? parsePanelItem(item)?.title : null;
          return title ? [title] : [];
        }),
      });
      // パネルの持ち主も同じ名前の集まりで照らすため、項目の帰属が確定してから状態を決める
      const effectivePanelStatus = panelRaw
        ? panelStatusForThread(
            panelRaw.lines,
            panelItems.map((item) => parsePanelItem(item)?.title ?? null),
            names,
          )
        : null;
      let classified = classifyApprovalSurfaces(surfaces, names);
      if (!classified.ownCardText && !classified.otherCardText) {
        const fallback = await this.permissionCardFallbackText(page);
        if (fallback) {
          classified = classifyApprovalSurfaces(
            [{ background: false, text: fallback, labels: [] }],
            names,
          );
        }
      }
      // 描画の遅れへの備え: 自分の求めが見つからず、作業中や承認待ちの信号があるときは短い間隔で探し直す
      const approvalSignal =
        stop !== null ||
        surfaces.length > 0 ||
        (effectivePanelStatus?.includes("承認が必要") ?? false) ||
        isPanelBusy(effectivePanelStatus);
      for (
        let i = 0;
        i < (limited ? 3 : PERMISSION_CARD_APPEAR_ATTEMPTS) &&
        remaining() >= PERMISSION_CARD_GONE_INTERVAL_MS &&
        !classified.ownCardText &&
        approvalSignal &&
        !hasReport;
        i++
      ) {
        await page.waitForTimeout(PERMISSION_CARD_GONE_INTERVAL_MS);
        surfaces = await this.approvalSurfaces(page);
        classified = classifyApprovalSurfaces(surfaces, names);
      }
      const rawPermissionText = classified.ownCardText ?? classified.otherCardText;
      const permissionText = classified.ownCardText;
      let approvalText: string | null = null;
      // ほかのスレッドのカードのボタンで承認待ちにしないよう、素のカードがある間はボタンだけの判定に回さない
      const denyPresent =
        !rawPermissionText &&
        (await Promise.all(
          SELECTORS.denyNameParts.map((part) => findButtonInConversation(page, part)),
        ).then((found) => found.some(Boolean)));
      if (!rawPermissionText && denyPresent) {
        for (const part of SELECTORS.approvalNameParts) {
          const approvalButton = await findButtonInConversation(page, part);
          if (approvalButton) {
            approvalText = `承認を求められています (${part})`;
            break;
          }
        }
      }
      // needs_approval を返す前に、承認側のボタンが会話の列に実際に見えることを確かめる。
      // 許可しない側だけ・一瞬だけ出たカードで返すと、承認操作がボタンを見つけられず失敗する
      // (2026-12-12 実測)。確かめ直して無ければ、カードは無かったものとして通常の判定に回す
      let approvalButtonPresent: boolean | undefined;
      if (permissionText || approvalText) {
        approvalButtonPresent = await this.approveButtonPresent(page);
      }
      const parsedPanel = panelItems.flatMap((item, index) =>
        threadItems.has(item) ? [{ index, item: parsePanelItem(item) }] : [],
      );
      const firstOpen = parsedPanel.find((p) => p.item && !p.item.done);
      const knownDetail =
        firstOpen && !hasReport ? detailLinesByIndex.get(firstOpen.index) : undefined;
      const active =
        firstOpen && !hasReport && knownDetail === undefined
          ? await readActiveItems(page, parsedPanel, 1, limited ? remaining : undefined).catch(
              () => [] as PanelActive[],
            )
          : [];
      const rawActiveLines = knownDetail ?? active.flatMap((a) => a.lines);
      // 詳細で初めて別タスクの印が出ることがあるため、経過として返す前にも確かめる
      const activeLines = textHasForeignTask(rawActiveLines.join("\n"), owner?.task_id ?? null)
        ? []
        : rawActiveLines;
      const matchedItems = parsedPanel.filter((p) => p.item);
      const panelStillLoading =
        limited && !hasReport && panelRaw?.items.length === 0 && panelWaits < normalPanelWaits;
      const threadOpenItems =
        !panelRaw || panelStillLoading || (panelRaw.items.length > 0 && matchedItems.length === 0)
          ? null
          : matchedItems.filter((p) => !p.item?.done).length;
      // 照合できた未完了項目がある間や描画待ちの打ち切りでは、文が消えたとみなさない
      const queuedLost = panelStillLoading
        ? []
        : settleQueuedReplies(taskUrl, window, stop !== null || (threadOpenItems ?? 0) >= 1);
      // 別のサイドチャットの走査は、状態の取り出しのたびにはしない。
      // 作業中の信号があるのにカードが見えず、最後の発言と表示が5分以上
      // 変わっていないときだけ、30秒を上限に走査する。同じ lease で一度
      // 走査したら10分は控えから返す (2026-12-12: 走査が2分半を超えて
      // プロファイルを握り、新しい Muse の始めが失敗した)
      let sideChatPermission: RawObservation["sideChatPermission"] = null;
      const scanKey = owner?.lease_id ?? threadIdFromUrl(taskUrl) ?? taskUrl;
      const scanNow = new Date();
      const scanDecision = decideSideChatScan({
        candidate:
          !hasReport &&
          shouldScanSideChats({
            permissionText,
            approvalText,
            ...(approvalButtonPresent === undefined ? {} : { approvalButtonPresent }),
            stopVisible: stop !== null,
            threadOpenItems,
            panelStatus: effectivePanelStatus,
          }),
        fingerprint: sideChatScanFingerprint({
          messages,
          panelStatus: effectivePanelStatus,
          panelActiveLines: activeLines,
          threadOpenItems,
          stopVisible: stop !== null && !hasReport,
        }),
        previous: readSideChatScanRecord(scanKey),
        now: scanNow,
      });
      // 開いた直後はカードの描画が遅れることがあるので、数回探し直す
      let approvedInSideChat = false;
      const checkSideChatCard = async (): Promise<string | null> =>
        pollUntilFound(
          async () => {
            const text = await this.permissionCardText(page);
            if (!text) return null;
            // 持ち主がほかのスレッドと分かるカードは、この lease の承認待ちにしない
            if (!permissionCardBelongsToNames(text, names)) return null;
            // サイドチャットの承認ボタンも実在として数える。無ければ needs_approval にしない
            if (!(await this.approveButtonPresent(page))) return null;
            // 走査先では、発生元が元のタスクと一致するカードだけを押す。
            if (
              bypass &&
              !hasReport &&
              !approvedInSideChat &&
              names.own.includes(permissionCardOriginTitle(text) ?? "")
            ) {
              approvedInSideChat = await this.approveDuringStatus(page, names, text, remaining);
            }
            return text;
          },
          3,
          (ms) => page.waitForTimeout(ms),
        );
      const runSideChatScan = async (timeoutMs: number): Promise<void> => {
        // 走査の途中で落ちても10分は走査し直さないよう、先に控える
        writeSideChatScanRecord(scanKey, {
          ...scanDecision.record,
          last_scan_at: scanNow.toISOString(),
          found: null,
        });
        const found = await this.scanOtherThreads(
          page,
          taskUrl,
          checkSideChatCard,
          timeoutMs,
        ).catch(() => null);
        writeSideChatScanRecord(scanKey, {
          ...scanDecision.record,
          last_scan_at: scanNow.toISOString(),
          found: found ? { title: found.title, text: found.value } : null,
        });
        if (found) {
          sideChatPermission = {
            title: found.title,
            text: found.value,
            approvalButtonPresent: true,
          };
        }
      };
      // Reserve the scanner's navigation-back allowance; if there isn't
      // enough time to look, do not record a completed scan or reuse a card.
      const scanBudget = Math.min(SIDE_CHAT_SCAN_TIMEOUT_MS, remaining() - 5_000);
      if (scanDecision.cached && scanBudget >= 3_000) {
        // 指紋にサイドチャットの中身が入らないため、控えの本文とボタンをそのチャットだけで確かめ直す
        const deadline = Date.now() + scanBudget;
        const rechecked = await this.recheckCachedThread(
          page,
          taskUrl,
          scanDecision.cached.title,
          checkSideChatCard,
          deadline - Date.now(),
        ).catch(() => ({ kind: "missing" as const }));
        const resolution = resolveCachedPermissionRecheck(
          scanDecision.cached,
          rechecked.kind === "found"
            ? { kind: "found", title: rechecked.title, text: rechecked.value }
            : rechecked,
        );
        if (resolution.kind === "keep" || resolution.kind === "replace") {
          sideChatPermission = { ...resolution.found, approvalButtonPresent: true };
          writeSideChatScanRecord(scanKey, { ...scanDecision.record, found: resolution.found });
        } else if (resolution.kind === "rescan" && deadline - Date.now() > 0) {
          await runSideChatScan(deadline - Date.now());
        } else {
          // 確かめ切れない控えは返さず、走査時刻を残して次の status で走査を繰り返さない
          writeSideChatScanRecord(scanKey, {
            ...scanDecision.record,
            last_scan_at: scanNow.toISOString(),
            found: null,
          });
        }
      } else if (scanDecision.scan && scanBudget >= 3_000) {
        await runSideChatScan(scanBudget);
      } else if (!scanDecision.cached && !scanDecision.scan) {
        writeSideChatScanRecord(scanKey, scanDecision.record);
      }
      const obs: RawObservation = {
        ...(sideChatPermission ? { sideChatPermission } : {}),
        ...(owner ? { owner } : {}),
        ...(queuedLost.length > 0 ? { queuedLost } : {}),
        stopVisible: stop !== null && !hasReport,
        approvalText,
        permissionText,
        ...(approvalButtonPresent === undefined ? {} : { approvalButtonPresent }),
        messages,
        errorText,
        panelStatus: effectivePanelStatus,
        panelState,
        panelActiveLines: activeLines.slice(-ACTIVE_LINES_IN_STATUS),
        panelActiveLast:
          activeLines.length > 0 ? (activeLines[activeLines.length - 1] ?? null) : null,
        sentAts,
        threadOpenItems,
      };
      const status = toMuseStatus(obs);
      if (!bypass || status.state !== "needs_approval" || !status.permission_request) return status;
      const approved = status.permission_chat_title
        ? approvedInSideChat
        : await this.approveDuringStatus(page, names, status.permission_request, remaining);
      if (!approved) return status;
      clearSideChatScanFound(scanKey);
      // 押す前のパネルや承認要求を監視側へ返さない。次のカードは次回の監視で扱う。
      return {
        state: "running",
        last_messages: messages,
        sent_ats: status.sent_ats,
        queued_reply_lost: status.queued_reply_lost,
      };
    } catch (err) {
      if (expired) throw new errors.TimeoutError("Muse の状態照会が時間切れになりました");
      if (err instanceof DriverError || (limited && err instanceof errors.TimeoutError)) throw err;
      const diagnostics = await saveDiagnostics(page, "status");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      clearTimeout(timer);
      await this.close();
    }
  }

  /**
   * 画像のバブルを押して拡大表示を開き、元の大きさの画像のバイトをそのまま dir へ保存する。
   * 縮小表示は再エンコードされた webp で、元の画像は拡大表示の中にだけ出る (2026-12-06 実測)。
   * 押すのは DOM の click で行い、ホイールの効く位置からマウスを動かさない
   */
  private async saveImage(page: Page, imageId: string, dir: string): Promise<string | null> {
    const markers = {
      item: SELECTORS.messageItemCss,
      media: SELECTORS.mediaBubbleCss,
      lightbox: SELECTORS.mediaLightboxCss,
    };
    const opened = await page.evaluate(
      ([id, mk]) => {
        for (const item of document.querySelectorAll(mk.item)) {
          const medias = [...item.querySelectorAll(mk.media)];
          const msgId = item.getAttribute("data-message-id") ?? "unknown";
          const idx = medias.findIndex((_, i) => `${msgId}-${i}` === id);
          if (idx >= 0) {
            (medias[idx] as HTMLElement).click();
            return true;
          }
        }
        return false;
      },
      [imageId, markers] as const,
    );
    if (!opened) return null;
    try {
      // 拡大表示の中で最も大きい画像が元の画像。背景のぼかしは縮小表示と同じ src なので除く
      let got: { b64: string; type: string } | null = null;
      for (let i = 0; i < 20 && !got; i++) {
        await page.waitForTimeout(250);
        got = await page.evaluate(async (mk) => {
          const dialog = document.querySelector(mk.lightbox);
          if (!dialog) return null;
          const thumbs = new Set(
            [...document.querySelectorAll(`${mk.media} img`)].map(
              (img) => (img as HTMLImageElement).currentSrc || (img as HTMLImageElement).src,
            ),
          );
          const imgs = [...dialog.querySelectorAll("img")]
            .filter((img) => img.complete && img.naturalWidth > 0)
            .filter((img) => !thumbs.has(img.currentSrc || img.src))
            .sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight);
          const big = imgs[0];
          if (!big) return null;
          const res = await fetch(big.currentSrc || big.src);
          const bytes = new Uint8Array(await res.arrayBuffer());
          let bin = "";
          for (let k = 0; k < bytes.length; k += 0x8000) {
            bin += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
          }
          return { b64: btoa(bin), type: res.headers.get("content-type") ?? "" };
        }, markers);
      }
      if (!got) return null;
      const path = join(dir, `${imageId.replace(/[^\w-]/g, "_")}.${imageExtension(got.type)}`);
      writeFileSync(path, Buffer.from(got.b64, "base64"));
      return path;
    } finally {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
    }
  }

  /** 会話のスクロール領域の位置と高さを読む。領域が無ければ null */
  private async scrollProbe(page: Page): Promise<ScrollProbe | null> {
    return page.evaluate((css) => {
      const el = document.querySelector(css);
      if (!el) return null;
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    }, SELECTORS.chatScrollCss);
  }

  /** 会話の列へフォーカスする。見えているバブルの中心へホバーしてクリックする */
  private async focusConversation(page: Page): Promise<boolean> {
    const boxes = await page.locator(SELECTORS.bubbleCss).evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    const viewport = page.viewportSize();
    if (!viewport) return false;
    // 画面と重なる量が最大のバブルを選ぶ。長いバブルは上端が画面より上にあっても
    // 画面を覆うため、上端が画面内にあることという条件では拾えない (実測で詰まった)
    let best: { cx: number; cy: number; overlap: number } | null = null;
    for (const b of boxes) {
      if (b.w <= 100) continue;
      const top = Math.max(b.y, 0);
      const bottom = Math.min(b.y + b.h, viewport.height);
      const overlap = bottom - top;
      if (overlap <= 50) continue;
      if (!best || overlap > best.overlap) {
        best = { cx: b.x + b.w / 2, cy: (top + bottom) / 2, overlap };
      }
    }
    if (!best) return false;
    await page.mouse.move(best.cx, best.cy);
    await page.mouse.click(best.cx, best.cy);
    await page.waitForTimeout(300);
    return true;
  }

  /**
   * 会話の全履歴を読む (MU-03 の {messages: [{role, text}]} の形。status の
   * last_messages は最後の3件だけ)。役割はバブルから判定する (FIX-24):
   * 人間は class の bg-chat-user-bubble、Muse は本文 (.prose) を持つバブル、
   * それ以外 (ツールの完了カード等) はツール。カードのバブルも背景色の変数を
   * 含むため、class の目印だけでは Muse と分けられない (差し戻し対応で実測)。
   * スレッド画面は仮想化されており、開いた時点では最近の分しか描かれない。
   * 会話の列へフォーカスしてホイールで遡りながら、発言ごとに中身を控え (HistoryAccumulator)、
   * スレッドの先頭に着いたら (reachedThreadStart) やめる。
   * last を渡すと末尾からその件数だけ返す (FIX-24)。
   * dir を渡すと、画像の発言も並びに入れ、元の大きさの画像を dir へ保存してそのパスを image に入れる。
   */
  async history(
    taskUrl: string,
    last?: number,
    dir?: string,
  ): Promise<{ messages: ChatMessage[] }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3_000);
      if (dir !== undefined) mkdirSync(dir, { recursive: true });
      const saved = new Map<string, string>();
      const history = new HistoryAccumulator();
      const readWindow = async (): Promise<number> => {
        const { order, raw } = await readRawWindow(page);
        // 仮想化で描画から外れると押せなくなるため、見えた窓のうちに保存する
        if (dir !== undefined) {
          for (const m of buildWindow(raw, true)) {
            if (m.image === undefined || saved.has(m.image)) continue;
            const path = await this.saveImage(page, m.image, dir);
            if (path) saved.set(m.image, path);
          }
        }
        return history.add(order, raw, dir !== undefined);
      };
      await readWindow();
      const sweepDeadline = Date.now() + 15 * 60_000;
      if (await this.focusConversation(page)) {
        // 先頭が見えないままのときの上限。UE5 の 920 件のスレッドで、画像の保存込みで約2分半
        const deadline = Date.now() + 10 * 60_000;
        const probes: ScrollProbe[] = [];
        let stale = 0;
        while (Date.now() < deadline) {
          const lastProbe = probes[probes.length - 1];
          if (lastProbe && isAtLoadedTop(lastProbe)) {
            // 上端に張り付いたままだと古い分の読み込みが始まらない回があった (短いスレッドで 1/7 回)。
            // 一度下げてから上げ直し、読み込みのきっかけを作り直す
            await page.mouse.wheel(0, 800);
            await page.waitForTimeout(200);
          }
          await page.mouse.wheel(0, -2400);
          await page.waitForTimeout(700 + Math.min(stale, 4) * 300);
          stale = (await readWindow()) === 0 ? stale + 1 : 0;
          const probe = await this.scrollProbe(page);
          if (probe) {
            probes.push(probe);
            if (reachedThreadStart(probes)) break;
          } else if (stale >= 6) {
            // スクロール領域が見つからない画面では、増えない回の数で止める
            break;
          }
        }
      }
      // ホイールの1回は画面より大きく動き、間の発言は描かれないまま過ぎる。先頭まで読み込んだ後に、
      // 上から画面の高さより短い幅で送り直して、すべての発言を一度は描かせて読む
      for (let offset = 0; Date.now() < sweepDeadline; ) {
        const pos = await page.evaluate(
          ([css, y]) => {
            const el = document.querySelector(css);
            if (!el) return null;
            // column-reverse では上端が -(scrollHeight - clientHeight)
            el.scrollTop = -(el.scrollHeight - el.clientHeight) + y;
            return { end: el.scrollTop >= -1, height: el.clientHeight };
          },
          [SELECTORS.chatScrollCss, offset] as const,
        );
        if (!pos) break;
        // 描画はスクロールから約150ms後で、画面の上下に広く (約4000px) 描かれる (2026-12-06 実測)
        await page.waitForTimeout(200);
        await readWindow();
        if (pos.end) break;
        offset += Math.max(100, Math.floor(pos.height * 1.5));
      }
      let acc = history.messages();
      if (dir !== undefined) {
        // 保存できなかった画像も発言としては残し、パスの代わりに空を入れる
        acc = acc.map((m) =>
          m.image === undefined ? m : { ...m, image: saved.get(m.image) ?? "" },
        );
      }
      return { messages: last === undefined ? acc : acc.slice(-last) };
    } catch (err) {
      if (err instanceof DriverError) throw err;
      const diagnostics = await saveDiagnostics(page, "history");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      await this.close();
    }
  }

  /**
   * 会話の一覧を画面の表示順 (新しい順) に返す (FIX-21、FIX-24 で高速化)。
   * 行はリンクではなく role=button の行で、URL は行の属性にもページの HTML にも
   * 現れない (thread の ID 自体が HTML に無いことを実測で確認)。
   * スレッド画面でも一覧の行は表示されたままなので、行から行へ直接遷移して URL を読む。
   * 1件あたり約0.4秒 (実測)。従来の「1件ごとに一覧を開き直す」方式は5件で約180秒だった。
   * 行には相対時刻 (例: 8h) しか無く ISO の更新時刻は画面に無いため、updated_at は
   * 行内に time 要素の datetime があればそれ、無ければ null。
   */
  /** MU-20: パネル全体の読み取り (明示的に panel を見るとき用)。items / active は全スレッド分の
   *  一覧で、開いているスレッドのものではない。status の判定には使わない (status は照合できた項目だけを使う) */
  async panel(taskUrl: string, limit: number, activeLimit = 3): Promise<PanelSnapshot> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await this.required(page, "panel", () =>
        page.locator(SELECTORS.statusPanelCss).first().waitFor({ timeout: 20_000 }),
      );
      // 活動の一覧は VM への接続のあとに読み込まれる (実測で 10 秒以上かかることがある)
      let raw = await readPanelRaw(page);
      for (let i = 0; i < 10 && raw && raw.items.length === 0; i++) {
        await page.waitForTimeout(2_000);
        raw = await readPanelRaw(page);
      }
      if (!raw)
        throw new DriverError("右のパネルが見つかりません", await saveDiagnostics(page, "panel"));
      const status = panelStatus(raw.lines);
      const parsed = raw.items.map((item, index) => ({ index, item: parsePanelItem(item) }));
      const items = parsed.flatMap((p) => (p.item ? [p.item] : []));
      const active = await readActiveItems(page, parsed, activeLimit);
      return {
        status,
        // busy は開いているスレッドのアバターの下の表示だけから作る (項目は全スレッド分)
        busy: isPanelBusy(status),
        items: items.slice(0, limit),
        active,
      };
    } catch (err) {
      if (err instanceof DriverError) throw err;
      const diagnostics = await saveDiagnostics(page, "panel");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      await this.close();
    }
  }

  async list(limit: number): Promise<{ tasks: MuseTaskSummary[] }> {
    const page = await this.open();
    try {
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3_000);
      const rows = page.locator(SELECTORS.threadRowCss);
      // サイドチャット一覧のパネルが閉じていたら開く
      const ensureRows = async (): Promise<boolean> => {
        const first = page.locator(SELECTORS.threadRowCss).first();
        if (await first.isVisible().catch(() => false)) return true;
        const toggle = page.locator(`[aria-label="${SELECTORS.sideChatsLabel}"]`).first();
        if ((await toggle.count()) > 0) {
          await toggle.click().catch(() => {});
          await page.waitForTimeout(1_500);
        }
        return first.isVisible().catch(() => false);
      };
      if (!(await ensureRows())) {
        const diagnostics = await saveDiagnostics(page, "list");
        throw new DriverError("会話の一覧が見つかりません", diagnostics);
      }
      // 件数が足りなければ一覧をスクロールして行を増やす
      const loadMoreRows = async (): Promise<void> => {
        for (let attempt = 0; attempt < 3 && (await rows.count()) < limit; attempt++) {
          const before = await rows.count();
          await rows
            .last()
            .scrollIntoViewIfNeeded()
            .catch(() => {});
          await page.waitForTimeout(1_000);
          if ((await rows.count()) <= before) break;
        }
      };
      await loadMoreRows();
      const tasks: MuseTaskSummary[] = [];
      let prevUrl = page.url();
      while (tasks.length < limit) {
        if (tasks.length >= (await rows.count())) break;
        const row = rows.nth(tasks.length);
        const titleLoc = row.locator("span[title]").first();
        const title =
          ((await titleLoc.count()) > 0
            ? await titleLoc.getAttribute("title").catch(() => null)
            : null) ??
          (await row.innerText().catch(() => "")).split("\n")[0]?.trim() ??
          "";
        // time 要素は実画面に無い。locator の getAttribute は要素が現れるまで
        // 既定のタイムアウト一杯待ってしまうため、まず count で有無を見る
        const timeLoc = row.locator("time[datetime]").first();
        const updatedAt =
          (await timeLoc.count()) > 0
            ? await timeLoc.getAttribute("datetime").catch(() => null)
            : null;
        // 表示中の行 (aria-current) は押しても遷移しないので、URL の変化を待たない
        const isCurrent = (await row.getAttribute("aria-current").catch(() => null)) === "page";
        await row.click({ timeout: 15_000 });
        if (!isCurrent) {
          await page
            .waitForURL((u) => u.toString() !== prevUrl, { timeout: 8_000 })
            .catch(() => {});
        }
        await page.waitForTimeout(300);
        tasks.push({ task_url: page.url(), title, updated_at: updatedAt });
        prevUrl = page.url();
        if (tasks.length < limit) {
          // 遷移先でも行は残る。パネルが閉じていたら開き直し、残りが足りなければ読み足す
          const nextVisible = await rows
            .nth(tasks.length)
            .isVisible()
            .catch(() => false);
          if (!nextVisible) await ensureRows();
          if (tasks.length + 1 >= (await rows.count())) await loadMoreRows();
        }
      }
      if (tasks.length === 0) {
        const diagnostics = await saveDiagnostics(page, "list");
        throw new DriverError("会話の一覧が見つかりません", diagnostics);
      }
      return { tasks };
    } catch (err) {
      if (err instanceof DriverError) throw err;
      const diagnostics = await saveDiagnostics(page, "list");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      await this.close();
    }
  }

  /** サイドチャット一覧のパネルが閉じていたら開き、行が見えるようにする */
  private async ensureThreadRows(page: Page): Promise<boolean> {
    const first = page.locator(SELECTORS.threadRowCss).first();
    if (await first.isVisible().catch(() => false)) return true;
    const toggle = page.locator(`[aria-label="${SELECTORS.sideChatsLabel}"]`).first();
    if ((await toggle.count()) > 0) {
      await toggle.click().catch(() => {});
      await page.waitForTimeout(1_500);
    }
    return first.isVisible().catch(() => false);
  }

  /** 一覧の行の見出しと、いま開いている行かどうかを読む */
  private async threadRows(page: Page): Promise<ThreadRowRef[]> {
    if (!(await this.ensureThreadRows(page))) return [];
    const rows = page.locator(SELECTORS.threadRowCss);
    const out: ThreadRowRef[] = [];
    for (let i = 0; i < (await rows.count()); i++) {
      const row = rows.nth(i);
      const titleLoc = row.locator("span[title]").first();
      const title =
        ((await titleLoc.count()) > 0
          ? await titleLoc.getAttribute("title").catch(() => null)
          : null) ??
        (await row.innerText().catch(() => "")).split("\n")[0]?.trim() ??
        "";
      const current = (await row.getAttribute("aria-current").catch(() => null)) === "page";
      if (title) out.push({ title, current });
    }
    return out;
  }

  /** 見出しの合う行を開く。同じ見出しが複数あるときは最初に合った行を開く */
  private async openThreadRow(page: Page, title: string): Promise<void> {
    await this.ensureThreadRows(page);
    const rows = page.locator(SELECTORS.threadRowCss);
    const before = page.url();
    for (let i = 0; i < (await rows.count()); i++) {
      const row = rows.nth(i);
      const titleLoc = row.locator("span[title]").first();
      const rowTitle =
        ((await titleLoc.count()) > 0
          ? await titleLoc.getAttribute("title").catch(() => null)
          : null) ??
        (await row.innerText().catch(() => "")).split("\n")[0]?.trim() ??
        "";
      if (rowTitle !== title) continue;
      await row.click({ timeout: 15_000 });
      await page.waitForURL((u) => u.toString() !== before, { timeout: 8_000 }).catch(() => {});
      await page.waitForTimeout(1_200);
      return;
    }
  }

  /** 開いている会話以外のサイドチャットを順に開いて check し、終わったら元の表示に戻す (2026-12-12 診断: 行に許可の印が無い)。timeoutMs は status の走査だけに付け、approve・deny では付けない */
  private async scanOtherThreads<T>(
    page: Page,
    originalUrl: string,
    check: (title: string) => Promise<T | null>,
    timeoutMs: number = Number.POSITIVE_INFINITY,
  ): Promise<{ title: string; value: T } | null> {
    return scanOtherThreads<T>(
      {
        rows: () => this.threadRows(page),
        open: (row) => this.openThreadRow(page, row.title),
        check: (row) => check(row.title),
        restore: async () => {
          await page.goto(originalUrl, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(1_000);
        },
      },
      undefined,
      timeoutMs,
    );
  }

  /** 控えの見出しのサイドチャットだけを開いて check し、終わったら元の表示に戻す */
  private async recheckCachedThread(
    page: Page,
    originalUrl: string,
    title: string,
    check: (title: string) => Promise<string | null>,
    timeoutMs: number,
  ): Promise<ThreadRecheck<string>> {
    return recheckThreadByTitle(
      {
        rows: () => this.threadRows(page),
        open: (row) => this.openThreadRow(page, row.title),
        check: (row) => check(row.title),
        restore: async () => {
          await page.goto(originalUrl, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(1_000);
        },
      },
      title,
      timeoutMs,
    );
  }

  /** 入力欄の上の承認カード (hatch-inline-approval-card)。見えていなければ null */
  private async approvalCard(page: Page): Promise<Locator | null> {
    const card = page.locator(SELECTORS.approvalCardCss).first();
    if ((await card.count().catch(() => 0)) === 0) return null;
    return (await card.isVisible().catch(() => false)) ? card : null;
  }

  /** 両方の形 (背景の属性があるものと無いもの) の許可カード要素をすべて読む。先頭1件で本物を隠さない */
  private async approvalSurfaces(page: Page): Promise<ApprovalSurface[]> {
    return (await this.approvalSurfaceEntries(page)).map((entry) => entry.surface);
  }

  /** 押すボタンを自分のカードの中から選ぶため、本文と要素を対応付けて読む */
  private async approvalSurfaceEntries(
    page: Page,
  ): Promise<{ surface: ApprovalSurface; card: Locator }[]> {
    const entries: { surface: ApprovalSurface; card: Locator }[] = [];
    for (const [css, background] of [
      [SELECTORS.approvalCardCss, false],
      [SELECTORS.backgroundApprovalCardCss, true],
    ] as const) {
      const cards = await page
        .locator(css)
        .all()
        .catch(() => [] as Locator[]);
      for (const card of cards) {
        if (!(await card.isVisible().catch(() => false))) continue;
        const labels = await card
          .locator('button, [role="button"]')
          .allInnerTexts()
          .catch(() => [] as string[]);
        const text = (await card.innerText().catch(() => "")).trim();
        if (text) entries.push({ surface: { background, text, labels }, card });
      }
    }
    return entries;
  }

  /** 名前の集まりを作る (reply・approve・deny 用)。パネル項目の帰属は送信時刻による判定で確定したものだけ使う */
  private async permissionNameSets(page: Page, taskUrl: string): Promise<PermissionNameSets> {
    const rows = await this.threadRows(page).catch(() => [] as ThreadRowRef[]);
    const panelRaw = await readPanelRaw(page).catch(() => null);
    const panelItems = panelRaw?.items ?? [];
    const entries = await conversationEntries(page).catch(() => [] as ConversationEntry[]);
    const sentAts = combineSentAts(
      sentAtsFromDividerTexts(
        entries.filter((entry) => entry.role === "human").map((entry) => entry.sentAt),
      ),
      recordedSentAts(taskUrl),
    );
    const attribution = attributeThreadPanelItemsBySentAt(
      panelItems,
      sentAts,
      backedSentAts(entries, sentAts, true),
    );
    const threadItems = new Set([
      ...selectThreadPanelItems(panelItems, taskUrl),
      ...attribution.items,
    ]);
    const threadId = threadIdFromUrl(taskUrl);
    return buildPermissionNameSets({
      currentTitle: rows.find((row) => row.current)?.title ?? null,
      otherTitles: rows.filter((row) => !row.current).map((row) => row.title),
      ownPanelTitles: [...threadItems].flatMap((item) => {
        const title = parsePanelItem(item)?.title;
        return title ? [title] : [];
      }),
      otherPanelTitles: panelItems.flatMap((item) => {
        if (threadItems.has(item)) return [];
        const foreign =
          typeof item.link === "string" &&
          item.link.includes("/thread/") &&
          !(threadId && item.link.includes(threadId));
        const title = foreign ? parsePanelItem(item)?.title : null;
        return title ? [title] : [];
      }),
    });
  }

  /** 自分の許可の求めの本文。無ければ null。要素で読めなければ許可しないボタンからの迂回路で読む */
  private async ownPermissionCardText(
    page: Page,
    names: PermissionNameSets,
  ): Promise<string | null> {
    const classified = classifyApprovalSurfaces(await this.approvalSurfaces(page), names);
    if (classified.ownCardText) return classified.ownCardText;
    if (classified.otherCardText) return null;
    const fallback = await this.permissionCardFallbackText(page);
    if (!fallback) return null;
    return classifyApprovalSurfaces([{ background: false, text: fallback, labels: [] }], names)
      .ownCardText;
  }

  /** status の走査用に許可のカードの本文を読む。持ち主は呼び出し側が名前の集まりで照らす */
  private async permissionCardText(page: Page): Promise<string | null> {
    const classified = classifyApprovalSurfaces(await this.approvalSurfaces(page), {
      own: [],
      other: [],
    });
    return classified.ownCardText ?? (await this.permissionCardFallbackText(page));
  }

  /** 要素として読めない画面のための迂回路: 許可しないボタンの祖先のうち対を含む最小の要素の文 */
  private async permissionCardFallbackText(page: Page): Promise<string | null> {
    let denyButton: Locator | null = null;
    for (const part of DENY_BUTTON_PARTS) {
      denyButton = await findButtonInConversation(page, part);
      if (denyButton) break;
    }
    if (!denyButton) return null;
    const ancestors = await denyButton
      .evaluate((el) => {
        const texts: string[] = [];
        const labels: string[][] = [];
        let node: HTMLElement | null = el as HTMLElement;
        for (let depth = 0; depth < 10 && node; depth++) {
          texts.push(node.innerText ?? "");
          labels.push(
            Array.from(node.querySelectorAll('button, [role="button"]')).map(
              (b) => (b as HTMLElement).innerText || b.getAttribute("aria-label") || "",
            ),
          );
          node = node.parentElement;
        }
        return { texts, labels };
      })
      .catch(() => ({ texts: [] as string[], labels: [] as string[][] }));
    if (!permissionCardPaired(ancestors.labels)) return null;
    const picked = pickPermissionCardText(ancestors.texts);
    if (!picked) return "許可を求められています";
    const text = stripBidiMarks(picked);
    return permissionCardTextHasButtonPair(text) ? text : null;
  }

  /** カードの中では「常に許可」のような候補外のボタンを拾わないため、候補の文で探す */
  private async findPermissionButtonInCard(
    card: Locator,
    candidates: readonly { part: string; exact: boolean }[],
  ): Promise<Locator | null> {
    const buttons = await card.getByRole("button").all();
    for (const { part, exact } of candidates) {
      for (const button of buttons) {
        const label =
          (await button.getAttribute("aria-label", { timeout: 1_000 }).catch(() => null)) ??
          (await button.textContent({ timeout: 1_000 }).catch(() => null)) ??
          "";
        if (!buttonLabelMatches(label, part, exact)) continue;
        if (await button.isVisible().catch(() => false)) return button;
      }
    }
    return null;
  }

  private async findPermissionButton(
    page: Page,
    candidates: readonly { part: string; exact: boolean }[],
  ): Promise<Locator | null> {
    const card = await this.approvalCard(page);
    if (card) {
      const found = await this.findPermissionButtonInCard(card, candidates);
      if (found) return found;
    }
    for (const { part, exact } of candidates) {
      const found = await findButtonInConversation(page, part, exact);
      if (found) return found;
    }
    return null;
  }

  /** ほかのスレッドのカードのボタンを拾わないよう、持ち主を照らしてから自分のカードの中で探す */
  private async permissionPressTarget(
    page: Page,
    names: PermissionNameSets,
    candidatesForCard: (cardText: string) => readonly ApproveButtonCandidate[],
    restrictToCard = false,
  ): Promise<PermissionPressTarget> {
    const entries = await this.approvalSurfaceEntries(page);
    let surfaces = entries.map((entry) => entry.surface);
    const classified = classifyApprovalSurfaces(surfaces, names);
    if (!classified.ownCardText && !classified.otherCardText) {
      const fallback = await this.permissionCardFallbackText(page);
      if (fallback) surfaces = [...surfaces, { background: false, text: fallback, labels: [] }];
    }
    const decision = decidePermissionPress(surfaces, names, candidatesForCard);
    if (decision.kind === "other") {
      return { kind: "other", cardText: decision.cardText, originTitle: decision.originTitle };
    }
    if (decision.kind === "none") return { kind: "none" };
    const candidates = candidatesForCard(decision.cardText);
    const entry = entries[decision.surfaceIndex];
    let button = entry ? await this.findPermissionButtonInCard(entry.card, candidates) : null;
    // ほかのカードがあるときは会話全体から拾うとそちらのボタンを押しかねないため、自分のカードの中だけに限る
    if (!button && !classified.otherCardText && !(restrictToCard && entry)) {
      for (const { part, exact } of candidates) {
        button = await findButtonInConversation(page, part, exact);
        if (button) break;
      }
    }
    return button
      ? { kind: "press", button, cardText: decision.cardText }
      : { kind: "missing-button", cardText: decision.cardText };
  }

  /** Worker はサイトの表に関係なく許可する。対象のカードとスレッドは押す直前にも照合する。 */
  private async approveDuringStatus(
    page: Page,
    names: PermissionNameSets,
    expected: string,
    remaining: () => number,
  ): Promise<boolean> {
    if (remaining() < 3000) return false;
    try {
      const url = page.url();
      const target = await this.permissionPressTarget(page, names, () => bypassCandidates, true);
      if (target.kind !== "press" || target.cardText !== expected) return false;
      // Locator の再解決で差し替わった別のボタンを押さない。
      const button = await target.button.elementHandle({ timeout: 1000 });
      if (
        !button ||
        (await this.ownPermissionCardText(page, names)) !== expected ||
        page.url() !== url ||
        remaining() < 2000
      )
        return false;
      await button.click({ timeout: 1500 });
      return await pollUntilCardGone(
        async () => (await this.ownPermissionCardText(page, names)) === expected,
        Math.min(5, Math.floor(remaining() / PERMISSION_CARD_GONE_INTERVAL_MS)),
        (ms) => page.waitForTimeout(ms),
      );
    } catch {
      // 操作や再確認に失敗した場合は従来の承認待ちに戻す。
      return false;
    }
  }

  /** 承認側のボタン (このタスクに許可・許可する・承認する・一度だけ許可・素の許可) が見えるか */
  private async approveButtonPresent(page: Page): Promise<boolean> {
    const card = await this.approvalCard(page);
    if (card) {
      const primary = card.locator(SELECTORS.approvalPrimaryCss).first();
      if (
        (await primary.count().catch(() => 0)) > 0 &&
        (await primary.isVisible().catch(() => false))
      ) {
        return true;
      }
    }
    return (await this.findPermissionButton(page, bypassCandidates)) !== null;
  }

  /**
   * 宛先のスレッドの許可のカードのボタンを押し、カードが消えたことを確かめてから ok を返す。
   * 別のサイドチャットで押したときは、その見出しを chat_title で返す
   * (見張りが Hub の記録に「どのサブチャットで押したか」を書くため)
   */
  private async pressPermissionButton(
    taskUrl: string,
    parts: readonly string[],
    label: string,
    missingName: string,
    exactNames: readonly string[] = [],
    blockedReason: (cardText: string | null) => string | null = () => null,
    // 押す直前のカード本文で候補を決める
    candidatesForCard?: (cardText: string | null) => readonly ApproveButtonCandidate[],
    // 許可のときだけ押した内容を返すのは、断った記録と混ぜないため
    recordPressed = false,
    // 許可が通ったら走査の控えを消す lease。渡されなければ押した本文で控えを探す
    leaseId?: string,
  ): Promise<ApproveResult> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_000);
      // 名前は宛先を開いている間に作る。ほかのスレッドを開いた後では開いている行が替わってしまうため
      const names = await this.permissionNameSets(page, taskUrl);
      const candidates = [
        ...parts.map((part) => ({ part, exact: false })),
        ...exactNames.map((part) => ({ part, exact: true })),
      ];
      const candidatesFor = candidatesForCard ?? (() => candidates);
      const noted: {
        otherThreadCard: { title: string; text: string } | null;
        ownMissingCardText: string | null;
      } = { otherThreadCard: null, ownMissingCardText: null };
      const noteOutcome = (outcome: PermissionPressTarget, scannedTitle?: string): void => {
        if (outcome.kind === "other" && !noted.otherThreadCard) {
          noted.otherThreadCard = {
            title: outcome.originTitle ?? scannedTitle ?? "不明",
            text: outcome.cardText,
          };
        }
        if (outcome.kind === "missing-button" && !noted.ownMissingCardText) {
          noted.ownMissingCardText = outcome.cardText;
        }
      };
      const findTarget = async (
        attempts: number,
        scannedTitle?: string,
      ): Promise<{ button: Locator; cardText: string } | null> => {
        for (let i = 0; i < attempts; i++) {
          const outcome = await this.permissionPressTarget(page, names, candidatesFor);
          if (outcome.kind === "press") return outcome;
          noteOutcome(outcome, scannedTitle);
          if (i + 1 < attempts) await page.waitForTimeout(PERMISSION_CARD_GONE_INTERVAL_MS);
        }
        return null;
      };
      let pressedInfo: PressedPermissionApproval | undefined;
      let pressedCardText: string | null = null;
      // 押したカードの本文が控えに残ると次の起こしに古い本文が載るため、許可が通ったら消す
      const clearScanCacheAfterApprove = (): void => {
        if (!recordPressed || !pressedCardText) return;
        if (leaseId) clearSideChatScanFound(leaseId);
        const threadId = threadIdFromUrl(taskUrl);
        if (threadId) clearSideChatScanFound(threadId);
        clearSideChatScanFoundByText(pressedCardText);
      };
      const press = async (): Promise<void> => {
        // 探した後にカードが入れ替わっていたら押さないよう、押す直前に持ち主を照らし直す
        const outcome = await this.permissionPressTarget(page, names, candidatesFor);
        if (outcome.kind === "other") {
          const diagnostics = await saveDiagnostics(page, `${label}-other-thread`);
          throw new DriverError(
            permissionOtherThreadMessage(missingName, outcome.originTitle, outcome.cardText),
            diagnostics,
          );
        }
        if (outcome.kind !== "press") {
          const diagnostics = await saveDiagnostics(page, label);
          const head =
            outcome.kind === "missing-button"
              ? outcome.cardText.replace(/\s+/g, " ").trim().slice(0, 160)
              : "";
          throw new DriverError(
            `${missingName}ボタンが見つかりません。押す直前のカード: ${head}`,
            diagnostics,
          );
        }
        const cardBefore = outcome.cardText;
        // 断る条件はカードの文で決まるので、自分のカードが出たのを見てから確かめる
        const blocked = blockedReason(cardBefore);
        if (blocked) {
          const diagnostics = await saveDiagnostics(page, `${label}-blocked`);
          throw new DriverError(blocked, diagnostics);
        }
        const target = outcome.button;
        if (recordPressed) {
          const buttonLabel =
            (await target.textContent({ timeout: 1_000 }).catch(() => null))?.trim() ||
            (await target.getAttribute("aria-label", { timeout: 1_000 }).catch(() => null)) ||
            exactNames[0] ||
            "";
          pressedInfo = pressedPermissionApproval(cardBefore, buttonLabel);
        }
        await target.click();
        // Muse は許可を受けると次の許可のカードをすぐ出すことがあり、本文が替われば押したカードは消えている
        const gone = await pollUntilCardGone(
          async () => {
            const now = await this.permissionPressTarget(page, names, candidatesFor).catch(
              () => null,
            );
            return (
              (now?.kind === "press" || now?.kind === "missing-button") &&
              now.cardText === cardBefore
            );
          },
          PERMISSION_CARD_GONE_ATTEMPTS,
          (ms) => page.waitForTimeout(ms),
        );
        if (!gone) {
          const diagnostics = await saveDiagnostics(page, `${label}-card-remains`);
          throw new DriverError(
            `${label}ボタンを押しましたが、許可のカードが消えませんでした`,
            diagnostics,
          );
        }
        pressedCardText = cardBefore;
      };
      // ほかの qt-muse と同時に開くと描画が遅れ、カードが 2 秒の後に出るので、自分のボタンが出るまで探し直す
      if (await findTarget(PERMISSION_CARD_APPEAR_ATTEMPTS)) {
        await press();
        clearScanCacheAfterApprove();
        return { ok: true, ...pressedInfo };
      }
      // 見つからなかった理由を分けるため、パネルの表示を控える
      const panelRaw = await readPanelRaw(page).catch(() => null);
      const targetPanelStatus = panelRaw ? panelStatus(panelRaw.lines) : null;
      // 宛先のカードを探すためだけにほかのサイドチャットを開き、宛先以外のカードは押さない
      const pressed = await this.scanOtherThreads(page, taskUrl, async (title) => {
        if (!(await findTarget(3, title))) return null;
        await press();
        return true;
      });
      if (!pressed) {
        const diagnostics = await saveDiagnostics(page, label);
        if (!noted.ownMissingCardText && noted.otherThreadCard) {
          throw new DriverError(
            permissionOtherThreadMessage(
              missingName,
              noted.otherThreadCard.title,
              noted.otherThreadCard.text,
            ),
            diagnostics,
          );
        }
        throw new DriverError(
          permissionButtonMissingMessage({
            label: missingName,
            targetCardText: noted.ownMissingCardText,
            otherThreadCard: noted.otherThreadCard,
            panelStatus: targetPanelStatus,
          }),
          diagnostics,
        );
      }
      clearScanCacheAfterApprove();
      return { ok: true, chat_title: pressed.title, ...pressedInfo };
    } finally {
      await this.close();
    }
  }

  /** 手動の approve でも表を引くため、候補は押す直前のカード本文で決める */
  async approve(taskUrl: string, leaseId?: string, card?: string): Promise<ApproveResult> {
    return this.pressPermissionButton(
      taskUrl,
      SELECTORS.approvalNameParts,
      "approve",
      "承認",
      SELECTORS.approvalExactNames,
      (text) => permissionMismatch(card, text) ?? approveBlockedReason(text),
      manualApproveCandidates,
      true,
      leaseId,
    );
  }

  /** 指定のドメインの情報共有のカードで「このサイトで常に許可」を押す。動画を 1 本取るたびにカードが出て一度だけの許可では進まないため */
  async approveSite(taskUrl: string, domain: string, leaseId?: string): Promise<ApproveResult> {
    return this.pressPermissionButton(
      taskUrl,
      [],
      "approve-site",
      "このサイトで常に許可の",
      SELECTORS.approvalSiteExactNames,
      (cardText) => approveSiteBlockedReason(cardText, domain),
      undefined,
      true,
      leaseId,
    );
  }

  /** 監視と同じ順で、手元の許可カードを承認する。 */
  async approveAuto(taskUrl: string, leaseId?: string): Promise<ApproveResult> {
    return this.pressPermissionButton(
      taskUrl,
      [],
      "approve-auto",
      "承認",
      [],
      undefined,
      () => bypassCandidates,
      true,
      leaseId,
    );
  }

  /** 許可のカードで「許可しない」を押す */
  async deny(taskUrl: string, card?: string): Promise<{ ok: true; chat_title?: string }> {
    return this.pressPermissionButton(
      taskUrl,
      SELECTORS.denyNameParts,
      "deny",
      "許可しない",
      [],
      (text) => permissionMismatch(card, text),
    );
  }

  /** 読み直した会話に送った文が残っているか。VM 接続と履歴の描画に時間がかかることがあるので
   *  2 回読み直して待つ。バブルの素の innerText は content-visibility で画面外が空になるため、
   *  history と同じ読み手 (readRawWindow) で読む (2026-12-12: 残っていた文を残っていないと判定した) */
  private async persistedAfterReload(
    page: Page,
    text: string,
    baseline: readonly string[],
  ): Promise<boolean> {
    for (let reload = 0; reload < 2; reload++) {
      await page.reload({ waitUntil: "domcontentloaded" });
      const deadline = Date.now() + REPLY_PERSISTED_WAIT_MS;
      while (Date.now() < deadline) {
        await page.waitForTimeout(1_000);
        const window = await readRawWindow(page).catch(() => null);
        if (!window) continue;
        if (freshHumanReply(baseline, window, text)) return true;
      }
    }
    return false;
  }

  /** 承認や追加指示への返信を送る。実行中の Muse へ送って区切りまで会話に出ないときは queued を返す */
  async reply(taskUrl: string, text: string): Promise<{ ok: true; queued?: true }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_000);
      // 許可のカードが出ている間は返信がスレッドに入らない (2026-11-30 実測)。
      // ほかのスレッドのものと確定したカードでは宛先への送信を止めない
      const names = await this.permissionNameSets(page, taskUrl);
      const cardText = await this.ownPermissionCardText(page, names);
      const blocked = replyBlockedByPermissionCard(cardText, names);
      if (blocked) {
        const diagnostics = await saveDiagnostics(page, "reply-blocked-by-permission-card");
        throw new DriverError(blocked, diagnostics);
      }
      const input = await this.required(page, "reply-input", async () => {
        const loc = await composer(page);
        if (!loc) throw new Error("composer not found");
        await loc.waitFor({ state: "visible", timeout: 15_000 });
        return loc;
      });
      // 送信の要求が終わるまで待ってから読み直す
      let pendingSends = 0;
      page.on("request", (req) => {
        if (req.method() !== "GET") pendingSends++;
      });
      page.on("requestfinished", (req) => {
        if (req.method() !== "GET") pendingSends--;
      });
      page.on("requestfailed", (req) => {
        if (req.method() !== "GET") pendingSends--;
      });
      const baseline = (await readRawWindow(page)).order;
      await input.click();
      await page.keyboard.insertText(text);
      await page.waitForTimeout(500);
      await page.keyboard.press("Enter");
      // 会話に現れたのを見ずに閉じると、届いていないのに ok を返す (2026-11-28 に2回届かなかった)
      const deadline = Date.now() + REPLY_LANDED_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await page.waitForTimeout(1_000);
        const window = await readRawWindow(page).catch(() => null);
        if (window && freshHumanReply(baseline, window, text)) {
          // 送った直後の吹き出しは画面だけの表示で、サーバーに残らず消えることがある (2026-12-10 に2回)
          await waitSendsSettled(page, () => pendingSends);
          if (await this.persistedAfterReload(page, text, baseline)) {
            recordSentAt(taskUrl);
            return { ok: true };
          }
          // 読み直しで見つからなくても、一度画面に出た文は例外にしない。描画の遅れで
          // 照合が外れることがあり (2026-12-12: 後で history に残っていた)、本当に消えた文は
          // 控え (queued) を後の status で照らして queued_reply_lost として出す
          recordSentAt(taskUrl);
          recordQueuedReply(taskUrl, text, baseline);
          return { ok: true, queued: true };
        }
      }
      // 時間切れの直前にもう一度カードを読み、自分の求めがあれば承認待ちとして返す
      const lateNames = await this.permissionNameSets(page, taskUrl).catch(() => names);
      const lateBlocked = replyBlockedByPermissionCard(
        await this.ownPermissionCardText(page, lateNames).catch(() => null),
        lateNames,
      );
      const diagnostics = await saveDiagnostics(page, "reply-not-landed");
      throw new DriverError(
        lateBlocked ?? `送った文が ${REPLY_LANDED_TIMEOUT_MS / 1000} 秒たっても会話に現れません`,
        diagnostics,
      );
    } finally {
      await this.close();
    }
  }

  /** サイドチャットをアーカイブして一覧から外す。削除の操作には触れない */
  async archive(taskUrl: string): Promise<ArchiveResult> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3_000);
      const rows = page.locator(SELECTORS.threadRowCss);
      if (
        !(await rows
          .first()
          .isVisible()
          .catch(() => false))
      ) {
        await page
          .locator(`[aria-label="${SELECTORS.sideChatsLabel}"]`)
          .first()
          .click()
          .catch(() => {});
        await page.waitForTimeout(1_500);
      }
      await this.required(page, "archive-rows", () =>
        rows.first().waitFor({ state: "visible", timeout: 15_000 }),
      );
      const current = page.locator(SELECTORS.currentThreadRowCss).first();
      if ((await current.count()) === 0)
        return { ok: true, archived: false, reason: "not_in_list" };
      const title = (await current.innerText()).trim();
      if (SELECTORS.mainChatTitles.some((t) => title.startsWith(t))) {
        return { ok: true, archived: false, reason: "main_chat" };
      }
      // 同じ題名のスレッドが複数ありうるので、消えたかは同じ題名の行が1つ減ったかで見る
      const sameTitle = page.locator(SELECTORS.threadRowCss).filter({ hasText: title });
      const before = await sameTitle.count();
      // 本物の右クリックは指を離した位置の項目 (下端の行では「削除」) を選びうるので、出来事だけを送る
      await current.evaluate((el) => {
        const r = el.getBoundingClientRect();
        el.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: r.left + 20,
            clientY: r.top + 5,
          }),
        );
      });
      const item = await this.required(page, "archive-menu", async () => {
        for (const name of SELECTORS.archiveMenuNames) {
          const loc = page.getByRole("menuitem", { name, exact: true }).first();
          if (await loc.isVisible({ timeout: 5_000 }).catch(() => false)) return loc;
        }
        throw new Error("行のメニューにアーカイブがありません");
      });
      await item.click();
      const deadline = Date.now() + ARCHIVE_GONE_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await page.waitForTimeout(500);
        const dialogText = (
          await page.locator('[role="dialog"], [role="alertdialog"]').allInnerTexts()
        ).join("\n");
        if (SELECTORS.deleteWords.some((w) => dialogText.includes(w))) {
          await page.keyboard.press("Escape");
          throw new DriverError(
            "アーカイブを押したのに削除の確認が出たため、押さずに止めました",
            await saveDiagnostics(page, "archive-delete-dialog"),
          );
        }
        if ((await sameTitle.count()) < before) return { ok: true, archived: true };
      }
      throw new DriverError(
        `アーカイブを押しても ${ARCHIVE_GONE_TIMEOUT_MS / 1000} 秒のあいだ一覧から消えません`,
        await saveDiagnostics(page, "archive-not-gone"),
      );
    } catch (err) {
      if (err instanceof DriverError) throw err;
      const diagnostics = await saveDiagnostics(page, "archive");
      throw new DriverError(err instanceof Error ? err.message : String(err), diagnostics);
    } finally {
      await this.close();
    }
  }

  /** 実行を取り消す (停止ボタン)。実行中でなければ何もしない */
  async cancel(taskUrl: string): Promise<{ ok: true; clicked: boolean; diagnostics: string }> {
    const page = await this.open();
    try {
      await page.goto(taskUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_000);
      const expected = new URL(taskUrl);
      const current = new URL(page.url());
      if (
        expected.origin !== MUSE_BASE_URL ||
        current.origin !== expected.origin ||
        threadIdFromUrl(expected.pathname) === null ||
        threadIdFromUrl(current.pathname) !== threadIdFromUrl(expected.pathname)
      ) {
        throw new Error("停止ボタンがある画面と対象の Muse スレッドが一致しません");
      }
      // 見張りの急かしは status が作業中と読んだ画面を止めるので、許可のカードの見落としを後で確かめられるよう押す前の画面を残す
      const diagnostics = await saveDiagnostics(page, "cancel");
      const stop = await findComposerStop(page);
      if (stop) await stop.click();
      return {
        ok: true,
        clicked: stop !== null,
        diagnostics: diagnostics.path ?? `診断の保存に失敗しました: ${diagnostics.failure}`,
      };
    } finally {
      await this.close();
    }
  }

  /** 画面と同じ認証で muse.ai の API を1回呼ぶ (qt-muse api) */
  async api(method: string, path: string, body?: unknown): Promise<ApiResult> {
    const page = await this.open();
    try {
      await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1_500);
      return await callMuseApi(page, method, path, body);
    } finally {
      await this.close();
    }
  }

  /** システムファイルのツリーの行を読む。名前の表示位置 (20px ごと) から深さを求める */
  private async readFileRows(page: Page): Promise<FileRow[]> {
    return page.evaluate(
      ({ rowCss, loadingCss }) => {
        const els = [...document.querySelectorAll(rowCss)];
        const raw = els.map((el, index) => {
          const nameEl = el.querySelector("div.min-w-0") as HTMLElement | null;
          const name = (nameEl?.innerText ?? "").trim();
          const text = (el as HTMLElement).innerText ?? "";
          return {
            index,
            name,
            is_dir: text.replace(/\s+/g, " ").trim().endsWith("フォルダー"),
            loading: el.querySelector(loadingCss) !== null,
            nameX: nameEl ? nameEl.getBoundingClientRect().x : 0,
          };
        });
        const named = raw.filter((r) => r.name);
        const baseX = named.length > 0 ? Math.min(...named.map((r) => r.nameX)) : 0;
        return named.map((r) => ({
          index: r.index,
          name: r.name,
          is_dir: r.is_dir,
          loading: r.loading,
          depth: Math.max(0, Math.round((r.nameX - baseX) / 20)),
        }));
      },
      { rowCss: SELECTORS.fileRowCss, loadingCss: SELECTORS.fileLoadingCss },
    ) as Promise<FileRow[]>;
  }

  /** 読み込み中の親フォルダの子を、描かれる前に無いと決めないよう待ち直す */
  private async waitForChildRow(
    page: Page,
    parentSegments: string[],
    name: string,
  ): Promise<{ rows: FileRow[]; row: FileRow | null; parent: FileRow | null }> {
    const depth = parentSegments.length;
    const scopeOf = (rows: FileRow[]) =>
      depth === 0 ? { parent: null, start: 0, end: rows.length } : childScope(rows, parentSegments);
    const { rows, row } = await waitForFileRow({
      readRows: () => this.readFileRows(page),
      sleep: (ms) => page.waitForTimeout(ms),
      find: (rs) => {
        const scope = scopeOf(rs);
        return scope ? findChildRow(rs, name, depth, scope.start, scope.end) : null;
      },
      isLoading: (rs) => {
        const scope = scopeOf(rs);
        // 親の行が消えている間は一覧が描き替わっている途中として待つ
        if (!scope) return true;
        return (
          (scope.parent?.loading ?? false) ||
          rs.slice(scope.start, scope.end).some((r) => r.loading)
        );
      },
    });
    return { rows, row, parent: scopeOf(rows)?.parent ?? null };
  }

  /** フォルダを展開し、直下の子が出るか読み込み中の印が消えるまで待ち直す */
  private async expandFolderRow(
    page: Page,
    segments: string[],
    folder: FileRow,
  ): Promise<FileRow[]> {
    const rows = await this.readFileRows(page);
    const target = findRowBySegments(rows, segments) ?? folder;
    if (isExpanded(rows, target)) return rows;
    await page.locator(SELECTORS.fileRowCss).nth(target.index).click({ timeout: 5_000 });
    const depth = segments.length;
    const waited = await waitForFileRow({
      readRows: () => this.readFileRows(page),
      sleep: (ms) => page.waitForTimeout(ms),
      find: (rs) => {
        const scope = childScope(rs, segments);
        if (!scope) return null;
        return rs.slice(scope.start, scope.end).find((r) => r.depth === depth) ?? null;
      },
      isLoading: (rs) => {
        const scope = childScope(rs, segments);
        if (!scope) return true;
        return scope.parent.loading || rs.slice(scope.start, scope.end).some((r) => r.loading);
      },
    });
    return waited.rows;
  }

  /** パスの節ごとにフォルダを展開し、目的の行を返す。見つからなければ DriverError */
  private async locateFileRow(page: Page, segments: string[]): Promise<FileRow> {
    let current: FileRow | null = null;
    for (let depth = 0; depth < segments.length; depth++) {
      const name = segments[depth] as string;
      const waited = await this.waitForChildRow(page, segments.slice(0, depth), name);
      current = waited.row;
      if (!current) {
        // 展開した親の行そのものが消えた場合は、子の不在とは分けて返す
        if (depth > 0 && !waited.parent) {
          throw new DriverError(
            `展開後に行が見つかりません: /${segments.slice(0, depth).join("/")}`,
            await saveDiagnostics(page, "files-locate"),
          );
        }
        throw new DriverError(
          `ファイルが見つかりません: /${segments.slice(0, depth + 1).join("/")}`,
          await saveDiagnostics(page, "files-locate"),
        );
      }
      const isLast = depth === segments.length - 1;
      if (!isLast) {
        if (!current.is_dir) {
          throw new DriverError(
            `フォルダではありません: /${segments.slice(0, depth + 1).join("/")}`,
            await saveDiagnostics(page, "files-locate"),
          );
        }
        if (!isExpanded(waited.rows, current)) {
          await page.locator(SELECTORS.fileRowCss).nth(current.index).click({ timeout: 5_000 });
        }
      }
    }
    if (!current) throw new DriverError("ファイルが見つかりません", undefined);
    return current;
  }

  private async openFilesPage(page: Page): Promise<void> {
    await page.goto(`${MUSE_BASE_URL}/library/files`, { waitUntil: "domcontentloaded" });
    // 一覧は WebSocket の接続のあとに読み込まれる
    for (let i = 0; i < 15; i++) {
      await page.waitForTimeout(1_000);
      if ((await this.readFileRows(page)).length > 0) return;
    }
    throw new DriverError(
      "システムファイルの一覧が読み込まれません",
      await saveDiagnostics(page, "files-list"),
    );
  }

  /** ファイルの行を押し、表示 (編集ダイアログかライトボックス) が開くまで待つ */
  private async openFileViewer(page: Page, row: FileRow): Promise<void> {
    await page.locator(SELECTORS.fileRowCss).nth(row.index).click({ timeout: 5_000 });
    const viewer = page.locator(`${SELECTORS.dialogCss}, ${SELECTORS.mediaLightboxCss}`).first();
    await viewer.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(1_800);
  }

  /** 表示のメニュー (編集ダイアログの「その他のアクション」/ ライトボックスの「その他のオプション」) を開く */
  private async openViewerMenu(page: Page): Promise<void> {
    for (const label of SELECTORS.fileMenuLabels) {
      const btn = page.locator(`button[aria-label="${label}"]`).first();
      if ((await btn.count()) > 0) {
        await btn.click({ timeout: 5_000 });
        await page.waitForTimeout(800);
        return;
      }
    }
    throw new DriverError(
      "表示のメニューボタンが見つかりません",
      await saveDiagnostics(page, "files-menu"),
    );
  }

  /** 表示のメニューの項目を名前の候補から押す */
  private async clickViewerMenuItem(page: Page, names: readonly string[]): Promise<void> {
    for (const name of names) {
      const item = page.getByRole("menuitem", { name, exact: true }).first();
      if ((await item.count()) > 0) {
        await item.click({ timeout: 5_000 });
        return;
      }
    }
    throw new DriverError(
      `表示のメニューに項目が見つかりません: ${names.join(" / ")}`,
      await saveDiagnostics(page, "files-menu-item"),
    );
  }

  /**
   * ファイルのバイトをダウンロードで取る。経路はファイルの種類によらず同じ:
   * 行を押して表示を開き、表示のメニューから「ダウンロード」(ライトボックスでは「保存」) を押す。
   * 編集ダイアログの書き出しには先頭に説明注記が付くことがある (除くのは cat の文字出力だけ)。
   */
  private async downloadFileBytes(page: Page, row: FileRow): Promise<Buffer> {
    await this.openFileViewer(page, row);
    await this.openViewerMenu(page);
    const tmp = join(DIAGNOSTICS_DIR, "..", "files-tmp");
    mkdirSync(tmp, { recursive: true });
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 30_000 }),
      this.clickViewerMenuItem(page, [SELECTORS.downloadMenuName, SELECTORS.saveMenuName]),
    ]);
    const saved = join(tmp, download.suggestedFilename());
    await download.saveAs(saved);
    const bytes = readFileSync(saved);
    await page.keyboard.press("Escape").catch(() => {});
    return bytes;
  }

  /**
   * ホームのファイルの読み書き (qt-muse files)。
   * ファイルの API は HTTP には無く (WebSocket の暗号化チャネルで届く)、画面を操作する。
   * cat は表示のダウンロードで正確なバイトを取り、書き出しの注記だけ除く (--out のときは除かない)。
   */
  async files(verb: string, path: string, from?: string, out?: string): Promise<unknown> {
    const normalized = normalizeFilePath(path);
    const segments = pathSegments(path);
    const page = await this.open();
    try {
      await this.openFilesPage(page);
      switch (verb) {
        case "ls": {
          let entries: FileEntry[];
          if (segments.length === 0) {
            const rows = await this.readFileRows(page);
            entries = rows
              .filter((r) => r.depth === 0)
              .map((r) => ({ name: r.name, path: `/${r.name}`, is_dir: r.is_dir }));
          } else {
            const folder = await this.locateFileRow(page, segments);
            if (!folder.is_dir) throw new DriverError(`フォルダではありません: ${normalized}`);
            const rows = await this.expandFolderRow(page, segments, folder);
            const target = findRowBySegments(rows, segments) ?? folder;
            const { start, end } = childRange(rows, target);
            entries = rows
              .slice(start, end)
              .filter((r) => r.depth === target.depth + 1)
              .map((r) => ({
                name: r.name,
                path: `${normalized}/${r.name}`,
                is_dir: r.is_dir,
              }));
          }
          return { path: normalized, entries };
        }
        case "cat": {
          const row = await this.locateFileRow(page, segments);
          if (row.is_dir) throw new DriverError(`フォルダです: ${normalized}`);
          const bytes = await this.downloadFileBytes(page, row);
          if (out) {
            // --out のときはバイトをそのまま書き、注記も除かない
            writeFileSync(out, bytes);
            return { path: normalized, out, bytes: bytes.length };
          }
          const content = stripExportNote(bytes.toString("utf8"));
          return { path: normalized, content };
        }
        case "put": {
          if (!from) throw new Error("files put には --from が要ります");
          // バイナリでも壊れないよう、バイトのまま扱う
          const content = readFileSync(from);
          const base = segments[segments.length - 1] ?? "";
          const parentSegments = segments.slice(0, -1);
          if (parentSegments.length > 0) {
            const parent = await this.locateFileRow(page, parentSegments);
            await this.expandFolderRow(page, parentSegments, parent);
          }
          const tmp = join(DIAGNOSTICS_DIR, "..", "files-tmp");
          mkdirSync(tmp, { recursive: true });
          const staging = join(tmp, base);
          writeFileSync(staging, content);
          await page.locator(SELECTORS.fileInputCss).first().setInputFiles(staging);
          // 一覧に目的の行が出るまで待つ
          for (let i = 0; i < 15; i++) {
            await page.waitForTimeout(1_000);
            const rows = await this.readFileRows(page);
            if (rows.some((r) => r.name === base)) {
              return { ok: true, path: normalized, bytes: content.length };
            }
          }
          throw new DriverError(
            `アップロードしても一覧に出ません: ${normalized}`,
            await saveDiagnostics(page, "files-put"),
          );
        }
        case "rm": {
          const row = await this.locateFileRow(page, segments);
          if (row.is_dir) {
            throw new DriverError(`フォルダの削除には対応していません: ${normalized}`);
          }
          await this.openFileViewer(page, row);
          await this.openViewerMenu(page);
          await this.clickViewerMenuItem(page, [SELECTORS.deleteMenuName]);
          await page.waitForTimeout(1_000);
          const confirm = page
            .locator("button")
            .filter({ hasText: new RegExp(`^${SELECTORS.deleteConfirmName}`) })
            .last();
          if ((await confirm.count()) > 0) {
            await confirm.click({ timeout: 5_000 });
          }
          for (let i = 0; i < 10; i++) {
            await page.waitForTimeout(1_000);
            const rows = await this.readFileRows(page);
            if (!rows.some((r) => r.name === row.name && r.depth === row.depth)) {
              return { ok: true, path: normalized };
            }
          }
          throw new DriverError(
            `削除しても一覧から消えません: ${normalized}`,
            await saveDiagnostics(page, "files-rm"),
          );
        }
        default:
          throw new Error(`files の動詞が不正です: ${verb}`);
      }
    } finally {
      await this.close();
    }
  }

  /** 設定ダイアログを開く。開けなければ null */
  private async openSettings(page: Page): Promise<Locator | null> {
    const dock = page.locator(SELECTORS.dockMoreCss).first();
    if ((await dock.count()) === 0) return null;
    await dock.click().catch(() => {});
    await page.waitForTimeout(1_000);
    for (const name of SELECTORS.settingsNames) {
      const item = page.getByRole("menuitem", { name: new RegExp(name) }).first();
      if ((await item.count()) > 0) {
        await item.click().catch(() => {});
        break;
      }
    }
    await page.waitForTimeout(2_000);
    const dialog = page.locator(SELECTORS.dialogCss).first();
    const visible = await dialog
      .waitFor({ state: "visible", timeout: 8_000 })
      .then(() => true)
      .catch(() => false);
    return visible ? dialog : null;
  }

  /** 変更を起こさない操作だけを行う: 安全なタブと、閉じている開閉部品を開く (最大数まで) */
  private async exploreSafe(page: Page): Promise<void> {
    const tabs = await page
      .getByRole("tab")
      .all()
      .catch(() => []);
    for (const tab of tabs.slice(0, 12)) {
      const name =
        (await tab.getAttribute("aria-label").catch(() => null)) ??
        (await tab.textContent().catch(() => null)) ??
        "";
      if (!isSafeAction(name)) continue;
      await tab.click({ timeout: 2_000 }).catch(() => {});
      await page.waitForTimeout(600);
    }
    const expanders = (
      await page
        .locator('[aria-expanded="false"]')
        .all()
        .catch(() => [])
    ).slice(0, 12);
    let opened = 0;
    for (const el of expanders) {
      if (opened >= 5) break;
      const name =
        (await el.getAttribute("aria-label").catch(() => null)) ??
        (await el.textContent().catch(() => null)) ??
        "";
      if (!isSafeAction(name)) continue;
      if (
        await el
          .click({ timeout: 2_000 })
          .then(() => true)
          .catch(() => false)
      )
        opened++;
      await page.waitForTimeout(400);
    }
  }

  /**
   * qt-muse record: 画面とタブを1つずつ開き、起きた要求 (値を含まない形) と
   * ボタン・メニューの名前を dir/record.json に書き出す。
   * ロックは1画面ごとに取って放す (見回りの status を長く止めないため)。
   * 押すのは変更を起こさない操作だけ (record.ts の isSafeAction)。
   */
  async record(
    dir: string,
    lockPath: string | null = null,
  ): Promise<{ ok: true; screens: number; requests: number; dir: string }> {
    const screens: ScreenRecord[] = [];
    const discovered = new Map<string, string>();

    const runSegment = async (
      screen: string,
      fn: (page: Page) => Promise<{ path: string | null; ui: CollectedUi; note?: string }>,
    ): Promise<void> => {
      const lock = lockPath ? await acquireLock(lockPath) : null;
      const bucket: RecordedRequest[] = [];
      const pending = new Set<Promise<void>>();
      try {
        const page = await this.open();
        attachCapture(page, bucket, pending);
        try {
          // 1画面で詰まっても全体が止まらないよう、画面ごとに上限を設ける
          const result = await Promise.race([
            fn(page),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("segment_timeout")), 75_000),
            ),
          ]);
          await page.waitForTimeout(600);
          // 長く開いたままの応答 (ストリーミング等) は待たずに打ち切る
          await Promise.race([
            Promise.allSettled([...pending]),
            new Promise((resolve) => setTimeout(resolve, 2_500)),
          ]);
          for (const link of result.ui.links) {
            try {
              const u = new URL(link.href);
              if (u.origin === MUSE_BASE_URL && link.name) discovered.set(link.name, u.pathname);
            } catch {
              // 解釈できないリンクは使わない
            }
          }
          screens.push({
            screen,
            path: result.path,
            ui_names: dedupeNames(result.ui.names),
            requests: dedupeRequests(bucket),
            ...(result.note ? { note: result.note } : {}),
          });
        } finally {
          // 閉じる処理で詰まってもロックを持ち続けないよう上限を設ける
          await Promise.race([this.close(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
        }
      } catch (err) {
        screens.push({
          screen,
          path: null,
          ui_names: [],
          requests: dedupeRequests(bucket),
          note: `failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        lock?.release();
        // 途中経過も残す (詰まった画面の次から再開しやすくするため)
        try {
          mkdirSync(dir, { recursive: true });
          writeFileSync(
            join(dir, "record.json"),
            `${JSON.stringify({ recorded_at: new Date().toISOString(), screens }, null, 2)}\n`,
          );
        } catch {
          // 書き出しの失敗は次の画面で再試行する
        }
      }
    };

    const gotoCollect = async (
      page: Page,
      path: string,
      explore = true,
    ): Promise<{ path: string; ui: CollectedUi }> => {
      await page.goto(`${MUSE_BASE_URL}${path}`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2_500);
      if (explore) await this.exploreSafe(page);
      const ui = await collectUi(page);
      return { path: sanitizeUrlPath(page.url()), ui };
    };

    // ホーム (サイドバーのリンクの発見もここで行う)
    await runSegment("home", async (page) => gotoCollect(page, "/"));

    for (const plan of PAGE_SCREENS) {
      if (plan.id === "home") continue;
      await runSegment(plan.id, async (page) => {
        if (plan.id === "search" || plan.id === "side-chats") {
          await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(2_500);
          // 検索とサイドチャットはホームの部品を開くだけにする (スレッド行は押さない。
          // 長いスレッドを開くと名前の収集が膨大になるため)
          if (plan.id === "search") {
            const loc = page
              .locator('button[aria-label="検索"], button[aria-label="Search"]')
              .first();
            if ((await loc.count()) > 0) {
              await loc.click({ timeout: 3_000 }).catch(() => {});
              await page.waitForTimeout(1_200);
            }
          }
          const toggle = page.locator(`[aria-label="${SELECTORS.sideChatsLabel}"]`).first();
          if (plan.id === "side-chats" && (await toggle.count()) > 0) {
            await toggle.click({ timeout: 3_000 }).catch(() => {});
            await page.waitForTimeout(1_200);
          }
          return { path: sanitizeUrlPath(page.url()), ui: await collectUi(page) };
        }
        const found = plan.names
          .map((n) => discovered.get(n))
          .find((p): p is string => p !== undefined);
        const target = found ?? plan.paths[0] ?? "/";
        const result = await gotoCollect(page, target);
        return { ...result, note: found ? undefined : "link_not_found_used_candidate_path" };
      });
    }

    // ファイルや記憶が見える場所の探し: 発見したリンクの名前から探す
    await runSegment("files", async (page) => {
      const hit = [...discovered.entries()].find(([name]) =>
        /ファイル|記憶|メモリ|file|memory/i.test(name),
      );
      if (!hit) {
        await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(2_000);
        return {
          path: sanitizeUrlPath(page.url()),
          ui: await collectUi(page),
          note: "no_file_or_memory_link_found",
        };
      }
      const result = await gotoCollect(page, hit[1]);
      return {
        ...result,
        note: `via_link_name_shape: ${/ファイル|記憶|メモリ/.test(hit[0]) ? "ja" : "en"}`,
      };
    });

    for (const plan of SETTINGS_SCREENS) {
      await runSegment(plan.id, async (page) => {
        await page.goto(MUSE_BASE_URL, { waitUntil: "domcontentloaded" });
        await page.waitForTimeout(2_500);
        const dialog = await this.openSettings(page);
        if (!dialog) {
          return { path: null, ui: await collectUi(page), note: "settings_dialog_not_found" };
        }
        // 設定の節の名前は、節を開けなくても一覧として集める
        const sectionNames = await collectUi(page, SELECTORS.dialogCss);
        let clicked = false;
        for (const name of plan.names) {
          const candidates = [
            dialog.getByRole("tab", { name: new RegExp(name) }).first(),
            dialog.getByRole("button", { name: new RegExp(name) }).first(),
            dialog.getByRole("menuitem", { name: new RegExp(name) }).first(),
          ];
          for (const loc of candidates) {
            if ((await loc.count()) > 0) {
              await loc.click({ timeout: 3_000 }).catch(() => {});
              clicked = true;
              break;
            }
          }
          if (clicked) break;
        }
        await page.waitForTimeout(1_500);
        if (plan.id === "settings-permissions") {
          for (const tabName of PERMISSION_TAB_NAMES) {
            const tab = dialog.getByRole("tab", { name: new RegExp(tabName) }).first();
            if ((await tab.count()) > 0 && isSafeAction(tabName)) {
              await tab.click({ timeout: 2_000 }).catch(() => {});
              await page.waitForTimeout(800);
            }
          }
        }
        const ui = await collectUi(page, SELECTORS.dialogCss);
        return {
          path: sanitizeUrlPath(page.url()),
          ui: { names: [...sectionNames.names, ...ui.names], links: ui.links },
          note: clicked ? undefined : "section_not_found",
        };
      });
    }

    const output: RecordOutput = { recorded_at: new Date().toISOString(), screens };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "record.json"), `${JSON.stringify(output, null, 2)}\n`);
    return {
      ok: true,
      screens: screens.length,
      requests: screens.reduce((n, s) => n + s.requests.length, 0),
      dir,
    };
  }
}
