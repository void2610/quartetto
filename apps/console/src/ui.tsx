import {
  type ConsoleRoute,
  type ConsoleSnapshot,
  conductorUsageLimitUntil,
  parseRoute,
} from "@quartetto/core/pure/console";
import { ImagePlus, LoaderCircle, Menu, PanelRight, X } from "lucide-react";
// Console の画面。デザインの手本 (docs/design/console/) の値を正とする。
// 描画は React と shadcn/ui (CN-09)。判定と文言は core と view.ts の純粋関数を使う。
import * as React from "react";
import type { AppProps } from "./app-props.js";
import { ImageViewerHost } from "./attachments.js";
import { Sheet, SheetContent, SheetTitle } from "./components/ui/sheet.js";
import { ConductorChip, ConductorPowerButton, powerStatusDot } from "./conductor-power.js";
import { CtxMenuHost, SheetMenuLayer, keepSheetForCtxMenu } from "./context-menu.js";
import { useDecisionSession } from "./decisions.js";
import { ProjectLabelDialog } from "./project-label.js";
import { RouteContent } from "./route-content.js";
import { SearchPalette } from "./search-palette.js";
import { SidebarContent } from "./sidebar.js";
import { type PanelTab, useSidebarSwipe } from "./swipe.js";
import { buildViewModel, conductorPowerView, formatHm, projectDisplayName } from "./view.js";
import { WaitingSections } from "./waiting.js";
import { RightPanelContent } from "./work-panel.js";
export { DeliveryStateIcon, type DeliveryIconKind } from "./delivery-state.js";
export { scrollToLatest, MessageBubble } from "./conversation.js";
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
  messageMenuItems,
  MessageActions,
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
  return typeof route === "string" ? parseRoute(route) : (route ?? { kind: "conductor" });
}

function screenName(snapshot: ConsoleSnapshot, route: ConsoleRoute): string {
  switch (route.kind) {
    case "conductor":
      return "Conductor";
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
  const conductor = snapshot.conductor ?? null;
  const power = conductorPowerView(conductor, props.powerPending ?? null, now);
  // スマホでは要対応 (判断と作業) を下から出る1枚で扱う (Waiting.dc.html)
  const [waitingOpen, setWaitingOpen] = React.useState(false);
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
  // FIX-56: 判断の進み具合は AppView で持ち、パネルとシートの DecisionStack で共有する
  const decisionSession = useDecisionSession(vm.questions);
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
            {route.kind === "conductor" && conductor ? (
              <span className="mh-status">
                {power.kind === "stopping" || power.kind === "starting" ? (
                  <LoaderCircle size={14} strokeWidth={2.4} className="spin" />
                ) : (
                  <span
                    className="status-dot"
                    style={{
                      width: 6,
                      height: 6,
                      background: powerStatusDot(power, conductor, now),
                    }}
                  />
                )}
                {power.kind === "stopping"
                  ? "終了しています"
                  : power.kind === "starting"
                    ? "起動しています"
                    : power.kind === "stopped"
                      ? `終了中 · ${formatHm(power.at)}`
                      : conductorUsageLimitUntil(conductor, now)
                        ? `使用量上限のため停止中（${formatHm(conductorUsageLimitUntil(conductor, now) as string)} まで）`
                        : power.kind === "stale"
                          ? `停止中${power.since ? ` · ${formatHm(power.since)} から` : ""}`
                          : conductor.state === "working"
                            ? "作業中"
                            : "待機中"}
              </span>
            ) : null}
          </div>
          {route.kind === "conductor" && conductor ? (
            <ConductorPowerButton power={power} phone onPower={props.onConductorPower} />
          ) : null}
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
          <main className="center" data-drop-zone key={routeKey}>
            {props.dropActive ? (
              <div className="drop-overlay" aria-hidden="true">
                <ImagePlus size={28} />
                <span>ここに落として画像を添付</span>
              </div>
            ) : null}
            {!hasPanelButton ? null : (
              <header className="center-header">
                <h1 className="screen-title">{screenName(snapshot, route)}</h1>
                {route.kind === "conductor" ? (
                  <ConductorChip snapshot={snapshot} now={now} power={power} />
                ) : null}
                <span className="spacer" />
                {route.kind === "conductor" && conductor ? (
                  <ConductorPowerButton
                    power={power}
                    phone={false}
                    onPower={props.onConductorPower}
                  />
                ) : null}
                <button
                  type="button"
                  className="icon-button surface"
                  data-panel-toggle
                  aria-label="作業パネルを閉じる"
                >
                  <PanelRight size={18} />
                </button>
              </header>
            )}
            {route.kind === "conductor" && props.powerFailure ? (
              <output className="power-failed is-failed">{props.powerFailure}</output>
            ) : null}
            <RouteContent
              app={props}
              route={route}
              vm={vm}
              onOpenWaiting={() => setWaitingOpen(true)}
            />
          </main>
          {/* 右パネルは畳むときも外さず、幅と透明度の遷移で開閉する (is-closed) */}
          {route.kind === "conductor" ? (
            <aside
              className={`right-panel${props.panelHidden ? " is-closed" : ""}`}
              data-panel
              aria-hidden={props.panelHidden || undefined}
            >
              <RightPanelContent
                vm={vm}
                snapshot={snapshot}
                now={now}
                decisionSession={decisionSession}
                tab={panelTab}
                onTabChange={setPanelTab}
              />
            </aside>
          ) : null}
          <Sheet open={props.panelOpen ?? false} onOpenChange={props.onPanelOpenChange}>
            <SheetContent
              side="right"
              className="panel-sheet overflow-y-auto"
              onInteractOutside={keepSheetForCtxMenu}
              onEscapeKeyDown={keepSheetForCtxMenu}
            >
              <SheetTitle className="sr-only">作業パネル</SheetTitle>
              <RightPanelContent
                vm={vm}
                snapshot={snapshot}
                now={now}
                decisionSession={decisionSession}
                inSheet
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
      {waitingOpen ? (
        <div className="decision-sheet-wrap">
          <button
            type="button"
            className="ctx-backdrop"
            aria-label="要対応を閉じる"
            onClick={() => setWaitingOpen(false)}
          />
          {/* biome-ignore lint/a11y/useSemanticElements: 下から出るシートは div で組み、開閉は state で持つ */}
          <div className="decision-sheet" role="dialog" aria-modal="true" aria-label="要対応">
            <div className="ctx-grab" aria-hidden="true" />
            <div className="waiting-sheet-head">
              <span className="waiting-sheet-title">要対応 {vm.counts.waiting} 件</span>
              <button
                type="button"
                className="icon-button"
                aria-label="閉じる"
                onClick={() => setWaitingOpen(false)}
              >
                <X size={18} />
              </button>
            </div>
            <WaitingSections
              snapshot={snapshot}
              now={now}
              vm={vm}
              session={decisionSession}
              variant="sheet"
            />
          </div>
        </div>
      ) : null}
    </CtxMenuHost>
  );
}
