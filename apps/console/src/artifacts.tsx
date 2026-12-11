// 成果物の行 (ChatArtifacts.dc.html の作業カードの行・タスクの詳細) と成果物の画面 (Artifacts.dc.html・ArtifactsPhone.dc.html)
import {
  ARTIFACT_GROUPS,
  ARTIFACT_GROUP_LABELS,
  type ArtifactGroup,
  PR_STATE_LABELS,
  artifactHref,
  artifactKindLabel,
  artifactPlaceText,
  artifactTitle,
  groupArtifactsByDay,
  prStateOf,
} from "@quartetto/core/pure/artifact-view";
import type {
  ConsoleArtifactBrief,
  ConsoleArtifactCursor,
  ConsoleArtifactListItem,
  ConsoleArtifactPage,
  ConsoleArtifactQuery,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { routeHash } from "@quartetto/core/pure/console";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Film,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Inbox,
  Link as LinkIcon,
  MoreHorizontal,
} from "lucide-react";
import * as React from "react";
import { ProjectMark } from "./project-mark.js";
import { type CtxMenuItem, CtxTarget, copyWithToast, isCoarsePointer, useCtxMenu } from "./ui.js";
import { projectDisplayName, relativeText } from "./view.js";

type ArtifactLike = Pick<ConsoleArtifactBrief, "kind" | "ref" | "state">;

/** 行の丸のアイコンと色。PR は状態で色を変える (マージ済みは緑・開いているは青・閉じたは灰) */
function artifactIcon(a: ArtifactLike, size: number): { tone: string; icon: React.ReactNode } {
  if (a.kind === "pr") {
    const state = prStateOf(a.state);
    if (state === "merged") return { tone: "is-green", icon: <GitMerge size={size} /> };
    if (state === "closed") return { tone: "", icon: <GitPullRequestClosed size={size} /> };
    return { tone: "is-blue", icon: <GitPullRequest size={size} /> };
  }
  if (a.kind === "commit") return { tone: "", icon: <GitCommitHorizontal size={size} /> };
  if (a.kind === "video") return { tone: "", icon: <Film size={size} /> };
  return { tone: "", icon: <FileText size={size} /> };
}

const PR_CHIP_TONES = { merged: "chip-green", closed: "chip-gray", open: "chip-blue" } as const;

function externalLinkProps(href: string): { target?: string; rel?: string } {
  return href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" };
}

/**
 * 作業カードとタスクの詳細の成果物の1行。押すと成果物そのものを新しいタブで開く。
 * 開く先が作れないものは fallbackHref (タスク) へ移り、それも無ければ押せない行にする
 */
export function ArtifactLine({
  artifact,
  repo,
  now,
  extra,
  fallbackHref,
}: {
  artifact: ArtifactLike & Pick<ConsoleArtifactBrief, "title" | "created_at">;
  repo: string | null;
  now: Date;
  /** 2行目の時刻の前に足す1語 (タスクの詳細のブランチ) */
  extra?: string | null;
  fallbackHref?: string;
}) {
  const external = artifactHref(artifact.kind, artifact.ref, repo);
  const href = external ?? fallbackHref ?? null;
  const { tone, icon } = artifactIcon(artifact, 14);
  const title = artifactTitle(artifact);
  const meta = [
    artifactKindLabel(artifact.kind),
    artifactPlaceText(artifact.kind, artifact.ref, artifact.state, title),
    extra ?? null,
    relativeText(artifact.created_at, now),
  ]
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .join(" · ");
  const body = (
    <>
      <span className={`artifact-icon ${tone}`} aria-hidden="true">
        {icon}
      </span>
      <span className="artifact-main">
        <span className="artifact-title">{title}</span>
        <span className="artifact-sub">{meta}</span>
      </span>
      {href ? (
        <span className="artifact-go" aria-hidden="true">
          {external ? <ExternalLink size={14} /> : <ChevronRight size={14} />}
        </span>
      ) : null}
    </>
  );
  return href ? (
    <a className="artifact-row" href={href} data-artifact-row {...externalLinkProps(href)}>
      {body}
    </a>
  ) : (
    <div className="artifact-row" data-artifact-row>
      {body}
    </div>
  );
}

/** 作業カードの下の成果物 (最大3件と「ほか N 件をタスクで見る」) */
export function LeaseCardArtifacts({
  artifacts,
  total,
  taskId,
  repo,
  now,
}: {
  artifacts: readonly ConsoleArtifactBrief[];
  total: number;
  taskId: string;
  repo: string | null;
  now: Date;
}) {
  if (artifacts.length === 0) return null;
  const taskHref = routeHash({ kind: "task", taskId });
  const rest = total - artifacts.length;
  return (
    <div className="lease-artifacts" data-lease-artifacts={taskId}>
      {artifacts.map((a) => (
        <ArtifactLine key={a.id} artifact={a} repo={repo} now={now} fallbackHref={taskHref} />
      ))}
      {rest > 0 ? (
        <a className="lease-artifacts-more" href={taskHref}>
          ほか {rest} 件をタスクで見る
        </a>
      ) : null}
    </div>
  );
}

export interface ArtifactsViewProps {
  projects: readonly ConsoleProjectItem[];
  now: Date;
  onLoad: (query: ConsoleArtifactQuery) => Promise<ConsoleArtifactPage>;
}

interface ArtifactsState {
  items: ConsoleArtifactListItem[];
  counts: Record<ArtifactGroup, number> | null;
  next: ConsoleArtifactCursor | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

const INITIAL_STATE: ArtifactsState = {
  items: [],
  counts: null,
  next: null,
  loading: true,
  loadingMore: false,
  error: null,
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 成果物の画面 (左の一覧の「成果物」)。開いたときとタブ・絞り込みを変えたときだけ読む */
export function ArtifactsView({ projects, now, onLoad }: ArtifactsViewProps) {
  const [group, setGroup] = React.useState<ArtifactGroup>("report");
  const [projectId, setProjectId] = React.useState<string | null>(null);
  const [state, setState] = React.useState<ArtifactsState>(INITIAL_STATE);
  const requestRef = React.useRef(0);
  const api = useCtxMenu();

  React.useEffect(() => {
    const req = ++requestRef.current;
    setState((s) => ({ ...INITIAL_STATE, counts: s.counts }));
    onLoad({ group, project_id: projectId }).then(
      (page) => {
        if (req !== requestRef.current) return;
        setState({
          items: page.items,
          counts: page.counts,
          next: page.next_cursor,
          loading: false,
          loadingMore: false,
          error: null,
        });
      },
      (err: unknown) => {
        if (req !== requestRef.current) return;
        setState({ ...INITIAL_STATE, loading: false, error: errorText(err) });
      },
    );
  }, [group, projectId, onLoad]);

  const loadMore = () => {
    if (!state.next || state.loadingMore) return;
    const req = requestRef.current;
    setState((s) => ({ ...s, loadingMore: true, error: null }));
    onLoad({ group, project_id: projectId, cursor: state.next }).then(
      (page) => {
        if (req !== requestRef.current) return;
        setState((s) => ({
          ...s,
          items: [...s.items, ...page.items],
          next: page.next_cursor,
          loadingMore: false,
        }));
      },
      (err: unknown) => {
        if (req !== requestRef.current) return;
        setState((s) => ({ ...s, loadingMore: false, error: errorText(err) }));
      },
    );
  };

  const projectById = new Map(projects.map((p) => [p.id, p]));
  const selectedProject = projectId ? projectById.get(projectId) : undefined;
  const openProjectMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const anchor = e.currentTarget;
    const rect = anchor.getBoundingClientRect();
    const mark = (on: boolean) => (on ? <Check size={18} /> : <span style={{ width: 18 }} />);
    const items: CtxMenuItem[] = [
      {
        label: "すべてのプロジェクト",
        icon: mark(projectId === null),
        onSelect: () => setProjectId(null),
      },
      ...projects.map((p) => ({
        label: projectDisplayName(p),
        icon: mark(projectId === p.id),
        onSelect: () => setProjectId(p.id),
      })),
    ];
    api.open({
      items,
      label: "プロジェクトで絞る",
      x: rect.left,
      y: rect.bottom,
      sheet: isCoarsePointer(),
      anchor,
    });
  };

  const groups = groupArtifactsByDay(state.items, now);
  return (
    <div className="page-wrap artifacts-page" data-artifacts-view>
      <div className="page-inner artifacts-inner">
        <h1 className="task-title artifacts-heading">成果物</h1>
        <div className="artifacts-tools">
          <div className="art-seg" role="tablist" aria-label="成果物の種類">
            {ARTIFACT_GROUPS.map((g) => {
              const count = state.counts?.[g] ?? 0;
              return (
                <button
                  key={g}
                  type="button"
                  role="tab"
                  aria-selected={group === g}
                  className={`art-seg-item${group === g ? " is-on" : ""}`}
                  data-artifact-tab={g}
                  onClick={() => setGroup(g)}
                >
                  {ARTIFACT_GROUP_LABELS[g]}
                  {count > 0 ? ` ${count}` : ""}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className="art-project-chip"
            data-artifact-project
            aria-haspopup="menu"
            onClick={openProjectMenu}
          >
            {selectedProject ? projectDisplayName(selectedProject) : "すべてのプロジェクト"}
            <ChevronDown size={14} />
          </button>
        </div>
        {state.loading ? (
          <div className="art-list" aria-busy="true" aria-label="読み込み中">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="art-sk" aria-hidden="true">
                <div className="sk" style={{ width: 36, height: 36, borderRadius: 999 }} />
                <div className="art-sk-lines">
                  <div className="sk" style={{ width: "62%", height: 14 }} />
                  <div className="sk" style={{ width: "38%", height: 12 }} />
                </div>
              </div>
            ))}
          </div>
        ) : state.items.length === 0 && !state.error ? (
          <div className="empty-state">
            <Inbox size={24} />
            <span>{ARTIFACT_GROUP_LABELS[group]}はまだありません</span>
          </div>
        ) : (
          <div className="art-list">
            {groups.map((day) => (
              <section key={day.label} className="art-day" aria-label={day.label}>
                <h2 className="art-day-label">{day.label}</h2>
                {day.items.map((item) => (
                  <ArtifactsItem
                    key={item.id}
                    item={item}
                    project={item.project_id ? projectById.get(item.project_id) : undefined}
                    now={now}
                  />
                ))}
              </section>
            ))}
            {state.next ? (
              <button
                type="button"
                className="art-more-btn"
                data-artifacts-more
                disabled={state.loadingMore}
                onClick={loadMore}
              >
                {state.loadingMore ? "読み込み中…" : "もっと見る"}
              </button>
            ) : null}
          </div>
        )}
        {state.error ? (
          <output className="task-note-sent is-failed art-error">
            読み込めませんでした（{state.error}）
          </output>
        ) : null}
      </div>
    </div>
  );
}

function ArtifactsItem({
  item,
  project,
  now,
}: {
  item: ConsoleArtifactListItem;
  project: ConsoleProjectItem | undefined;
  now: Date;
}) {
  const api = useCtxMenu();
  const taskHref = item.task_id ? routeHash({ kind: "task", taskId: item.task_id }) : null;
  const external = artifactHref(item.kind, item.ref, project?.repo ?? null);
  const href = external ?? taskHref;
  const title = artifactTitle(item, item.task_title);
  const { tone, icon } = artifactIcon(item, 16);
  const time = relativeText(item.created_at, now);
  const projectName = project ? projectDisplayName(project) : item.project_id;
  // コミットは題がタスクの題で重なりやすいので、短い sha も出して見分ける
  const sha =
    item.kind === "commit" ? artifactPlaceText(item.kind, item.ref, item.state, title) : null;
  // 題がファイル名になった行は、どのタスクのものかを2行目に残す
  const taskText =
    !item.title && item.task_title && title !== item.task_title ? item.task_title : null;
  const meta = [projectName, taskText, item.executor_name, sha]
    .filter((p): p is string => !!p)
    .join(" · ");
  const prState = item.kind === "pr" ? prStateOf(item.state) : null;
  const menu: CtxMenuItem[] = [];
  if (taskHref) {
    menu.push({
      label: "タスクを開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = taskHref;
      },
    });
  }
  const link =
    external ??
    (taskHref ? `${window.location.origin}${window.location.pathname}${taskHref}` : null);
  if (link) {
    menu.push({
      label: "リンクをコピー",
      icon: <LinkIcon size={18} />,
      onSelect: () => copyWithToast(link),
    });
  }
  const content = (
    <>
      <span className={`art-icon ${tone}`} aria-hidden="true">
        {icon}
      </span>
      <span className="art-main">
        <span className="art-title">{title}</span>
        <span className="art-meta">
          {item.project_id ? <ProjectMark project={project} seed={item.project_id} /> : null}
          <span className="art-meta-text">
            {meta}
            <span className="art-meta-time">
              {meta ? " · " : ""}
              {time}
            </span>
          </span>
          {prState ? (
            <span className={`chip art-state-inline ${PR_CHIP_TONES[prState]}`}>
              {PR_STATE_LABELS[prState]}
            </span>
          ) : null}
        </span>
      </span>
      {prState ? (
        <span className={`chip art-state ${PR_CHIP_TONES[prState]}`}>
          {PR_STATE_LABELS[prState]}
        </span>
      ) : null}
      <span className="art-time">{time}</span>
    </>
  );
  return (
    <CtxTarget label="成果物のメニュー" excerpt={title} items={menu}>
      <div className="art-item" data-artifact-item={item.id}>
        {href ? (
          <a className="art-link" href={href} {...externalLinkProps(href)}>
            {content}
          </a>
        ) : (
          <div className="art-link">{content}</div>
        )}
        {menu.length > 0 ? (
          <button
            type="button"
            className="art-menu-btn"
            aria-label={`${title} のメニュー`}
            aria-haspopup="menu"
            onClick={(e) => {
              const anchor = e.currentTarget;
              const rect = anchor.getBoundingClientRect();
              api.open({
                items: menu,
                label: "成果物のメニュー",
                excerpt: title,
                x: rect.right - 224,
                y: rect.bottom,
                sheet: isCoarsePointer(),
                anchor,
              });
            }}
          >
            <MoreHorizontal size={18} />
          </button>
        ) : null}
      </div>
    </CtxTarget>
  );
}
