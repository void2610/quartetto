// 画面の枠。サイドバー・見出し・スマホの下のタブと、選ばれた画面を並べる
import {
  type ConsoleRoute,
  type ConsoleStatus,
  NEW_PROJECT,
  parseRoute,
  routeHash,
} from "@quartetto/core/pure/console";
import {
  Cpu,
  FolderGit2,
  Gauge,
  type LucideIcon,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings,
} from "lucide-react";
import { AiPage, QuotaCard } from "./ai.js";
import { MachinePage, MachineTabs, MachinesCard } from "./machines.js";
import { ProjectsPage } from "./projects.js";
import { HealthCard, QuartettoPage } from "./quartetto.js";
import { SettingsPage } from "./settings.js";
import { alertsOf, updatedText } from "./status-view.js";
import { ToastHost } from "./toast.js";

const SCREENS: { kind: ConsoleRoute["kind"]; label: string; icon: LucideIcon }[] = [
  { kind: "overview", label: "概況", icon: Gauge },
  { kind: "machines", label: "マシン", icon: Server },
  { kind: "ai", label: "AI", icon: Cpu },
  { kind: "projects", label: "プロジェクト", icon: FolderGit2 },
  { kind: "quartetto", label: "Quartetto", icon: Radio },
  { kind: "settings", label: "設定", icon: Settings },
];

export interface AppProps {
  status: ConsoleStatus;
  route: string;
  now: Date;
  refreshedAt?: Date;
  syncError?: string | null;
  onRefresh: () => Promise<void>;
}

/** サイドバーとスマホの下のタブは同じ中身で、置き場所だけが違う */
function Nav({
  route,
  alerts,
  className,
}: { route: ConsoleRoute; alerts: string[]; className: string }) {
  return (
    <nav className={className} aria-label="画面の切り替え">
      {SCREENS.map(({ kind, label, icon: Icon }) => (
        <a
          key={kind}
          href={routeHash({ kind })}
          data-nav={kind}
          aria-current={route.kind === kind ? "page" : undefined}
        >
          <Icon size={18} aria-hidden="true" />
          <span>{label}</span>
          {kind === "overview" && alerts.length ? (
            <span className="nav-badge" title={alerts.join("\n")}>
              <span className="sr-only">注意 </span>
              {alerts.length}
              <span className="sr-only"> 件</span>
            </span>
          ) : null}
        </a>
      ))}
    </nav>
  );
}

function Screen({ app, route }: { app: AppProps; route: ConsoleRoute }) {
  const { status, now } = app;
  switch (route.kind) {
    case "machines":
      return <MachinePage status={status} hostId={route.hostId} now={now} />;
    case "ai":
      return <AiPage status={status} now={now} />;
    case "projects":
      return <ProjectsPage status={status} projectId={route.projectId} onRefresh={app.onRefresh} />;
    case "quartetto":
      return <QuartettoPage status={status} now={now} />;
    case "settings":
      return <SettingsPage status={status} now={now} />;
    default:
      return (
        <div className="stack">
          <MachinesCard status={status} now={now} />
          <QuotaCard status={status} now={now} />
          <HealthCard status={status} now={now} />
        </div>
      );
  }
}

export function AppView(app: AppProps) {
  const { status, now } = app;
  const route = parseRoute(app.route);
  const alerts = alertsOf(status, now);
  const updated = updatedText(app.refreshedAt);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="logo-mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
          <span className="brand-name">Quartetto</span>
        </div>
        <Nav route={route} alerts={alerts} className="side-nav" />
      </aside>
      <main className="page" data-page={route.kind}>
        <header className="page-head">
          <h1>{SCREENS.find((s) => s.kind === route.kind)?.label}</h1>
          {route.kind === "machines" && status.machines.length > 1 ? (
            <MachineTabs status={status} hostId={route.hostId} />
          ) : null}
          {route.kind === "projects" && route.projectId !== NEW_PROJECT ? (
            <a
              className="btn-secondary"
              aria-label="プロジェクトを追加"
              href={routeHash({ kind: "projects", projectId: NEW_PROJECT })}
            >
              <Plus size={16} aria-hidden="true" />
              <span>
                <span className="wide-only">プロジェクトを</span>追加
              </span>
            </a>
          ) : null}
          {updated ? <span className="page-updated">{updated}</span> : null}
          <button
            type="button"
            className="icon-button"
            onClick={() => void app.onRefresh()}
            aria-label="再読み込み"
          >
            <RefreshCw size={16} />
          </button>
        </header>
        {app.syncError ? (
          <div role="alert" className="sync-error">
            <span>更新に失敗しました。前回の値を表示しています。</span>
            <button type="button" onClick={() => void app.onRefresh()}>
              再試行
            </button>
          </div>
        ) : null}
        <div className="page-scroll" key={app.route}>
          <div className="page-inner">
            <Screen app={app} route={route} />
          </div>
        </div>
      </main>
      <Nav route={route} alerts={alerts} className="tab-bar" />
      <ToastHost />
    </div>
  );
}
