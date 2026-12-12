import {
  type ConsoleAgendaItem,
  type ConsoleSnapshot,
  askAboutText,
  explanationsFor,
  pendingAskRefs,
} from "@quartetto/core/pure/console";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleHelp,
  LoaderCircle,
  PencilLine,
} from "lucide-react";
import * as React from "react";
import { AttachmentImages, AttachmentThumb } from "./attachments.js";
import { LinkedText } from "./linked-text.js";
import { Markdown } from "./markdown.js";
import { ProjectMark } from "./project-mark.js";
import {
  buildViewModel,
  parseDecisionContent,
  parseDecisionOption,
  projectDisplayName,
} from "./view.js";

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

  const undo = () => {
    if (!banner) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    const id = banner.id;
    decidedRef.current.delete(id);
    setBanner(null);
    setStates((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setCursorId(id);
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

/** CN-29: 判断のカード。1件ずつ出し、選んで「決める」で answer を送る */
export function DecisionStack({
  snapshot,
  now,
  variant = "panel",
  session,
}: {
  snapshot: ConsoleSnapshot;
  now: Date;
  variant?: "panel" | "sheet";
  session?: DecisionSession;
}) {
  const vm = buildViewModel(snapshot, now);
  const questions = vm.questions;
  const local = useDecisionSession(questions);
  const {
    bundleIds,
    states,
    decidedAnswers,
    currentId,
    position,
    total,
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
  } = session ?? local;
  // 決めたものの表示 (スナップショットの束 + ここで決めたもの)。既定は閉じたまま
  const [doneOpen, setDoneOpen] = React.useState(false);
  const decidedItems = decidedIds
    .map((id) => vm.decidedQuestions.find((q) => q.id === id) ?? questions.find((q) => q.id === id))
    .filter((q) => q !== undefined);
  const projectFor = (q: ConsoleAgendaItem) => {
    const p = parseDecisionContent(q.content);
    return (
      (snapshot.projects ?? []).find((x) => x.name === p.projectName) ??
      (snapshot.projects ?? []).find((x) => x.id === q.ref)
    );
  };

  const bannerEl = banner ? (
    <output className="decision-banner">
      <span className="decision-banner-icon">
        <CircleCheck size={16} />
      </span>
      <span className="decision-banner-text">
        <strong>{banner.answer}</strong> と伝えました · 次の判断へ
      </span>
      <button
        type="button"
        className="decision-undo"
        data-action="unanswer"
        data-ref={banner.id}
        onClick={undo}
      >
        取り消す
      </button>
    </output>
  ) : null;

  const current = questions.find((q) => q.id === currentId);
  if (!current) {
    // FIX-56: 最後の1件を決めたら、帯と「判断待ちはありません」だけを出す
    if (!banner && decidedIds.length === 0) return null;
    return (
      <div className={`decision-stack${variant === "sheet" ? " sheet" : ""}`}>
        {bannerEl}
        <div className="decision-empty">判断待ちはありません</div>
      </div>
    );
  }
  // FIX-61: 番号は束モデルの i / N (session が数える)
  const parsed = parseDecisionContent(current.content);
  const explanations = explanationsFor(snapshot.conversation ?? [], current.id);
  // 印は会話の状態が正本 (伝言が届き、説明がまだ無い間)。押した直後の楽観表示として
  // session の askedIds も見るが、説明が付いたら外す
  const asking =
    explanations.length === 0 &&
    (pendingAskRefs(snapshot.conversation ?? []).has(current.id) || askedIds.includes(current.id));
  const project =
    snapshot.projects.find((p) => p.name === parsed.projectName) ??
    snapshot.projects.find((p) => p.id === current.ref);
  const chipName = project ? projectDisplayName(project) : (parsed.projectName ?? "判断");
  const options = current.options.map(parseDecisionOption);
  const answerText =
    selection === "free"
      ? freeText.trim()
      : selection !== null
        ? (options[selection]?.text ?? "")
        : "";
  const canDecide = selection === "free" ? freeText.trim() !== "" : selection !== null;
  const rest = restIds
    .map((id) => questions.find((q) => q.id === id))
    .filter((q) => q !== undefined);

  return (
    <div className={`decision-stack${variant === "sheet" ? " sheet" : ""}`}>
      {/* FIX-56: 帯は次のカードの上に重ねて出す。カードはすぐ次へ進む */}
      {bannerEl}
      {/* FIX-56: カードは判断ごとに作り直す。決めるボタンの DOM を次のカードと
          使い回すと、client の伝言送信 (document の click で data-* を読む) が
          次の判断の ref と空の text を拾ってしまう */}
      <article className="decision-card" key={current.id}>
        <div className="decision-head">
          <span className="decision-chip">
            <ProjectMark project={project} seed={chipName} />
            {chipName}
          </span>
          <span className="decision-count">
            {position} / {total}
          </span>
        </div>
        <div className="decision-progress" aria-hidden="true">
          {bundleIds.map((id) => {
            // FIX-61: 決めたものは塗り、あとでは薄い塗り、いま見ているものは塗りで太く、まだは灰
            // 「詳しく聞く」も決めたことにはしないので、あとでと同じ薄い塗りにする
            const asked =
              states[id] !== "decided" &&
              (askedIds.includes(id) || pendingAskRefs(snapshot.conversation ?? []).has(id));
            const cls =
              states[id] === "decided"
                ? "filled"
                : states[id] === "later" || asked
                  ? id === current.id
                    ? "later current"
                    : "later"
                  : id === current.id
                    ? "filled current"
                    : undefined;
            return <span key={id} className={cls} />;
          })}
        </div>
        <h3 className="decision-q">
          <LinkedText text={parsed.question} />
        </h3>
        {parsed.supplement ? (
          <div className="decision-sup">
            <Markdown>{parsed.supplement}</Markdown>
          </div>
        ) : null}
        <AttachmentImages attachments={current.attachments} className="decision-attachments" />
        {asking ? (
          <span className="ask-pending-chip" data-ask-pending={current.id}>
            <LoaderCircle size={12} className="spin" />
            詳しく聞いています
          </span>
        ) : null}
        {explanations.map((ex) => (
          <div className="ask-explanation" data-ask-explanation={current.id} key={ex.id}>
            <div className="ask-explanation-label">Conductor からの説明</div>
            <Markdown>{ex.text ?? ""}</Markdown>
            <AttachmentImages attachments={ex.attachments} className="decision-attachments" />
          </div>
        ))}
        <div className="decision-options">
          {options.map((opt, i) => (
            <button
              type="button"
              key={`${opt.label}-${i}`}
              aria-pressed={selection === i}
              className={`decision-option${selection === i ? " selected" : ""}`}
              data-decision-option={i}
              onClick={() => setSelection(i)}
            >
              <span className="decision-radio" aria-hidden="true" />
              <span className="decision-option-label">{opt.label}</span>
              {opt.recommended ? <span className="decision-rec">おすすめ</span> : null}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={selection === "free"}
            className={`decision-option free${selection === "free" ? " selected" : ""}`}
            data-decision-free
            onClick={() => setSelection("free")}
          >
            <span className="decision-radio" aria-hidden="true" />
            <span className="decision-option-label">
              <PencilLine size={15} /> 自分で書く
            </span>
          </button>
          {selection === "free" ? (
            <textarea
              className="decision-free-input"
              data-decision-free-input
              rows={3}
              value={freeText}
              placeholder="答えを書く"
              aria-label="答えを書く"
              onChange={(e) => setFreeText((e.target as HTMLTextAreaElement).value)}
            />
          ) : null}
        </div>
        <div className="decision-foot">
          <button type="button" className="decision-later" data-decision-later onClick={later}>
            あとで
          </button>
          <button
            type="button"
            className="decision-ask"
            data-ask-about={current.id}
            disabled={asking}
            onClick={() => {
              ask();
              window.dispatchEvent(
                new CustomEvent("qt-menu-action", {
                  detail: {
                    action: "note",
                    ref: current.id,
                    text: askAboutText(parsed.question),
                  },
                }),
              );
            }}
          >
            <CircleHelp size={16} /> 詳しく聞く
          </button>
          <button
            type="button"
            className="decision-decide"
            data-action="answer"
            data-ref={current.id}
            data-text={answerText}
            disabled={!canDecide}
            onClick={() => decide(current.id, answerText)}
          >
            決める <ArrowRight size={16} />
          </button>
        </div>
      </article>
      {rest.length > 0 || decidedItems.length > 0 ? (
        <div className="decision-lists">
          {rest.length > 0 ? (
            <>
              <div className="decision-list-head">このあと {rest.length} 件</div>
              <div className="decision-rest">
                {rest.map((q) => (
                  <div key={q.id} className="decision-rest-item">
                    <span className="decision-rest-mark">
                      <ProjectMark
                        project={projectFor(q)}
                        seed={parseDecisionContent(q.content).projectName ?? "判断"}
                      />
                    </span>
                    {(q.attachments ?? []).length > 0 ? (
                      <AttachmentThumb
                        className="decision-rest-thumb"
                        id={(q.attachments ?? [])[0]?.id ?? ""}
                      />
                    ) : null}
                    <button
                      type="button"
                      className="decision-rest-title"
                      data-decision-rest={q.id}
                      onClick={() => jumpTo(q.id)}
                    >
                      {parseDecisionContent(q.content).question}
                    </button>
                    <ChevronRight size={16} className="decision-rest-chevron" />
                  </div>
                ))}
              </div>
            </>
          ) : null}
          {decidedItems.length > 0 ? (
            <>
              <button
                type="button"
                className="decision-done-toggle"
                data-decision-done-toggle="true"
                aria-expanded={doneOpen}
                onClick={() => setDoneOpen((v) => !v)}
              >
                <span className="decision-done-check">
                  <Check size={16} />
                </span>
                <span className="decision-done-label">決めた {decidedItems.length} 件</span>
                <ChevronDown
                  size={16}
                  className={`decision-rest-chevron${doneOpen ? " open" : ""}`}
                />
              </button>
              {doneOpen ? (
                <div className="decision-rest">
                  {decidedItems.map((q) => (
                    <div key={q.id} className="decision-rest-item decided">
                      <span className="decision-rest-mark">
                        <ProjectMark
                          project={projectFor(q)}
                          seed={parseDecisionContent(q.content).projectName ?? "判断"}
                        />
                      </span>
                      {(q.attachments ?? []).length > 0 ? (
                        <AttachmentThumb
                          className="decision-rest-thumb"
                          id={(q.attachments ?? [])[0]?.id ?? ""}
                        />
                      ) : null}
                      <span className="decision-rest-title decided">
                        {parseDecisionContent(q.content).question}
                      </span>
                      {decidedAnswers[q.id] ? (
                        <span className="decision-rest-answer">{decidedAnswers[q.id]}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
