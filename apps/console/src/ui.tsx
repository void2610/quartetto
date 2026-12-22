import { type ConsoleRoute, type ConsoleSnapshot, parseRoute } from "@quartetto/core/pure/console";
import { Menu, PanelRight, RefreshCw } from "lucide-react";
// 描画は React と shadcn/ui (CN-09)。判定と文言は core と view.ts の純粋関数を使う。
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { ImageViewerHost } from "./attachments.js";
import { Sheet, SheetContent, SheetTitle } from "./components/ui/sheet.js";
import { CtxMenuHost, SheetMenuLayer, keepSheetForCtxMenu } from "./context-menu.js";
import { ProjectLabelDialog } from "./project-label.js";
import { RouteContent } from "./route-content.js";
import { SearchPalette } from "./search-palette.js";
import { SidebarContent } from "./sidebar.js";
import { type PanelTab, useSidebarSwipe } from "./swipe.js";
import { buildViewModel, formatHm, projectDisplayName } from "./view.js";
import { RightPanelContent } from "./work-panel.js";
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
export {
  openImageViewer,
  AttachmentThumb,
  ImageViewerHost,
  AttachmentImages,
} from "./attachments.js";
export { LeaseActivity } from "./lease-activity.js";
export { FinishedTasksSection } from "./project-view.js";
export { TaskDetailView } from "./task-detail.js";
export { AgentDetailView, HostDetailView } from "./resource-detail.js";
export { PROJECT_EMOJI_CANDIDATES, firstGrapheme, ProjectLabelDialog } from "./project-label.js";

function resolveRoute(route: AppProps["route"]): ConsoleRoute {
  return typeof route === "string" ? parseRoute(route) : (route ?? { kind: "overview" });
}

function screenName(snapshot: ConsoleSnapshot, route: ConsoleRoute): string {
  switch (route.kind) {
    case "overview":
      return "稼働状況";
    case "project": {
      const found = (snapshot.projects ?? []).find((p) => p.id === route.projectId);
      return found ? projectDisplayName(found) : "プロジェクト";
    }
    case "project-none":
      return "未分類";
    case "task":
      return "タスク";
    case "resources":
    case "agent":
    case "host":
      return "リソース";
    case "memory":
      return "記憶";
    case "agenda":
      return "確認事項";
    case "artifacts":
      return "成果物";
  }
}

export function AppView(props: AppProps) {
  const { snapshot, now } = props;
  const route = resolveRoute(props.route);
  const hasPanelButton =
    route.kind !== "memory" && route.kind !== "agenda" && route.kind !== "artifacts";
  // スマホでは左右のスワイプでもサイドバーと作業パネルを開け閉めできる (記憶の画面も同じ AppView の中)
  // 記憶の画面には作業パネルのボタンが無いので、左スワイプでは何も開かない
  // 作業パネルのタブはここで持ち、パネル内スワイプでのタブ移動とボタンでの切り替えで共有する
  const [panelTab, setPanelTab] = React.useState<PanelTab>("waiting");
  useSidebarSwipe({
    sidebarOpen: props.sidebarOpen ?? false,
    onSidebarOpenChange: props.onSidebarOpenChange,
    panelOpen: props.panelOpen ?? false,
    onPanelOpenChange: props.onPanelOpenChange,
    panelAvailable: props.onPanelOpenChange !== undefined && hasPanelButton,
    panelTab,
    onPanelTabChange: setPanelTab,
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
            : route.kind;
  return (
    <CtxMenuHost>
      <ImageViewerHost />
      <div className="app-shell">
        <div className={`mobile-header${route.kind === "memory" ? " is-hidden" : ""}`}>
          <button type="button" className="icon-button" data-hamburger aria-label="メニューを開く">
            <Menu size={20} />
          </button>
          <div className="mh-center">
            <span className="mh-name">{screenName(snapshot, route)}</span>
          </div>
          {route.kind === "artifacts" || route.kind === "agenda" ? (
            <span className="mh-spacer" aria-hidden="true" />
          ) : (
            <button
              type="button"
              className="icon-button"
              data-panel-toggle
              aria-label="作業パネルを開く"
            >
              <PanelRight size={20} />
              {vm.counts.waiting > 0 ? <span className="header-dot" /> : null}
            </button>
          )}
        </div>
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
            {!hasPanelButton ? null : (
              <header className="center-header">
                <h1 className="screen-title">{screenName(snapshot, route)}</h1>
                <span className="spacer" />
                {props.refreshedAt && (
                  <span className="qt-last-update">
                    {formatHm(props.refreshedAt.toISOString())} 更新
                  </span>
                )}
                {props.onRefresh && (
                  <button
                    type="button"
                    className="icon-button"
                    onClick={props.onRefresh}
                    aria-label="再読み込み"
                  >
                    <RefreshCw size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button surface"
                  data-panel-toggle
                  aria-label="作業パネルを開く"
                >
                  <PanelRight size={18} />
                </button>
              </header>
            )}
            {props.syncError && (
              <div role="alert" className="qt-sync-error">
                <span>更新に失敗しました。前回のデータを表示しています。</span>
                <button type="button" onClick={props.onRefresh}>
                  再試行
                </button>
              </div>
            )}
            <RouteContent
              app={props}
              route={route}
              vm={vm}
              onOpenPanel={(tab) => {
                setPanelTab(tab);
                props.onPanelOpenChange?.(true);
              }}
            />
          </main>
          <Sheet open={props.panelOpen ?? false} onOpenChange={props.onPanelOpenChange}>
            <SheetContent
              side="right"
              data-panel=""
              className="panel-sheet overflow-y-auto"
              onInteractOutside={keepSheetForCtxMenu}
              onEscapeKeyDown={keepSheetForCtxMenu}
            >
              <SheetTitle className="sr-only">作業パネル</SheetTitle>
              <RightPanelContent
                vm={vm}
                snapshot={snapshot}
                now={now}
                onAnswerQuestion={props.onAnswerQuestion}
                onSubmitInstruction={props.onSubmitInstruction}
                tab={panelTab}
                onTabChange={setPanelTab}
              />
              <SheetMenuLayer />
            </SheetContent>
          </Sheet>
          <SearchPalette
            snapshot={snapshot}
            open={props.searchOpen ?? false}
            onOpenChange={props.onSearchOpenChange ?? (() => undefined)}
            onSearchTasks={props.onSearchTasks}
          />
        </div>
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
