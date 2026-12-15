import type {
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleOrganizerChoice,
  ConsoleOrganizerInfo,
  ConsoleOrganizerSettings,
  ConsoleOrganizerSettingsResult,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import {
  ArrowRight,
  Check,
  ChevronDown,
  LoaderCircle,
  PenLine,
  Quote,
  Sparkles,
} from "lucide-react";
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
  nextDailyText,
  nextReviewId,
  organizerRelative,
  organizerRunSummary,
  reviewOptions,
  reviewQuestion,
  reviewWhy,
} from "./memory-view.js";

type OrganizerTriple = Pick<ConsoleOrganizerSettings, "agent_id" | "provider_id" | "host_id">;

const DEFAULT_SETTINGS: ConsoleOrganizerSettings = {
  agent_id: null,
  provider_id: null,
  host_id: null,
  updated_at: null,
};

/** プルダウンの値。組をそのまま文字列にして、選んだ組を保存へ渡す */
export function organizerChoiceKey(triple: OrganizerTriple): string {
  return JSON.stringify([triple.agent_id, triple.provider_id, triple.host_id]);
}

/** 「変更 HH:MM」の時刻 (日本時間) */
export function organizerChangedText(iso: string): string {
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Tokyo",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
  return `変更 ${time}`;
}

/** 見直しの列の頭の整理役のカード (OrganizerCard.dc.html)。担当が未設定の間も見直し候補は手動で探せる */
export function OrganizerCard({
  organizer,
  onRun,
  onSaveSettings,
}: {
  organizer: ConsoleOrganizerInfo | null;
  onRun: () => Promise<void>;
  onSaveSettings?: (input: OrganizerTriple) => Promise<ConsoleOrganizerSettingsResult>;
}) {
  const [running, setRunning] = React.useState(false);
  const [failed, setFailed] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const propSettings = organizer?.settings ?? DEFAULT_SETTINGS;
  const [settings, setSettings] = React.useState<ConsoleOrganizerSettings>(propSettings);
  const propKey = JSON.stringify(propSettings);
  // 読み直した設定が届いたら、カードの選択もそれに合わせる
  React.useEffect(() => {
    setSettings(JSON.parse(propKey) as ConsoleOrganizerSettings);
  }, [propKey]);
  const choices: ConsoleOrganizerChoice[] = organizer?.choices ?? [];
  const selectedKey = organizerChoiceKey(settings);
  const assigned = settings.agent_id !== null;
  const selectedChoice = choices.find((c) => organizerChoiceKey(c) === selectedKey);
  const waiting = selectedChoice !== undefined && !selectedChoice.available;
  const runFailed = organizer?.run_failed === true;
  const badge = running
    ? { kind: "running", label: "実行中" }
    : waiting
      ? { kind: "waiting", label: "待機中" }
      : runFailed
        ? { kind: "failed", label: "前回失敗" }
        : null;
  const now = new Date();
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
  const save = async (key: string) => {
    const [agent_id, provider_id, host_id] = JSON.parse(key) as [
      string | null,
      string | null,
      string | null,
    ];
    const next: OrganizerTriple = { agent_id, provider_id, host_id };
    if (organizerChoiceKey(next) === selectedKey || saving) return;
    const before = settings;
    setSettings({ ...next, updated_at: before.updated_at });
    setSaveError(null);
    if (!onSaveSettings) return;
    setSaving(true);
    try {
      const result = await onSaveSettings(next);
      if (result.ok) {
        setSettings(result.settings);
      } else {
        setSettings(before);
        setSaveError(result.error);
      }
    } catch (err) {
      setSettings(before);
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };
  const chip =
    organizer?.trigger === "daily" ? "日次" : organizer?.trigger === "now" ? "手動" : null;
  const showSummary =
    organizer !== null && (!runFailed || organizer.changed + organizer.reviews > 0);
  return (
    <section className="mem-card mem-organizer" aria-label="記憶の整理" data-organizer-card>
      <div className="mem-organizer-head">
        <h2>整理役</h2>
        <span className="mem-spacer" />
        {badge ? (
          <span
            className={`mem-organizer-badge is-${badge.kind}`}
            data-organizer-badge={badge.kind}
          >
            <span aria-hidden="true" />
            {badge.label}
          </span>
        ) : null}
      </div>
      <div className="mem-organizer-choice">
        <label htmlFor="organizer-worker">担当</label>
        <span className="mem-organizer-select">
          <select
            id="organizer-worker"
            data-organizer-select
            value={selectedKey}
            disabled={saving}
            onChange={(e) => void save(e.target.value)}
          >
            <option value={organizerChoiceKey(DEFAULT_SETTINGS)}>未設定</option>
            {choices.map((c) => (
              <option key={organizerChoiceKey(c)} value={organizerChoiceKey(c)}>
                {c.label}
              </option>
            ))}
          </select>
          <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" />
        </span>
        {settings.updated_at ? (
          <span className="mem-organizer-changed" data-organizer-changed>
            {organizerChangedText(settings.updated_at)}
          </span>
        ) : null}
      </div>
      {saveError ? (
        <output className="mem-organizer-failed" aria-live="polite" data-organizer-save-error>
          {saveError}
        </output>
      ) : null}
      <div className="mem-organizer-last" aria-live="polite">
        {organizer?.last_run_at ? (
          <p className="mem-organizer-last-line">
            <span className="mem-organizer-last-label">前回</span>
            <span>{organizerRelative(organizer.last_run_at, now)}</span>
            {chip ? <span className="mem-chip">{chip}</span> : null}
            {organizer.run_agent ? <span>{organizer.run_agent}</span> : null}
            {showSummary ? (
              <span>{organizerRunSummary(organizer.changed, organizer.reviews)}</span>
            ) : null}
            {runFailed ? (
              <span className="mem-organizer-run-failed" data-organizer-run-failed>
                {organizer.run_error ? `失敗（${organizer.run_error}）` : "失敗"}
              </span>
            ) : (
              <span>済み</span>
            )}
          </p>
        ) : null}
        <p className="mem-organizer-sub">
          {organizer?.last_run_at && organizer.added_since > 0 ? (
            <span className="mem-organizer-added">
              前回以降の追加 {organizer.added_since} 件<span aria-hidden="true"> · </span>
            </span>
          ) : null}
          {assigned ? `次回の自動整理 ${nextDailyText(now)}` : "担当を選ぶと自動で整理します"}
        </p>
      </div>
      {waiting && organizer?.waiting_reason ? (
        <p className="mem-organizer-waiting" data-organizer-waiting>
          {organizer.waiting_reason}
        </p>
      ) : null}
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
        {running ? "洗い出しています" : assigned ? "今すぐ整理" : "見直し候補を探す"}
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
      showToast(`送れませんでした（${errorText(err)}）`, "error");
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
                <span>統合案</span>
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
            <section className="mem-stale" aria-label="古い記憶">
              <span className="mem-stale-meta">
                {memoryKindLabel(targets[0].kind)} · {memoryDate(targets[0].created_at)}
              </span>
              <span className="mem-stale-text">{targets[0].content}</span>
            </section>
            <section className="mem-proposal" aria-label="見直しの理由">
              <span>見直しの理由</span>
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
                placeholder="修正したい内容を入力してください"
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
              />
            </>
          ) : null}
        </div>
        {review.kind === "conflict" && choice === "merge" && review.proposal ? (
          <div className="mem-proposal">
            <span>修正案</span>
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
