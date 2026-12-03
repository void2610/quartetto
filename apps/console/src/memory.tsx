// 記憶の画面 (Memory.dc.html)。人間は記憶を書き換えず、足す・消すか、見直しに答えるか整理役に指示を出す
import type {
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleMemoryWaitingItem,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import {
  ArrowRight,
  ArrowUp,
  Check,
  Copy,
  Menu,
  MoreHorizontal,
  PenLine,
  Plus,
  Quote,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import * as React from "react";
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
  reviewOptions,
  reviewProgress,
  reviewQuestion,
  waitingKindLabel,
} from "./memory-view.js";
import { type CtxMenuItem, CtxTarget, copyWithToast, showToast, useCtxMenu } from "./ui.js";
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
}: MemoryViewProps) {
  const [data, setData] = React.useState<ConsoleMemoryData | null>(null);
  const [tab, setTab] = React.useState<MemoryTab>("review");
  const [currentId, setCurrentId] = React.useState<string | null>(null);
  const [bundle, setBundle] = React.useState<string[] | null>(null);
  const [doneIds, setDoneIds] = React.useState<string[]>([]);
  const [openId, setOpenId] = React.useState<string | null>(null);
  const [adding, setAdding] = React.useState(false);
  const screenRef = React.useRef<HTMLDivElement>(null);
  // 下の「残り」から選んでも、選んだカードが見える位置に戻す
  const showReview = (id: string | null) => {
    setCurrentId(id);
    screenRef.current?.scrollTo?.({ top: 0 });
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
  // 確かめずにその場で一覧から外し、送れなければ読み直して戻す
  const remove = async (id: string) => {
    setData((prev) =>
      prev ? { ...prev, memories: prev.memories.filter((m) => m.id !== id) } : prev,
    );
    if (openId === id) setOpenId(null);
    try {
      await onDelete(id);
      showToast("記憶を削除しました");
    } catch (err) {
      showToast(`削除できませんでした（${errorText(err)}）`);
      await reload();
    }
  };

  return (
    <div className="mem-screen" data-memory-screen ref={screenRef}>
      <div className="mem-inner">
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
          <button
            type="button"
            className={`mem-filter mem-add-open${adding ? " is-on" : ""}`}
            aria-expanded={adding}
            data-memory-add-open
            onClick={() => setAdding((v) => !v)}
          >
            <Plus size={14} strokeWidth={2} />
            記憶を足す
          </button>
        </header>
        {adding ? (
          <MemoryAddForm
            projects={projects}
            onAdd={async (input) => {
              await onAdd(input);
              setAdding(false);
              pickTab("all");
              await reload();
            }}
          />
        ) : null}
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
        {tab === "review" ? (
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
          ) : null
        ) : (
          <MemoryList
            key={tab}
            list={tab === "all" ? active : replaced}
            all={memories}
            projects={projects}
            onOpen={setOpenId}
            onDelete={(id) => void remove(id)}
          />
        )}
        {tab === "review" && waiting.length > 0 ? (
          <WaitingSection waiting={waiting} memories={memories} onOpen={setOpenId} />
        ) : null}
      </div>
      {opened ? (
        <MemoryDetail
          memory={opened}
          all={memories}
          projects={projects}
          onClose={() => setOpenId(null)}
          onInstruction={onInstruction}
        />
      ) : null}
    </div>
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
        <p className="mem-why">{review.why}</p>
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

/** 記憶を足す欄。種類と範囲は絞り込みと同じボタン、本文は指示の欄と同じ入力欄で組む */
function MemoryAddForm({
  projects,
  onAdd,
}: {
  projects: readonly ConsoleProjectItem[];
  onAdd: (input: ConsoleMemoryCreate) => Promise<void>;
}) {
  const [kind, setKind] = React.useState<ConsoleMemoryCreate["kind"]>("decision");
  const [scope, setScope] = React.useState("global");
  const [text, setText] = React.useState("");
  const [sending, setSending] = React.useState(false);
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
    <form
      className="mem-instruct mem-add"
      aria-label="記憶を足す"
      data-memory-add
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <span className="mem-detail-cap">種類</span>
      <fieldset className="mem-filters" aria-label="種類">
        {MEMORY_ADD_KINDS.map((k) => chip(memoryKindLabel(k), kind === k, () => setKind(k)))}
      </fieldset>
      <span className="mem-detail-cap">範囲</span>
      <fieldset className="mem-filters" aria-label="範囲">
        {places.map((p) => chip(p.label, scope === p.key, () => setScope(p.key)))}
      </fieldset>
      <label htmlFor="memory-add-text" className="mem-detail-cap">
        本文
      </label>
      <div className="mem-instruct-box">
        <textarea
          id="memory-add-text"
          rows={2}
          placeholder="例: PR のマージは人間が行う"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" aria-label="記憶を足す" data-memory-add-send disabled={sending}>
          <ArrowUp size={16} strokeWidth={2.2} />
        </button>
      </div>
    </form>
  );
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
  all,
  projects,
  onOpen,
  onDelete,
}: {
  list: readonly ConsoleMemoryItem[];
  all: readonly ConsoleMemoryItem[];
  projects: readonly ConsoleProjectItem[];
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const [filter, setFilter] = React.useState<MemoryFilter>({ query: "", place: null, kind: null });
  const options = memoryFilterOptions(list, projects);
  const groups = groupMemories(list, all, projects, filter);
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
        {chip("すべての場所", filter.place === null, () => setFilter({ ...filter, place: null }))}
        {options.places.map((p) =>
          chip(p, filter.place === p, () => setFilter({ ...filter, place: p })),
        )}
        {chip("すべての種類", filter.kind === null, () => setFilter({ ...filter, kind: null }))}
        {options.kinds.map((k) =>
          chip(memoryKindLabel(k), filter.kind === k, () => setFilter({ ...filter, kind: k })),
        )}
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
  projects,
  onClose,
  onInstruction,
}: {
  memory: ConsoleMemoryItem;
  all: readonly ConsoleMemoryItem[];
  projects: readonly ConsoleProjectItem[];
  onClose: () => void;
  onInstruction: (memoryId: string, text: string) => Promise<void>;
}) {
  const [text, setText] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const old = memory.supersedes ? (all.find((m) => m.id === memory.supersedes) ?? null) : null;
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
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
              </span>
            </div>
          </section>
        ) : null}
        <form
          className="mem-instruct"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <label htmlFor="memory-instruction" className="mem-detail-cap">
            この記憶について整理役に指示する
          </label>
          <div className="mem-instruct-box">
            <textarea
              id="memory-instruction"
              rows={2}
              placeholder="例: もう古いので外して / 〇〇の記憶とまとめて"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button
              type="submit"
              aria-label="整理役に送る"
              data-memory-instruction-send
              disabled={sending}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
