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

/** 開いているスレッド以外の行を順に開いて check し、終わったら元の表示に戻す */
export async function scanOtherThreads<T>(
  probe: OtherThreadProbe<T>,
  limit: number = SIDE_CHAT_SCAN_LIMIT,
): Promise<{ title: string; value: T } | null> {
  const rows = (await probe.rows()).filter((r) => !r.current && r.title).slice(0, limit);
  try {
    for (const row of rows) {
      await probe.open(row);
      const value = await probe.check(row);
      if (value !== null) return { title: row.title, value };
    }
    return null;
  } finally {
    // 戻すのに失敗しても、見つけた結果や元の例外を潰さない
    await probe.restore().catch(() => {});
  }
}
