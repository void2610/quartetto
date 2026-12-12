import * as React from "react";

interface Page<Item, Cursor, Counts> {
  items: Item[];
  next_cursor: Cursor | null;
  counts?: Counts | null;
}

interface State<Item, Cursor, Counts> {
  items: Item[];
  next: Cursor | null;
  counts: Counts | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

function initial<Item, Cursor, Counts>(): State<Item, Cursor, Counts> {
  return { items: [], next: null, counts: null, loading: true, loadingMore: false, error: null };
}

/** 読み込み条件を閉じ込めた関数を useCallback で渡す。条件を変えたら前の応答は捨てる */
export function useCursorList<Item, Cursor, Counts = never>(
  load: (cursor?: Cursor) => Promise<Page<Item, Cursor, Counts>>,
) {
  const [state, setState] = React.useState(initial<Item, Cursor, Counts>);
  const pending = React.useRef(false);
  const generation = React.useRef(0);

  const request = React.useCallback(
    async (cursor?: Cursor, refresh = false) => {
      const id = generation.current;
      const first = cursor === undefined;
      pending.current = true;
      // 件数は最初のページだけに付く。条件を変えても次の件数が来るまでタブの数字を保つ
      if (!refresh)
        setState((s) =>
          first
            ? { ...initial<Item, Cursor, Counts>(), counts: s.counts }
            : { ...s, loadingMore: true, error: null },
        );
      try {
        const page = await load(cursor);
        if (generation.current !== id) return;
        setState((s) => ({
          items: first ? page.items : [...s.items, ...page.items],
          next: page.next_cursor,
          counts: first ? (page.counts ?? null) : s.counts,
          loading: false,
          loadingMore: false,
          error: null,
        }));
      } catch (err) {
        if (generation.current !== id) return;
        const error = err instanceof Error ? err.message : String(err);
        setState((s) => ({
          ...s,
          counts: first ? null : s.counts,
          loading: false,
          loadingMore: false,
          error,
        }));
      } finally {
        if (generation.current === id) pending.current = false;
      }
    },
    [load],
  );

  React.useEffect(() => {
    void request();
    return () => {
      generation.current += 1;
    };
  }, [request]);

  const loadMore = () => {
    if (state.next != null && !pending.current) void request(state.next);
  };
  const reload = () => {
    // 同じ一覧の再取得では行を残し、追加読み込みの古い応答だけを破棄する。
    generation.current += 1;
    void request(undefined, true);
  };
  return { state, loadMore, reload };
}

export function MoreButton({
  loading,
  onClick,
  ...props
}: {
  loading: boolean;
  onClick: () => void;
  "data-agenda-more"?: boolean;
  "data-artifacts-more"?: boolean;
}) {
  return (
    <button type="button" className="art-more-btn" {...props} disabled={loading} onClick={onClick}>
      {loading ? "読み込み中…" : "もっと見る"}
    </button>
  );
}
