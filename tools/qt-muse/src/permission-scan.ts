// 許可の求めが別のサイドチャットに出ている場合に、一覧の行を開いて1つずつ確かめる走査 (2026-12-12 診断: 行にも開いた会話にも印が無い)

/** 一覧の行1件。current はいま開いているスレッド */
export interface ThreadRowRef {
  title: string;
  current: boolean;
}

/** 走査に要る画面操作。driver が Playwright で、テストがフィクスチャで実装する */
export interface OtherThreadProbe<T> {
  rows(): Promise<ThreadRowRef[]>;
  open(row: ThreadRowRef): Promise<void>;
  /** 開いたスレッドで確かめる。見つかれば値、無ければ null。例外はそのまま伝える */
  check(row: ThreadRowRef): Promise<T | null>;
  /** 走査の前 (元のスレッド) の表示に戻す */
  restore(): Promise<void>;
}

/** 走査する行の上限。診断の画面では一覧は10行だった */
export const SIDE_CHAT_SCAN_LIMIT = 15;

/** 時間切れで元の表示に戻すのを待つ上限。戻せなくても結果は返す */
const RESTORE_TIMEOUT_MS = 5_000;

const TIMED_OUT = Symbol("timed-out");

/** ms 以内に終わらなければ TIMED_OUT。ms が有限でなければそのまま待つ */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  if (!Number.isFinite(ms)) return promise;
  if (ms <= 0) return TIMED_OUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // 時間切れで置いていった操作が後で失敗しても、未処理の例外にしない
    promise.catch(() => {});
  }
}

export type ThreadRecheck<T> =
  | { kind: "found"; title: string; value: T }
  | { kind: "missing" }
  | { kind: "timeout" };

/** 見出しの合う行だけを開いて check し、終わったら元の表示に戻す。控えの本文が古くないか確かめるため */
export async function recheckThreadByTitle<T>(
  probe: OtherThreadProbe<T>,
  title: string,
  timeoutMs: number = Number.POSITIVE_INFINITY,
): Promise<ThreadRecheck<T>> {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => deadline - Date.now();
  let opened = false;
  try {
    const rowsResult = await within(probe.rows(), remaining());
    if (rowsResult === TIMED_OUT) return { kind: "timeout" };
    const row =
      rowsResult.find((r) => r.title === title && !r.current) ??
      rowsResult.find((r) => r.title === title);
    if (!row) return { kind: "missing" };
    if (!row.current) {
      opened = true;
      if ((await within(probe.open(row), remaining())) === TIMED_OUT) return { kind: "timeout" };
    }
    const value = await within(probe.check(row), remaining());
    if (value === TIMED_OUT) return { kind: "timeout" };
    return value === null ? { kind: "missing" } : { kind: "found", title: row.title, value };
  } finally {
    // 開いていないときは元の表示のままなので戻さない
    if (opened) {
      await within(
        probe.restore().catch(() => {}),
        Number.isFinite(timeoutMs) ? RESTORE_TIMEOUT_MS : Number.POSITIVE_INFINITY,
      ).catch(() => {});
    }
  }
}

/**
 * 開いているスレッド以外の行を順に開いて check し、終わったら元の表示に戻す。
 * timeoutMs を付けると、その時間を超えたらそこまでの結果 (見つかっていなければ
 * null) で返し、プロファイルを握り続けない。approve・deny の走査は付けない。
 */
export async function scanOtherThreads<T>(
  probe: OtherThreadProbe<T>,
  limit: number = SIDE_CHAT_SCAN_LIMIT,
  timeoutMs: number = Number.POSITIVE_INFINITY,
): Promise<{ title: string; value: T } | null> {
  const deadline = Date.now() + timeoutMs;
  const remaining = () => deadline - Date.now();
  try {
    const rowsResult = await within(probe.rows(), remaining());
    if (rowsResult === TIMED_OUT) return null;
    const rows = rowsResult.filter((r) => !r.current && r.title).slice(0, limit);
    for (const row of rows) {
      if (remaining() <= 0) return null;
      if ((await within(probe.open(row), remaining())) === TIMED_OUT) return null;
      const value = await within(probe.check(row), remaining());
      if (value === TIMED_OUT) return null;
      if (value !== null) return { title: row.title, value };
    }
    return null;
  } finally {
    // 戻すのに失敗しても、見つけた結果や元の例外を潰さない。
    // 時間切れのときも戻しは試みるが、待ちは RESTORE_TIMEOUT_MS までにする
    await within(
      probe.restore().catch(() => {}),
      Number.isFinite(timeoutMs) ? RESTORE_TIMEOUT_MS : Number.POSITIVE_INFINITY,
    ).catch(() => {});
  }
}
