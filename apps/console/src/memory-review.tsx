import type {
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleOrganizerInfo,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { ArrowRight, Check, LoaderCircle, PenLine, Quote, Sparkles } from "lucide-react";
import * as React from "react";
import { showToast } from "./context-menu.js";
import { errorText } from "./memory-hooks.js";
import {
  REVIEW_KIND_LABELS,
  type ReviewSegment,
  buildReviewAnswer,
  memoryDate,
  memoryKindLabel,
  memoryScopeLabel,
  nextReviewId,
  organizerFacts,
  reviewOptions,
  reviewQuestion,
  reviewWhy,
} from "./memory-view.js";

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

export function ReviewSection({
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
