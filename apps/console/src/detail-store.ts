/**
 * FIX-60: 詳細 (タスク / エージェント) の読み込みと保持。
 * 読み直しのたびに詳細を消すと、変化のたびに画面がスケルトンへ戻ってしまう。
 * 取った詳細は id ごとに覚えておき、読み直しの間も前の詳細を出し続ける。
 * スケルトンを出すのは「その id をまだ一度も持っていない」間だけ。
 */
export class DetailStore<D> {
  private cache = new Map<string, D>();
  private loading = new Map<string, symbol>();

  /** 覚えている詳細。無ければ null (まだ一度も取れていない) */
  get(id: string): D | null {
    return this.cache.get(id) ?? null;
  }

  /** その id を取りに行っている途中か */
  isLoading(id: string): boolean {
    return this.loading.has(id);
  }

  /** スケルトンを出すべきか: まだ持っておらず、取りに行っている間だけ */
  showsSkeleton(id: string): boolean {
    return !this.cache.has(id) && this.loading.has(id);
  }

  /**
   * 詳細を取りに行く。読み直しでは前の詳細を消さず、届いたら差し替える。
   * 取れなかった (null) ときは前の詳細をそのまま残す。
   */
  async load(id: string, fetcher: () => Promise<D | null>): Promise<void> {
    // ページの再表示と変更通知が重なっても、古い応答で表示を巻き戻さない
    const request = Symbol();
    this.loading.set(id, request);
    try {
      const detail = await fetcher();
      if (detail && this.loading.get(id) === request) this.cache.set(id, detail);
    } catch {
      // 取れなければ前の詳細のまま
    } finally {
      if (this.loading.get(id) === request) this.loading.delete(id);
    }
  }
}
