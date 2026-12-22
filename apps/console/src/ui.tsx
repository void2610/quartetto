import { type ConsoleRoute, parseRoute } from "@quartetto/core/pure/console";
// 描画は React と shadcn/ui (CN-09)。判定と文言は core と view.ts の純粋関数を使う。
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { Sheet, SheetContent, SheetTitle } from "./components/ui/sheet.js";
import { CtxMenuHost, SheetMenuLayer, keepSheetForCtxMenu } from "./context-menu.js";
import { MobileHeader, PageHeader, TabBar } from "./navigation.js";
import { ProjectLabelDialog } from "./project-label.js";
import { RouteContent } from "./route-content.js";
import { SearchPalette } from "./search-palette.js";
import { SidebarContent } from "./sidebar.js";
import { useSidebarSwipe } from "./swipe.js";
import { buildViewModel } from "./view.js";
export type { AppProps } from "./app-props.js";
export {
  type CtxMenuItem,
  type CtxMenuState,
  useCtxMenu,
  copyWithToast,
  showUndoToast,
  showToast,
  UNDOABLE_DELETE_DELAY_MS,
  type UndoableDeleteRequest,
  useUndoableDelete,
  isCoarsePointer,
  CtxTarget,
  CtxMenuHost,
  NavMoreButton,
} from "./context-menu.js";
export {
  deletedTaskMessage,
  hiddenProjectMessage,
  openProjectLabelEditor,
  taskMenuItems,
  projectMenuItems,
} from "./action-menus.js";
export { LeaseActivity } from "./lease-activity.js";
export { FinishedTasksSection } from "./project-view.js";
export { TaskDetailView } from "./task-detail.js";
export { AgentDetailView, HostDetailView } from "./resource-detail.js";
export { PROJECT_EMOJI_CANDIDATES, firstGrapheme, ProjectLabelDialog } from "./project-label.js";

function resolveRoute(route: AppProps["route"]): ConsoleRoute {
  return typeof route === "string" ? parseRoute(route) : (route ?? { kind: "overview" });
}

export function AppView(props: AppProps) {
  const { snapshot, now } = props;
  const route = resolveRoute(props.route);
  // スマホでは左右のスワイプでもサイドバーを開け閉めできる
  useSidebarSwipe({
    sidebarOpen: props.sidebarOpen ?? false,
    onSidebarOpenChange: props.onSidebarOpenChange,
  });
  const vm = buildViewModel(snapshot, now);
  // FIX-58: 「名前と目印を変える」画面 (メニューと見出しの鉛筆から CustomEvent で開く)
  const [editor, setEditor] = React.useState({ id: "", open: false, session: 0 });
  React.useEffect(() => {
    const onLabel = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      setEditor((prev) => ({ id, open: true, session: prev.session + 1 }));
    };
    window.addEventListener("qt-project-label", onLabel);
    return () => window.removeEventListener("qt-project-label", onLabel);
  }, []);
  const labelProject = editor.id
    ? (snapshot.projects ?? []).find((p) => p.id === editor.id)
    : undefined;
  // 画面遷移のたびに中央カラムを作り直し、入場のアニメーション (CN-28 (5)) を
  // 同じ画面のまま対象だけ変わる遷移 (タスク A → B など) でも必ず走らせる
  const routeKey =
    route.kind === "task"
      ? `task:${route.taskId}`
      : route.kind === "project"
        ? `project:${route.projectId}`
        : route.kind === "agent"
          ? `agent:${route.agentId}`
          : route.kind === "host"
            ? `host:${route.hostId}`
            : route.kind === "tasks" && route.finished
              ? "tasks:finished"
              : route.kind;
  return (
    <CtxMenuHost>
      <div className="app-shell">
        <MobileHeader app={props} route={route} />
        <div className="columns">
          <aside className="sidebar" data-sidebar>
            <SidebarContent vm={vm} snapshot={snapshot} now={now} route={route} />
          </aside>
          <Sheet open={props.sidebarOpen ?? false} onOpenChange={props.onSidebarOpenChange}>
            <SheetContent
              side="left"
              className="sidebar-sheet overflow-y-auto"
              onInteractOutside={keepSheetForCtxMenu}
              onEscapeKeyDown={keepSheetForCtxMenu}
            >
              {/* FIX-61 (6): 見出しの行はブランド行と重複するので画面には出さない */}
              <SheetTitle className="sr-only">メニュー</SheetTitle>
              <SidebarContent vm={vm} snapshot={snapshot} now={now} route={route} />
              <SheetMenuLayer />
            </SheetContent>
          </Sheet>
          <main className="center" key={routeKey}>
            <PageHeader app={props} route={route} />
            {props.syncError && (
              <div role="alert" className="qt-sync-error">
                <span>更新に失敗しました。前回のデータを表示しています。</span>
                <button type="button" onClick={props.onRefresh}>
                  再試行
                </button>
              </div>
            )}
            <RouteContent app={props} route={route} />
          </main>
          <SearchPalette
            snapshot={snapshot}
            open={props.searchOpen ?? false}
            onOpenChange={props.onSearchOpenChange ?? (() => undefined)}
            onSearchTasks={props.onSearchTasks}
          />
        </div>
        <TabBar vm={vm} route={route} />
      </div>
      {labelProject ? (
        <ProjectLabelDialog
          key={editor.session}
          open={editor.open}
          project={labelProject}
          onSave={props.onSaveProjectLabel}
          onClose={() => setEditor((prev) => ({ ...prev, open: false }))}
        />
      ) : null}
    </CtxMenuHost>
  );
}
