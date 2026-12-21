import type {
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryReviewAnswer,
  ConsoleOrganizerSettingsResult,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { Menu } from "lucide-react";
// 記憶の登録、削除、見直し、修正依頼を管理する。
import * as React from "react";
import { showToast, useUndoableDelete } from "./context-menu.js";
import { MemoryAddPanel, MemoryDetail } from "./memory-editor.js";
import { errorText, useMediaQuery } from "./memory-hooks.js";
import { MemoryList, WaitingSection } from "./memory-list.js";
import { OrganizerCard, ReviewSection } from "./memory-review.js";
import { type MemoryTab, nextReviewBundle, nextReviewId, reviewProgress } from "./memory-view.js";

export { OrganizerCard } from "./memory-review.js";

export interface MemoryViewProps {
  projects: readonly ConsoleProjectItem[];
  /** 左の一覧と同じ見直しの件数 (中身を引く前のタブに出す)。変わったら引き直す */
  reviewCount: number;
  onLoad: () => Promise<ConsoleMemoryData>;
  onAnswer: (id: string, answer: ConsoleMemoryReviewAnswer) => Promise<void>;
  onApplied?: (id: string) => Promise<void>;
  onInstruction: (memoryId: string, text: string) => Promise<void>;
  onAdd: (input: ConsoleMemoryCreate) => Promise<void>;
  onDelete: (id: string, keepalive?: boolean) => Promise<void>;
  /** 「見直し候補を探す」: Hub の POST /v1/dreaming/run を呼ぶ。失敗したら HTTP の状態を文言にした Error を投げる */
  onDreamingRun: () => Promise<void>;
  /** 整理役の担当の保存。無ければプルダウンは出すだけ */
  onOrganizerSettingsSave?: (input: {
    agent_id: string | null;
    provider_id: string | null;
    host_id: string | null;
  }) => Promise<ConsoleOrganizerSettingsResult>;
}

// 手本の split は 1440px の形。右の列 (420px) と左の一覧が並びきらない幅では、手本の tabs の形にする
const SPLIT_QUERY = "(min-width: 1100px)";

export function MemoryView({
  projects,
  reviewCount,
  onLoad,
  onAnswer,
  onInstruction,
  onApplied,
  onAdd,
  onDelete,
  onDreamingRun,
  onOrganizerSettingsSave,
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
      showToast(`記憶を読み込めませんでした（${errorText(err)}）`, "error");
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
      commitOnLeave: () => void onDelete(id, true).catch(() => undefined),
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
            共有するルールや事実を管理します。矛盾や重複が見つかると、「見直し」に修正案が表示されます。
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
                  onSaveSettings={onOrganizerSettingsSave}
                  onRun={async () => {
                    await onDreamingRun();
                    await reload();
                  }}
                />
              ) : null}
              {reviewBody}
              {waiting.length > 0 ? (
                <WaitingSection
                  waiting={waiting}
                  memories={memories}
                  onOpen={setOpenId}
                  onApplied={
                    onApplied
                      ? async (id) => {
                          await onApplied(id);
                          await reload();
                        }
                      : undefined
                  }
                />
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
