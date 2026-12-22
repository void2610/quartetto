import type {
  ConsoleProjectItem,
  ConsoleRoute,
  ConsoleSnapshot,
} from "@quartetto/core/pure/console";
import { routeHash } from "@quartetto/core/pure/console";
import {
  ChevronLeft,
  ChevronRight,
  GitBranch,
  GitPullRequest,
  House,
  Inbox,
  ListTodo,
  type LucideIcon,
  Menu,
  Package,
  Pencil,
  RefreshCw,
  Search,
} from "lucide-react";
import { openProjectLabelEditor } from "./action-menus.js";
import type { AppProps } from "./app-props.js";
import { ProjectMark } from "./project-mark.js";
import { type ConsoleViewModel, formatHm, projectDisplayName } from "./view.js";

export type Screen = "overview" | "tasks" | "reviews" | "artifacts" | "projects" | "resources";

/** 詳細の画面は、開いた元の画面の項目を選んだ状態にする */
export function screenOf(route: ConsoleRoute): Screen {
  switch (route.kind) {
    case "task":
      return "tasks";
    case "project":
    case "project-none":
      return "projects";
    case "agent":
    case "host":
      return "resources";
    default:
      return route.kind;
  }
}

/** サイドバーの上段と、スマホの下のタブに並べる画面 */
export const MAIN_SCREENS: {
  screen: Screen;
  label: string;
  href: string;
  icon: LucideIcon;
  /** 件数。強調は人の返事が要るときだけ */
  count?: (counts: ConsoleViewModel["counts"]) => { n: number; urgent?: boolean };
}[] = [
  {
    screen: "overview",
    label: "ホーム",
    href: "#/",
    icon: House,
    count: ({ waiting }) => ({ n: waiting, urgent: true }),
  },
  {
    screen: "tasks",
    label: "タスク",
    href: "#/tasks",
    icon: ListTodo,
    count: ({ open }) => ({ n: open }),
  },
  {
    screen: "reviews",
    label: "レビュー",
    href: "#/reviews",
    icon: GitPullRequest,
    count: ({ reviews }) => ({ n: reviews }),
  },
  { screen: "artifacts", label: "成果物", href: "#/artifacts", icon: Package },
];

interface Heading {
  title: string;
  /** 1つ上の画面。詳細の画面だけが持つ */
  parent?: { href: string; label: string; project?: ConsoleProjectItem };
  project?: ConsoleProjectItem;
}

function headingOf(
  { snapshot, taskDetail }: Pick<AppProps, "snapshot" | "taskDetail">,
  route: ConsoleRoute,
): Heading {
  const projectOf = (id: string | null) => snapshot.projects.find((p) => p.id === id);
  const resources = { href: "#/resources", label: "マシンと AI" };
  switch (route.kind) {
    case "project": {
      const project = projectOf(route.projectId);
      return { title: project ? projectDisplayName(project) : route.projectId, project };
    }
    case "project-none":
      return { title: "未分類" };
    case "task": {
      const task =
        taskDetail?.task.id === route.taskId
          ? taskDetail.task
          : snapshot.tasks.find((t) => t.id === route.taskId);
      if (!task) return { title: "タスク", parent: { href: "#/tasks", label: "タスク" } };
      const project = projectOf(task.project_id);
      return {
        title: "タスク",
        parent: task.project_id
          ? {
              href: routeHash({ kind: "project", projectId: task.project_id }),
              label: project ? projectDisplayName(project) : task.project_id,
              project,
            }
          : { href: "#/projects/none", label: "未分類" },
      };
    }
    case "agent":
      return {
        title: snapshot.agents?.find((a) => a.id === route.agentId)?.name ?? route.agentId,
        parent: resources,
      };
    case "host":
      return {
        title: snapshot.hosts?.find((h) => h.id === route.hostId)?.name ?? route.hostId,
        parent: resources,
      };
    case "resources":
      return { title: resources.label };
    default:
      return { title: MAIN_SCREENS.find((s) => s.screen === route.kind)?.label ?? "" };
  }
}

function RefreshButton({ onRefresh }: Pick<AppProps, "onRefresh">) {
  return onRefresh ? (
    <button type="button" className="icon-button" onClick={onRefresh} aria-label="再読み込み">
      <RefreshCw size={16} />
    </button>
  ) : null;
}

function LabelButton({ project }: { project: ConsoleProjectItem }) {
  return (
    <button
      type="button"
      className="project-label-btn"
      data-project-label-open={project.id}
      aria-label="名前と目印を変える"
      onClick={() => openProjectLabelEditor(project.id)}
    >
      <Pencil size={16} />
    </button>
  );
}

/** 画面の見出しの行。詳細の画面では、1つ上の画面への道筋を兼ねる */
export function PageHeader({ app, route }: { app: AppProps; route: ConsoleRoute }) {
  const { title, parent, project } = headingOf(app, route);
  return (
    <header className="center-header">
      {parent ? (
        <nav className="breadcrumb" aria-label="パンくず">
          <a href={parent.href}>
            {parent.project ? (
              <ProjectMark project={parent.project} />
            ) : parent.href === "#/projects/none" ? (
              <Inbox size={14} />
            ) : null}
            <span className="crumb-name">{parent.label}</span>
          </a>
          <ChevronRight size={14} />
          <span className="crumb-tail" aria-current="page">
            {title}
          </span>
        </nav>
      ) : (
        <>
          {project ? <ProjectMark project={project} /> : null}
          <h1 className="screen-title">{title}</h1>
        </>
      )}
      {project ? <LabelButton project={project} /> : null}
      {project?.repo ? (
        <a
          className="header-link"
          href={`https://github.com/${project.repo}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          <GitBranch size={14} />
          {project.repo}
        </a>
      ) : null}
      <span className="spacer" />
      {app.refreshedAt ? (
        <span className="qt-last-update">{formatHm(app.refreshedAt.toISOString())} 更新</span>
      ) : null}
      <RefreshButton onRefresh={app.onRefresh} />
    </header>
  );
}

/** スマホの見出しの行 */
export function MobileHeader({ app, route }: { app: AppProps; route: ConsoleRoute }) {
  const { title, parent, project } = headingOf(app, route);
  return (
    <div className="mobile-header">
      {parent ? (
        <a className="icon-button" href={parent.href} aria-label={`${parent.label}へ戻る`}>
          <ChevronLeft size={20} />
        </a>
      ) : null}
      <span className="mh-name">
        {project ? <ProjectMark project={project} /> : null}
        {title}
      </span>
      {project ? <LabelButton project={project} /> : null}
      <span className="spacer" />
      <button type="button" className="icon-button" data-search-open aria-label="検索">
        <Search size={18} />
      </button>
      <RefreshButton onRefresh={app.onRefresh} />
    </div>
  );
}

/** スマホの下のタブ。ほかのプロジェクトやマシンはメニューから開く */
export function TabBar({ vm, route }: { vm: ConsoleViewModel; route: ConsoleRoute }) {
  const current = screenOf(route);
  return (
    <nav className="tab-bar" aria-label="画面の切り替え">
      {MAIN_SCREENS.map(({ screen, label, href, icon: Icon, count }) => {
        const badge = count?.(vm.counts);
        return (
          <a key={screen} href={href} aria-current={current === screen ? "page" : undefined}>
            <span className="tab-icon">
              <Icon size={20} />
              {badge && badge.n > 0 ? (
                <span className={badge.urgent ? "tab-badge is-urgent" : "tab-badge"}>
                  {badge.n}
                </span>
              ) : null}
            </span>
            {label}
          </a>
        );
      })}
      <button
        type="button"
        data-hamburger
        aria-current={current === "projects" || current === "resources" ? "page" : undefined}
      >
        <span className="tab-icon">
          <Menu size={20} />
        </span>
        メニュー
      </button>
    </nav>
  );
}

/** サイドバーの上段の画面の一覧 */
export function MainNav({ vm, route }: { vm: ConsoleViewModel; route: ConsoleRoute }) {
  const current = screenOf(route);
  return MAIN_SCREENS.map(({ screen, label, href, icon: Icon, count }) => {
    const badge = count?.(vm.counts);
    return (
      <a
        key={screen}
        className={`nav-item${current === screen ? " is-active" : ""}`}
        data-nav={screen}
        href={href}
        aria-current={current === screen ? "page" : undefined}
      >
        <Icon size={18} />
        <span style={{ flex: 1 }}>{label}</span>
        {!badge?.n ? null : badge.urgent ? (
          <span className="count-badge" aria-label={`返事待ち ${badge.n} 件`}>
            {badge.n}
          </span>
        ) : (
          <span className="count-num">{badge.n}</span>
        )}
      </a>
    );
  });
}
