import type { ConsoleSnapshot } from "@quartetto/core/pure/console";
import * as React from "react";
import { onActionFailure } from "./console-actions.js";

/**
 * FIX-56 / FIX-61: 判断の進み具合 (束・済ませた記録・帯・選択) は AppView に1つだけ持つ。
 * DecisionStack はパネルとシートで作り直されるので、そこに持つとシートを
 * 閉じて開き直したときに記録が消え、答えた判断がまた出てしまう。
 *
 * FIX-61 の数え方 (束モデル): 「束」は画面の中で持つ (Hub の決めたものでは数えない)。
 * 束 = ページを開いた時点の判断待ち (created_at 順)。そのあと届いた判断は束の末尾に足す。
 * 右上は「i / N」: N は束の件数、i は束の中で済ませた数 (決めた + あとで) + 1。
 * 束のすべてを済ませたら、束をそのときの判断待ち (あとでにしたもの + 新しく届いたもの)
 * で作り直して i を 1 に戻す。ページを読み込み直したときも同じく作り直す。
 */
export interface DecisionSession {
  /** 束の id の並び (created_at 順 + 後から届いたものを末尾へ) */
  bundleIds: string[];
  /** 束の中で済ませたもの (id → 決めた / あとで) */
  states: Record<string, "decided" | "later">;
  /** ここで決めたものの答え (id → 答え) */
  decidedAnswers: Record<string, string>;
  /** いま見ている判断の id */
  currentId: string | null;
  /** i: 束の中で済ませた数 + 1 */
  position: number;
  /** N: 束の件数 */
  total: number;
  /** このあと: 束の中で、いま見ているもの以外のまだ済ませていないもの */
  restIds: string[];
  /** 束の中で決めたものの id (束の順) */
  decidedIds: string[];
  selection: number | "free" | null;
  freeText: string;
  banner: { id: string; answer: string } | null;
  /** 「詳しく聞く」を押したカードの id。答えたことにはせず、カードは残したまま印を付ける */
  askedIds: string[];
  setSelection: (next: number | "free" | null) => void;
  setFreeText: (next: string) => void;
  decide: (id: string, answer: string) => void;
  undo: () => void;
  later: () => void;
  ask: () => void;
  jumpTo: (id: string) => void;
}

export function useDecisionSession(questions: ConsoleSnapshot["agenda"]): DecisionSession {
  const sortedOpen = questions
    .slice()
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const openIds = sortedOpen.map((q) => q.id);
  const openKey = openIds.join(",");
  const [bundle, setBundle] = React.useState<string[] | null>(null);
  const [states, setStates] = React.useState<Record<string, "decided" | "later">>({});
  const [decidedAnswers, setDecidedAnswers] = React.useState<Record<string, string>>({});
  const [cursorId, setCursorId] = React.useState<string | null>(null);
  const [selection, setSelection] = React.useState<number | "free" | null>(null);
  const [freeText, setFreeText] = React.useState("");
  const [askedIds, setAskedIds] = React.useState<string[]>([]);
  const [banner, setBanner] = React.useState<{ id: string; answer: string } | null>(null);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  // この画面で決めたものは、Hub の反映が遅れても束へ戻さない
  const decidedRef = React.useRef<Set<string>>(new Set());

  // 束の初期化 (ページを開いた時点の判断待ち) と、後から届いた判断の末尾への追加
  // biome-ignore lint/correctness/useExhaustiveDependencies: open の並びが変わったときだけ確かめる
  React.useEffect(() => {
    setBundle((prev) => {
      if (prev === null) return openIds;
      const known = new Set(prev);
      const added = openIds.filter(
        (id) => !known.has(id) && states[id] === undefined && !decidedRef.current.has(id),
      );
      return added.length > 0 ? [...prev, ...added] : prev;
    });
  }, [openKey]);

  const bundleIds = bundle ?? openIds;
  const doneCount = bundleIds.filter((id) => states[id] !== undefined).length;
  const allDone = bundleIds.length > 0 && doneCount === bundleIds.length;

  // 束のすべてを済ませたら、そのときの判断待ちで束を作り直して 1 から始める
  // biome-ignore lint/correctness/useExhaustiveDependencies: 済ませ終わった瞬間だけ行う
  React.useEffect(() => {
    if (!allDone) return;
    const next = openIds.filter((id) => states[id] !== "decided");
    setBundle(next);
    setStates({});
    setDecidedAnswers({});
    setCursorId(null);
  }, [allDone, openKey]);

  React.useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const openSet = new Set(openIds);
  const pendingIds = bundleIds.filter((id) => states[id] === undefined && openSet.has(id));
  const currentId =
    cursorId !== null && pendingIds.includes(cursorId) ? cursorId : (pendingIds[0] ?? null);
  const position = Math.min(doneCount + 1, Math.max(bundleIds.length, 1));
  const restIds = pendingIds.filter((id) => id !== currentId);
  const decidedIds = bundleIds.filter((id) => states[id] === "decided");

  const resetChoice = () => {
    setSelection(null);
    setFreeText("");
  };

  const decide = (id: string, answer: string) => {
    decidedRef.current.add(id);
    setBanner({ id, answer });
    setStates((prev) => ({ ...prev, [id]: "decided" }));
    setDecidedAnswers((prev) => ({ ...prev, [id]: answer }));
    if (cursorId === id) setCursorId(null);
    resetChoice();
    if (timerRef.current) clearTimeout(timerRef.current);
    // 伝えた帯は5秒で消える。その間も次のカードは出たままにする
    timerRef.current = setTimeout(() => setBanner(null), 5000);
  };

  const reopen = React.useCallback((id: string) => {
    decidedRef.current.delete(id);
    setBanner((prev) => (prev?.id === id ? null : prev));
    // 最後の一件を決めた時点で束を作り直している場合もある
    setBundle((prev) => (prev && !prev.includes(id) ? [...prev, id] : prev));
    setStates((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  React.useEffect(
    () =>
      onActionFailure(({ action, ref }) => {
        if (!ref) return;
        if (action === "note")
          setAskedIds((prev) => (prev.includes(ref) ? prev.filter((id) => id !== ref) : prev));
        if (action === "answer" && decidedRef.current.has(ref)) reopen(ref);
        if (action === "unanswer") {
          decidedRef.current.add(ref);
          setStates((prev) => ({ ...prev, [ref]: "decided" }));
        }
      }),
    [reopen],
  );

  const undo = () => {
    if (!banner) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    reopen(banner.id);
    setCursorId(banner.id);
    resetChoice();
  };

  const later = () => {
    if (currentId === null) return;
    const id = currentId;
    setStates((prev) => ({ ...prev, [id]: "later" }));
    // 次にまだ済ませていないものを指す (無ければ導出の先頭に戻る)
    const after = bundleIds.filter((b) => b !== id && states[b] === undefined && openSet.has(b));
    setCursorId(after[0] ?? null);
    resetChoice();
  };

  const jumpTo = (id: string) => {
    setCursorId(id);
    resetChoice();
  };

  // 「詳しく聞く」: カードは答えずに残し、印だけを付ける。束の数え方は「あとで」と
  // 同じ (決めたことにはしない) なので states には入れず、区切りは薄い塗りにする
  const ask = () => {
    if (currentId === null) return;
    setAskedIds((prev) => (prev.includes(currentId) ? prev : [...prev, currentId]));
  };

  return {
    bundleIds,
    states,
    decidedAnswers,
    currentId,
    position,
    total: bundleIds.length,
    restIds,
    decidedIds,
    selection,
    freeText,
    banner,
    askedIds,
    setSelection,
    setFreeText,
    decide,
    undo,
    later,
    ask,
    jumpTo,
  };
}
