// 記憶の画面 (Memory.dc.html)。人間は記憶を書き換えず、足す・消すか、見直しに答えるか整理役に指示を出す
import type {
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleMemoryWaitingItem,
  ConsoleOrganizerInfo,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import {
  ArrowRight,
  Check,
  Copy,
  LoaderCircle,
  Menu,
  MoreHorizontal,
  PenLine,
  Plus,
  Quote,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import * as React from "react";
import {
  type CtxMenuItem,
  CtxTarget,
  copyWithToast,
  showToast,
  useCtxMenu,
  useUndoableDelete,
} from "./context-menu.js";
import {
  MEMORY_ADD_KINDS,
  type MemoryFilter,
  type MemoryTab,
  REVIEW_KIND_LABELS,
  type ReviewSegment,
  buildReviewAnswer,
  groupMemories,
  memoryDate,
  memoryFilterOptions,
  memoryKindLabel,
  memoryScopeLabel,
  memorySourceLabel,
  nextReviewBundle,
  nextReviewId,
  organizerFacts,
  reviewOptions,
  reviewProgress,
  reviewQuestion,
  reviewWhy,
  waitingKindLabel,
} from "./memory-view.js";
import { projectDisplayName } from "./view.js";

export interface MemoryViewProps {
  projects: readonly ConsoleProjectItem[];
  /** 左の一覧と同じ見直しの件数 (中身を引く前のタブに出す)。変わったら引き直す */
  reviewCount: number;
  onLoad: () => Promise<ConsoleMemoryData>;
  onAnswer: (id: string, answer: ConsoleMemoryReviewAnswer) => Promise<void>;
  onInstruction: (memoryId: string, text: string) => Promise<void>;
  onAdd: (input: ConsoleMemoryCreate) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** 「いま整理する」: Hub の POST /v1/dreaming/run を呼ぶ。失敗したら HTTP の状態を文言にした Error を投げる */
  onDreamingRun: () => Promise<void>;
}

// 手本の split は 1440px の形。右の列 (420px) と左の一覧が並びきらない幅では、手本の tabs の形にする
const SPLIT_QUERY = "(min-width: 1100px)";

function useMediaQuery(query: string): boolean {
  const get = () => typeof window !== "undefined" && (window.matchMedia?.(query).matches ?? false);
  const [matches, setMatches] = React.useState(get);
  React.useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function MemoryView({
  projects,
  reviewCount,
  onLoad,
  onAnswer,
  onInstruction,
  onAdd,
  onDelete,
  onDreamingRun,
}: MemoryViewProps) {
  const [data, setData] = React.useState<ConsoleMemoryData | null>(null);
  const [tab, setTab] = React.useState<MemoryTab>("review");
  const [currentId, setCurrentId] = React.useState<string | null>(null);
  const [bundle, setBundle] = React.useState<string[] | null>(null);
  const [doneIds, setDoneIds] = React.useState<string[]>([]);
  const [openId, setOpenId] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState(false);
  const split = useMediaQuery(SPLIT_QUERY);
  const screenRef = React.useRef<HTMLDivElement>(null);
  const reviewColRef = React.useRef<HTMLDivElement>(null);
  // 下の「残り」から選んでも、選んだカードが見える位置に戻す
  const showReview = (id: string | null) => {
    setCurrentId(id);
    screenRef.current?.scrollTo?.({ top: 0 });
    // 並べる形では右の列がそれだけで送られるので、その列も頭に戻す
    reviewColRef.current?.scrollTo?.({ top: 0 });
  };
  const reload = React.useCallback(async () => {
    try {
      setData(await onLoad());
    } catch (err) {
      showToast(`記憶を読み込めませんでした（${errorText(err)}）`);
    }
  }, [onLoad]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 見直しの件数が変わったら引き直す
  React.useEffect(() => {
    void reload();
  }, [reload, reviewCount]);

  const memories = data?.memories ?? [];
  const reviews = data?.reviews ?? [];
  const waiting = data?.waiting ?? [];
  const active = memories.filter((m) => m.status === "active");
  const replaced = memories.filter((m) => m.status === "superseded");
  const counts = {
    review: data ? reviews.length : reviewCount,
    active: active.length,
    replaced: replaced.length,
  };
  const reviewKey = reviews.map((r) => r.id).join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: 見直しの並びが変わったときだけ束を確かめる
  React.useEffect(() => {
    if (!data) return;
    const openIds = reviews.map((r) => r.id);
    const allDone =
      bundle !== null && bundle.length > 0 && bundle.every((id) => doneIds.includes(id));
    setBundle(nextReviewBundle(bundle, openIds, doneIds));
    if (allDone) setDoneIds([]);
  }, [data, reviewKey]);
  const bundleIds = bundle ?? reviews.map((r) => r.id);
  const firstPending = bundleIds.find(
    (id) => !doneIds.includes(id) && reviews.some((r) => r.id === id),
  );
  const current =
    reviews.find((r) => r.id === currentId && !doneIds.includes(r.id)) ??
    reviews.find((r) => r.id === firstPending) ??
    reviews.find((r) => !doneIds.includes(r.id)) ??
    null;
  const progress = current ? reviewProgress(bundleIds, doneIds, current.id) : null;
  const opened = openId ? (memories.find((m) => m.id === openId) ?? null) : null;
  const tabIndex = tab === "review" ? 0 : tab === "all" ? 1 : 2;

  const pickTab = (next: MemoryTab) => {
    setTab(next);
    setOpenId(null);
  };
  const undoable = useUndoableDelete();
  // 確かめずにその場で一覧から外す。戻せる知らせの6秒を過ぎてから送り、送れなければ読み直して戻す
  const remove = (id: string) => {
    const index = data?.memories.findIndex((m) => m.id === id) ?? -1;
    const target = index >= 0 ? data?.memories[index] : undefined;
    undoable.request({
      message: "記憶を消しました",
      remove: () => {
        setData((prev) =>
          prev ? { ...prev, memories: prev.memories.filter((m) => m.id !== id) } : prev,
        );
        if (openId === id) setOpenId(null);
      },
      restore: () => {
        if (!target) return;
        setData((prev) => {
          if (!prev || prev.memories.some((m) => m.id === id)) return prev;
          const at = Math.min(index, prev.memories.length);
          return {
            ...prev,
            memories: [...prev.memories.slice(0, at), target, ...prev.memories.slice(at)],
          };
        });
      },
      commit: () => onDelete(id),
      onFailure: () => reload(),
    });
  };

  const reviewBody =
    data && !current ? (
      <p className="mem-empty">見直しはありません</p>
    ) : current ? (
      <ReviewSection
        key={current.id}
        review={current}
        progress={progress ?? { pos: 1, total: 1, segments: ["current"] }}
        reviews={reviews}
        memories={memories}
        projects={projects}
        onPick={showReview}
        onAnswer={async (answer) => {
          const next = nextReviewId(reviews, current.id);
          await onAnswer(current.id, answer);
          setDoneIds((prev) => [...prev, current.id]);
          showReview(next);
          await reload();
        }}
      />
    ) : null;
  const showReviewCol = split || tab === "review";
  const showListCol = split || tab !== "review";

  return (
    <div className="mem-screen" data-memory-screen ref={screenRef}>
      <div
        className={`mem-inner${split ? " is-split" : ""}`}
        data-memory-layout={split ? "split" : "tabs"}
      >
        <div className="mem-phone-bar">
          <button
            type="button"
            className="mem-hamburger"
            data-hamburger
            aria-label="メニューを開く"
          >
            <Menu size={20} strokeWidth={1.8} />
          </button>
        </div>
        <header className="mem-head">
          <h1>記憶</h1>
          <p>
            Conductor
            が覚えている決まりと事実です。食い違いや重なりは整理役が洗い出して「見直し」に出し、あなたの指示を受けて整理役が直します。
          </p>
        </header>
        {split ? null : (
          <div className="panel-tabs mem-tabs" role="tablist" aria-label="記憶の表示">
            <span className="panel-tab-pill" data-index={tabIndex} aria-hidden="true" />
            {(
              [
                ["review", `見直し ${counts.review}`],
                ["all", `すべて ${counts.active}`],
                ["replaced", `置き換え済み ${counts.replaced}`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                className={`panel-tab${tab === key ? " is-active" : ""}`}
                aria-selected={tab === key}
                data-memory-tab={key}
                onClick={() => pickTab(key)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div className="mem-body">
          {showReviewCol ? (
            <div className="mem-review-col" data-memory-review-col ref={reviewColRef}>
              {split ? (
                <div className="mem-review-head">
                  <h2>見直し</h2>
                  <span>{counts.review}</span>
                </div>
              ) : null}
              {data ? (
                <OrganizerCard
                  organizer={data.organizer ?? null}
                  onRun={async () => {
                    await onDreamingRun();
                    await reload();
                  }}
                />
              ) : null}
              {reviewBody}
              {waiting.length > 0 ? (
                <WaitingSection waiting={waiting} memories={memories} onOpen={setOpenId} />
              ) : null}
            </div>
          ) : null}
          {showListCol ? (
            <div className="mem-list-col" data-memory-list-col>
              <MemoryList
                key={split ? "split" : tab}
                list={split || tab === "all" ? active : replaced}
                replaced={split ? replaced : []}
                all={memories}
                projects={projects}
                adding={adding}
                onAddOpen={split || tab === "all" ? () => setAdding((v) => !v) : null}
                onOpen={setOpenId}
                onDelete={(id) => void remove(id)}
              />
            </div>
          ) : null}
        </div>
      </div>
      {opened ? (
        <MemoryDetail
          memory={opened}
          all={memories}
          sent={waiting.filter((w) => w.memory_ids.includes(opened.id))}
          projects={projects}
          onClose={() => setOpenId(null)}
          onDelete={() => void remove(opened.id)}
          onInstruction={async (memoryId, text) => {
            await onInstruction(memoryId, text);
            await reload();
          }}
        />
      ) : null}
      {adding ? (
        <MemoryAddPanel
          projects={projects}
          onClose={() => setAdding(false)}
          onAdd={async (input) => {
            await onAdd(input);
            setAdding(false);
            if (!split) pickTab("all");
            await reload();
          }}
        />
      ) : null}
    </div>
  );
}

/** 見直しの列の頭の整理役のカード (Memory.dc.html)。項目と「いま整理する」だけを置く */
export function OrganizerCard({
  organizer,
  onRun,
}: {
  organizer: ConsoleOrganizerInfo | null;
  onRun: () => Promise<void>;
}) {
  const [running, setRunning] = React.useState(false);
  const [failed, setFailed] = React.useState<string | null>(null);
  const facts = organizerFacts(organizer, new Date());
  const run = async () => {
    if (running) return;
    setRunning(true);
    setFailed(null);
    try {
      await onRun();
    } catch (err) {
      const msg = errorText(err);
      setFailed(/^\d+$/.test(msg) ? `HTTP ${msg}` : msg);
    } finally {
      setRunning(false);
    }
  };
  return (
    <section className="mem-card mem-organizer" aria-label="整理役" data-organizer-card>
      <dl className="mem-organizer-facts" aria-live="polite">
        {facts.map((f) => (
          <div key={f.label} className="mem-organizer-fact">
            <dt>{f.label}</dt>
            <dd>
              <span>{f.value}</span>
              {f.chip ? <span className="mem-chip">{f.chip}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
      {failed ? (
        <output className="mem-organizer-failed" aria-live="polite" data-organizer-failed>
          <span>洗い出せませんでした（{failed}）。</span>
          <span>もう一度押してください</span>
        </output>
      ) : null}
      <button
        type="button"
        className="mem-organizer-run"
        data-organizer-run
        disabled={running}
        aria-disabled={running}
        onClick={() => void run()}
      >
        {running ? (
          <LoaderCircle size={16} strokeWidth={2} className="spin" />
        ) : (
          <Sparkles size={16} strokeWidth={1.8} />
        )}
        {running ? "洗い出しています" : "いま整理する"}
      </button>
    </section>
  );
}

function CheckBox({ on }: { on: boolean }) {
  return (
    <span className={`mem-check${on ? " is-on" : ""}`} aria-hidden="true">
      <Check size={12} strokeWidth={3} />
    </span>
  );
}

function ReviewSection({
  review,
  progress,
  reviews,
  memories,
  projects,
  onPick,
  onAnswer,
}: {
  review: ConsoleMemoryReviewItem;
  progress: { pos: number; total: number; segments: ReviewSegment[] };
  reviews: readonly ConsoleMemoryReviewItem[];
  memories: readonly ConsoleMemoryItem[];
  projects: readonly ConsoleProjectItem[];
  onPick: (id: string) => void;
  onAnswer: (answer: ConsoleMemoryReviewAnswer) => Promise<void>;
}) {
  const options = reviewOptions(review);
  const [choice, setChoice] = React.useState<string>(options[0]?.key ?? "keep");
  const [checked, setChecked] = React.useState<string[]>(review.memory_ids);
  const [instruction, setInstruction] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const freeRef = React.useRef<HTMLTextAreaElement>(null);
  const { pos, total } = progress;
  const targets = review.memory_ids.flatMap((id) => {
    const m = memories.find((x) => x.id === id);
    return m ? [m] : [];
  });
  const rest = reviews.filter((r) => r.id !== review.id);
  const toggle = (id: string) =>
    setChecked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const decide = async () => {
    const answer = buildReviewAnswer(review, choice, instruction, checked);
    if (!answer) {
      if (choice === "free") freeRef.current?.focus();
      return;
    }
    setSending(true);
    try {
      await onAnswer(answer);
    } catch (err) {
      showToast(`送れませんでした（${errorText(err)}）`);
      setSending(false);
    }
  };
  const later = () => {
    const next = nextReviewId(reviews, review.id);
    if (next) onPick(next);
  };
  return (
    <>
      <article className="mem-card" aria-label={`見直し ${pos} / ${total}`} data-review={review.id}>
        <div className="mem-card-top">
          <span className="mem-chip">{REVIEW_KIND_LABELS[review.kind]}</span>
          <span className="mem-chip">{memoryScopeLabel(review.scope, projects)}</span>
          <span className="mem-spacer" />
          <span className="mem-pos">
            {pos} / {total}
          </span>
        </div>
        <div className="mem-progress" aria-hidden="true">
          {progress.segments.map((seg, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 区切りは束の並びそのもので、入れ替わらない
            <span key={i} className={seg === "todo" ? undefined : `is-${seg}`} />
          ))}
        </div>
        <h3 className="mem-question">{reviewQuestion(review)}</h3>
        <p className="mem-why">{reviewWhy(review)}</p>
        {review.kind === "conflict" ? (
          <div className="mem-pair">
            {targets.slice(0, 2).map((m, i) => (
              <section
                key={m.id}
                className="mem-pair-item"
                aria-label={`${i === 0 ? "古い" : "新しい"}の記憶`}
              >
                <div className="mem-pair-head">
                  <span className="mem-pair-label">{i === 0 ? "古い" : "新しい"}</span>
                  <span>
                    · {memoryKindLabel(m.kind)} · {memoryDate(m.created_at)}
                  </span>
                </div>
                <p>{m.content}</p>
                {m.quote ? (
                  <div className="mem-pair-quote">
                    <Quote size={14} strokeWidth={2} />
                    <span>あなたの発言「{m.quote}」</span>
                  </div>
                ) : null}
              </section>
            ))}
          </div>
        ) : null}
        {review.kind === "overlap" ? (
          <>
            <div className="mem-checks">
              {targets.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: チェックは手本の形で描くので button で組む
                  role="checkbox"
                  aria-checked={checked.includes(m.id)}
                  className="mem-check-row"
                  data-memory-check={m.id}
                  onClick={() => toggle(m.id)}
                >
                  <CheckBox on={checked.includes(m.id)} />
                  <span className="mem-check-text">{m.content}</span>
                  <span className="mem-check-date">{memoryDate(m.created_at)}</span>
                </button>
              ))}
            </div>
            {review.proposal ? (
              <div className="mem-proposal">
                <span>整理役のまとめた文</span>
                <p>{review.proposal}</p>
              </div>
            ) : null}
          </>
        ) : null}
        {review.kind === "empty" ? (
          <div className="mem-checks">
            {targets.map((m) => (
              <button
                key={m.id}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: チェックは手本の形で描くので button で組む
                role="checkbox"
                aria-checked={checked.includes(m.id)}
                className="mem-check-row is-tall"
                data-memory-check={m.id}
                onClick={() => toggle(m.id)}
              >
                <CheckBox on={checked.includes(m.id)} />
                <span className="mem-check-body">
                  <span className="mem-check-text">{m.content}</span>
                  <span className="mem-check-sub">
                    {m.quote ? `あなたの発言「${m.quote}」 · ` : ""}
                    {memoryDate(m.created_at)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
        {review.kind === "stale" && targets[0] ? (
          <>
            <section className="mem-stale" aria-label="古くなった記憶">
              <span className="mem-stale-meta">
                {memoryKindLabel(targets[0].kind)} · {memoryDate(targets[0].created_at)}
              </span>
              <span className="mem-stale-text">{targets[0].content}</span>
            </section>
            <section className="mem-proposal" aria-label="整理役の見立て">
              <span>整理役の見立て</span>
              <p>{review.why}</p>
            </section>
          </>
        ) : null}
        <div className="mem-options" role="radiogroup" aria-label="選択肢">
          {options.map((o) => (
            <button
              key={o.key}
              type="button"
              // biome-ignore lint/a11y/useSemanticElements: ラジオは手本の形で描くので button で組む
              role="radio"
              aria-checked={choice === o.key}
              className={`mem-option${choice === o.key ? " is-on" : ""}`}
              data-review-choice={o.key}
              onClick={() => setChoice(o.key)}
            >
              <span className="mem-radio" aria-hidden="true">
                <span />
              </span>
              <span className="mem-option-text">
                <span className="mem-option-label">{o.label}</span>
                <span className="mem-option-sub">{o.sub}</span>
              </span>
            </button>
          ))}
          <button
            type="button"
            // biome-ignore lint/a11y/useSemanticElements: ラジオは手本の形で描くので button で組む
            role="radio"
            aria-checked={choice === "free"}
            className={`mem-option mem-free${choice === "free" ? " is-on" : ""}`}
            data-review-choice="free"
            onClick={() => {
              setChoice("free");
              requestAnimationFrame(() => freeRef.current?.focus());
            }}
          >
            <PenLine size={18} strokeWidth={1.8} />
            <span className="mem-free-label">自分で書く</span>
          </button>
          {choice === "free" ? (
            <>
              <label htmlFor={`free-${review.id}`} className="sr-only">
                自分で書く
              </label>
              <textarea
                id={`free-${review.id}`}
                ref={freeRef}
                className="mem-free-input"
                rows={3}
                placeholder="整理役への指示を書いてください（整理役が読んで記憶を直します）"
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
              />
            </>
          ) : null}
        </div>
        {review.kind === "conflict" && choice === "merge" && review.proposal ? (
          <div className="mem-proposal">
            <span>整理役がまとめ直した文</span>
            <p>{review.proposal}</p>
          </div>
        ) : null}
        <div className="mem-actions">
          <button type="button" className="mem-later" onClick={later}>
            あとで
          </button>
          <span className="mem-spacer" />
          <button
            type="button"
            className="mem-decide"
            data-review-decide
            disabled={sending}
            onClick={() => void decide()}
          >
            決める
            <ArrowRight size={16} strokeWidth={2} />
          </button>
        </div>
      </article>
      {rest.length > 0 ? (
        <>
          <div className="mem-rest-head">残り {rest.length} 件</div>
          <div className="mem-rest">
            {rest.map((r) => (
              <button key={r.id} type="button" data-review-rest={r.id} onClick={() => onPick(r.id)}>
                <span className="mem-rest-kind">{REVIEW_KIND_LABELS[r.kind]}</span>
                <span className="mem-rest-title">{r.title}</span>
              </button>
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}

function memoryMenuItems(
  memory: ConsoleMemoryItem,
  open: () => void,
  remove: () => void,
): CtxMenuItem[] {
  return [
    { label: "開く", icon: <ArrowRight size={18} />, onSelect: open },
    {
      label: "本文をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(memory.content),
    },
    {
      label: "削除",
      icon: <Trash2 size={18} />,
      danger: true,
      separatorBefore: true,
      onSelect: remove,
    },
  ];
}

/** 記憶を足す1枚。右から出し (スマホは下から)、本文・種類・範囲を選んで足す */
function MemoryAddPanel({
  projects,
  onClose,
  onAdd,
}: {
  projects: readonly ConsoleProjectItem[];
  onClose: () => void;
  onAdd: (input: ConsoleMemoryCreate) => Promise<void>;
}) {
  const [kind, setKind] = React.useState<ConsoleMemoryCreate["kind"]>("decision");
  const [scope, setScope] = React.useState("global");
  const [text, setText] = React.useState("");
  const [sending, setSending] = React.useState(false);
  useEscape(onClose);
  const places = [
    { key: "global", label: "全体" },
    ...projects.map((p) => ({ key: p.id, label: projectDisplayName(p) })),
  ];
  const send = async () => {
    const content = text.trim();
    if (!content || sending) return;
    setSending(true);
    try {
      await onAdd({ content, kind, scope });
      showToast("記憶を足しました");
    } catch (err) {
      showToast(`足せませんでした（${errorText(err)}）`);
      setSending(false);
    }
  };
  return (
    <div className="mem-detail-wrap">
      <button type="button" className="mem-detail-scrim" aria-label="閉じる" onClick={onClose} />
      {/* biome-ignore lint/a11y/useSemanticElements: 横から出る1枚は aside で組み、開閉は state で持つ */}
      <aside className="mem-detail" role="dialog" aria-label="記憶を足す">
        <form
          className="mem-add"
          data-memory-add
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="mem-detail-top">
            <h2 className="mem-add-title">記憶を足す</h2>
            <span className="mem-spacer" />
            <button
              type="button"
              className="mem-detail-close"
              aria-label="閉じる"
              onClick={onClose}
            >
              <X size={18} strokeWidth={1.8} />
            </button>
          </div>
          <label htmlFor="memory-add-text" className="mem-field">
            <span className="mem-detail-cap">本文</span>
            <textarea
              id="memory-add-text"
              className="mem-textarea"
              rows={5}
              placeholder="例: PR のマージは人間が行う"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="mem-field">
            <span className="mem-detail-cap">種類</span>
            <div className="mem-seg" role="radiogroup" aria-label="種類">
              {MEMORY_ADD_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: ラジオは手本の形で描くので button で組む
                  role="radio"
                  aria-checked={kind === k}
                  className={`mem-seg-item${kind === k ? " is-on" : ""}`}
                  onClick={() => setKind(k)}
                >
                  {memoryKindLabel(k)}
                </button>
              ))}
            </div>
          </div>
          <div className="mem-field">
            <span className="mem-detail-cap">範囲</span>
            <div className="mem-chips" role="radiogroup" aria-label="範囲">
              {places.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  // biome-ignore lint/a11y/useSemanticElements: ラジオは手本の形で描くので button で組む
                  role="radio"
                  aria-checked={scope === p.key}
                  className={`mem-filter${scope === p.key ? " is-on" : ""}`}
                  onClick={() => setScope(p.key)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <div className="mem-actions mem-panel-foot">
            <button type="button" className="mem-later" onClick={onClose}>
              やめる
            </button>
            <span className="mem-spacer" />
            <button type="submit" className="mem-decide" data-memory-add-send disabled={sending}>
              足す
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}

function useEscape(onClose: () => void) {
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

/** 整理役が直すのを待っている指示。答えるカードにはせず、送った文と対象の記憶を一覧の行の形で出す */
function WaitingSection({
  waiting,
  memories,
  onOpen,
}: {
  waiting: readonly ConsoleMemoryWaitingItem[];
  memories: readonly ConsoleMemoryItem[];
  onOpen: (id: string) => void;
}) {
  const name = "整理役が直すのを待っている";
  return (
    <section className="mem-group" aria-label={name} data-memory-waiting>
      <div className="mem-group-head">
        <span className="mem-group-name">{name}</span>
        <span className="mem-group-count">{waiting.length}</span>
      </div>
      {waiting.map((w, i) => {
        const targets = w.memory_ids.flatMap((id) => {
          const m = memories.find((x) => x.id === id);
          return m ? [m] : [];
        });
        const first = targets[0];
        return (
          <div
            key={w.id}
            className={`mem-row${i % 2 === 1 ? " is-tinted" : ""}`}
            data-memory-waiting-row={w.id}
          >
            <button
              type="button"
              className="mem-row-main"
              disabled={!first}
              onClick={() => first && onOpen(first.id)}
            >
              <span className="mem-row-text">{w.instruction ?? w.title}</span>
              <span className="mem-row-meta">
                <span className="mem-row-kind">{waitingKindLabel(w.kind)}</span>
                <span>{memoryDate(w.answered_at)}</span>
                <span>
                  · 対象「{first ? first.content : w.title}」
                  {targets.length > 1 ? ` ほか ${targets.length - 1} 件` : ""}
                </span>
              </span>
            </button>
          </div>
        );
      })}
    </section>
  );
}

function MemoryList({
  list,
  replaced,
  all,
  projects,
  adding,
  onAddOpen,
  onOpen,
  onDelete,
}: {
  list: readonly ConsoleMemoryItem[];
  /** 並べる形で「置き換え済みも出す」を押したときに足す記憶。空ならそのボタンを出さない */
  replaced: readonly ConsoleMemoryItem[];
  all: readonly ConsoleMemoryItem[];
  projects: readonly ConsoleProjectItem[];
  adding: boolean;
  /** 検索欄の右の「記憶を足す」。null なら出さない */
  onAddOpen: (() => void) | null;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const [filter, setFilter] = React.useState<MemoryFilter>({ query: "", place: null, kind: null });
  const [withReplaced, setWithReplaced] = React.useState(false);
  const shown = withReplaced ? [...list, ...replaced] : list;
  const options = memoryFilterOptions(shown, projects);
  const groups = groupMemories(shown, all, projects, filter);
  const menu = useCtxMenu();
  const chip = (label: string, on: boolean, onClick: () => void) => (
    <button
      key={label}
      type="button"
      aria-pressed={on}
      className={`mem-filter${on ? " is-on" : ""}`}
      onClick={onClick}
    >
      {label}
    </button>
  );
  return (
    <>
      <div className="mem-filters">
        <label htmlFor="memory-search" className="sr-only">
          記憶を探す
        </label>
        <div className="mem-search-row">
          <div className="mem-search">
            <Search size={16} strokeWidth={2} />
            <input
              id="memory-search"
              type="search"
              placeholder="言葉で探す"
              value={filter.query}
              onChange={(e) => setFilter({ ...filter, query: e.target.value })}
            />
          </div>
          {onAddOpen ? (
            <button
              type="button"
              className="mem-add-open"
              aria-expanded={adding}
              data-memory-add-open
              onClick={onAddOpen}
            >
              <Plus size={16} strokeWidth={2} />
              記憶を足す
            </button>
          ) : null}
        </div>
        {chip("すべての場所", filter.place === null, () => setFilter({ ...filter, place: null }))}
        {options.places.map((p) =>
          chip(p, filter.place === p, () => setFilter({ ...filter, place: p })),
        )}
        {chip("すべての種類", filter.kind === null, () => setFilter({ ...filter, kind: null }))}
        {options.kinds.map((k) =>
          chip(memoryKindLabel(k), filter.kind === k, () => setFilter({ ...filter, kind: k })),
        )}
        {replaced.length > 0
          ? chip("置き換え済みも出す", withReplaced, () => setWithReplaced((v) => !v))
          : null}
      </div>
      {groups.map((g) => (
        <section key={g.name} className="mem-group" aria-label={g.name}>
          <div className="mem-group-head">
            <span className="mem-group-name">{g.name}</span>
            <span className="mem-group-count">{g.rows.length}</span>
          </div>
          {g.rows.map((row, i) => {
            const m = row.memory;
            const items = memoryMenuItems(
              m,
              () => onOpen(m.id),
              () => onDelete(m.id),
            );
            return (
              <CtxTarget key={m.id} label="記憶のメニュー" excerpt={m.content} items={items}>
                <div
                  className={`mem-row${i % 2 === 1 ? " is-tinted" : ""}${m.status === "superseded" ? " is-replaced" : ""}`}
                >
                  <button
                    type="button"
                    className="mem-row-main"
                    data-memory-row={m.id}
                    onClick={() => onOpen(m.id)}
                  >
                    <span className="mem-row-text">{m.content}</span>
                    <span className="mem-row-meta">
                      <span className="mem-row-kind">{memoryKindLabel(m.kind)}</span>
                      <span>{memoryDate(m.created_at)}</span>
                      <span>· {memorySourceLabel(m.source_kind)}</span>
                      {row.replacedByDate ? (
                        <span>· {row.replacedByDate} の記憶に置き換え</span>
                      ) : null}
                    </span>
                    {m.status === "superseded" && m.change_reason ? (
                      <span className="mem-row-reason" data-memory-reason={m.id}>
                        理由：{m.change_reason}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="mem-row-more"
                    aria-label="記憶のメニュー"
                    aria-haspopup="menu"
                    onClick={(e) => {
                      const anchor = e.currentTarget as HTMLElement;
                      const rect = anchor.getBoundingClientRect();
                      menu.open({
                        items,
                        label: "記憶のメニュー",
                        excerpt: m.content,
                        x: rect.right - 224,
                        y: rect.bottom,
                        sheet: window.matchMedia?.("(pointer: coarse)").matches ?? false,
                        anchor,
                      });
                    }}
                  >
                    <MoreHorizontal size={18} strokeWidth={1.8} />
                  </button>
                </div>
              </CtxTarget>
            );
          })}
        </section>
      ))}
    </>
  );
}

function MemoryDetail({
  memory,
  all,
  sent,
  projects,
  onClose,
  onDelete,
  onInstruction,
}: {
  memory: ConsoleMemoryItem;
  all: readonly ConsoleMemoryItem[];
  /** この記憶へ送り、整理役がまだ直していない指示 */
  sent: readonly ConsoleMemoryWaitingItem[];
  projects: readonly ConsoleProjectItem[];
  onClose: () => void;
  onDelete: () => void;
  onInstruction: (memoryId: string, text: string) => Promise<void>;
}) {
  const [text, setText] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const old = memory.supersedes ? (all.find((m) => m.id === memory.supersedes) ?? null) : null;
  useEscape(onClose);
  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await onInstruction(memory.id, body);
      setText("");
      showToast("整理役に送りました");
    } catch (err) {
      showToast(`送れませんでした（${errorText(err)}）`);
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="mem-detail-wrap">
      <button type="button" className="mem-detail-scrim" aria-label="閉じる" onClick={onClose} />
      {/* biome-ignore lint/a11y/useSemanticElements: 横から出る1枚は aside で組み、開閉は state で持つ */}
      <aside className="mem-detail" role="dialog" aria-label="記憶を開いたところ">
        <div className="mem-detail-top">
          <span className="mem-chip">{memoryKindLabel(memory.kind)}</span>
          <span className="mem-chip">{memoryScopeLabel(memory.scope, projects)}</span>
          <span className="mem-spacer" />
          <button
            type="button"
            className="mem-detail-delete"
            data-memory-detail-delete
            onClick={onDelete}
          >
            <Trash2 size={16} strokeWidth={1.8} />
            削除
          </button>
          <button type="button" className="mem-detail-close" aria-label="閉じる" onClick={onClose}>
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>
        <p className="mem-detail-text">{memory.content}</p>
        {memory.quote ? (
          <section className="mem-detail-quote" aria-label="元の発言">
            <span className="mem-detail-cap">元の発言 · {memoryDate(memory.created_at)}</span>
            <span className="mem-detail-quote-text">「{memory.quote}」</span>
            <a href="#/conductor">会話で開く</a>
          </section>
        ) : null}
        {old ? (
          <section className="mem-detail-old" aria-label="置き換えの流れ">
            <span className="mem-detail-cap">置き換えた記憶</span>
            <div className="mem-detail-old-box">
              <RotateCcw size={16} strokeWidth={2} />
              <span>
                <span className="mem-detail-old-text">{old.content}</span>
                <span className="mem-detail-old-date">
                  {memoryDate(old.created_at)}
                  {old.status === "superseded" ? " · 置き換え済み" : ""}
                </span>
                {old.change_reason ? (
                  <span className="mem-detail-old-reason" data-memory-detail-reason>
                    理由：{old.change_reason}
                  </span>
                ) : null}
              </span>
            </div>
          </section>
        ) : null}
        {sent.length > 0 ? (
          <section className="mem-detail-sent" aria-label="整理役に送った指示">
            <span className="mem-detail-cap">整理役に送った指示</span>
            {sent.map((w) => (
              <div key={w.id} className="mem-detail-sent-item" data-memory-detail-sent={w.id}>
                <span className="mem-detail-sent-text">{w.instruction ?? w.title}</span>
                <span className="mem-detail-sent-meta">
                  <span className="mem-detail-sent-state">整理役の返事待ち</span>
                  <span>{memoryDate(w.answered_at)}</span>
                </span>
              </div>
            ))}
          </section>
        ) : null}
        <form
          className="mem-instruct"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <label htmlFor="memory-instruction" className="mem-field">
            <span className="mem-detail-cap">この記憶について整理役に指示する</span>
            <textarea
              id="memory-instruction"
              className="mem-textarea"
              rows={3}
              placeholder="例: もう古いので外して / 〇〇の記憶とまとめて"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="mem-instruct-foot">
            <button
              type="submit"
              className="mem-decide"
              data-memory-instruction-send
              disabled={sending}
            >
              整理役に送る
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
