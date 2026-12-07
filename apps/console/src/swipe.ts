// スマホの左右スワイプでサイドバーと作業パネルを開け閉めする判定とフック。
// 判定 (向き・距離・縦横の比) は純粋な関数に分け、テストで確かめる。
import * as React from "react";

/** スワイプとみなす最小の横移動 (px) */
export const SWIPE_MIN_DISTANCE = 48;
/** 横の動きが縦の動きの何倍以上なら横スワイプとみなすか */
export const SWIPE_RATIO = 2;

export type SwipeDirection = "left" | "right";

/** 作業パネルのタブ (左から右の並び順) */
export type PanelTab = "waiting" | "running" | "recent";

export const PANEL_TAB_ORDER: readonly PanelTab[] = ["waiting", "running", "recent"];

/**
 * 移動量からスワイプの向きを返す。横の動きが十分大きく
 * (最小距離以上、かつ縦の SWIPE_RATIO 倍以上) なければ null。
 */
export function swipeDirection(dx: number, dy: number): SwipeDirection | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < SWIPE_MIN_DISTANCE) return null;
  if (ax < ay * SWIPE_RATIO) return null;
  return dx > 0 ? "right" : "left";
}

/**
 * サイドバーの状態とスワイプから、開け閉めの操作を返す。
 * 閉じているときの右スワイプだけが開き、開いているときの左スワイプだけが閉じる。
 */
export function sidebarSwipeAction(
  dx: number,
  dy: number,
  sidebarOpen: boolean,
): "open" | "close" | null {
  const dir = swipeDirection(dx, dy);
  if (dir === "right" && !sidebarOpen) return "open";
  if (dir === "left" && sidebarOpen) return "close";
  return null;
}

export type SwipeAction = "openSidebar" | "closeSidebar" | "openPanel" | "closePanel";

/**
 * 開いているものとスワイプの向きから、どちらを開け閉めするかを返す。
 * 何も開いていないときは右で左のサイドバーを開き、左で作業パネルを開く
 * (作業パネルが無い画面では左では何も開かない)。
 * 左のサイドバーが開いているときは左で閉じ、作業パネルが開いているときは右で閉じる。
 */
export function swipeAction(
  dx: number,
  dy: number,
  state: { sidebarOpen: boolean; panelOpen: boolean; panelAvailable: boolean },
): SwipeAction | null {
  const dir = swipeDirection(dx, dy);
  if (dir === "right") {
    if (state.panelOpen) return "closePanel";
    if (!state.sidebarOpen) return "openSidebar";
    return null;
  }
  if (dir === "left") {
    if (state.sidebarOpen) return "closeSidebar";
    if (!state.panelOpen && state.panelAvailable) return "openPanel";
    return null;
  }
  return null;
}

export type PanelTabSwipeAction = "nextTab" | "prevTab" | "closePanel";

/**
 * 作業パネル内でのスワイプと今のタブから、タブ移動か閉じるかを返す。
 * 左で次のタブへ、右で前のタブへ移り、端では左は何もせず右の最初だけパネルを閉じる。
 */
export function panelTabSwipeAction(
  dx: number,
  dy: number,
  tab: PanelTab,
): PanelTabSwipeAction | null {
  const dir = swipeDirection(dx, dy);
  if (dir === null) return null;
  const index = PANEL_TAB_ORDER.indexOf(tab);
  if (dir === "left") {
    return index < PANEL_TAB_ORDER.length - 1 ? "nextTab" : null;
  }
  if (index > 0) return "prevTab";
  return "closePanel";
}

/** 横にスクロールできる要素かどうか (寸法と overflow-x の値から判定する純粋な部分) */
export function isHorizontallyScrollable(info: {
  scrollWidth: number;
  clientWidth: number;
  overflowX: string;
}): boolean {
  return (
    (info.overflowX === "auto" || info.overflowX === "scroll") &&
    info.scrollWidth > info.clientWidth + 1
  );
}

/** 入力欄・編集可能な要素の上ではスワイプを開け閉めに使わない */
const BLOCKED_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

function startBlocked(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target.closest(BLOCKED_SELECTOR)) return true;
  // 横にスクロールする部品 (コードの囲み・表など) の上で始まった動きは、その部品に任せる
  for (let el: Element | null = target; el; el = el.parentElement) {
    const style = window.getComputedStyle(el);
    if (
      isHorizontallyScrollable({
        scrollWidth: (el as HTMLElement).scrollWidth,
        clientWidth: (el as HTMLElement).clientWidth,
        overflowX: style.overflowX,
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 画面のどこからでも始まる1本指のタッチを監視し、左右スワイプでサイドバーと作業パネルを開け閉めする。
 * 細かいポインタ (デスクトップ) では何もしない。文字の選択中も動かさない。
 * panelAvailable が false の画面 (作業パネルのボタンが無い画面) では、左スワイプでパネルを開かない。
 * 省略したときは onPanelOpenChange の有無で決める。
 * panelTab と onPanelTabChange を渡すと、作業パネル内で始まったスワイプはタブ移動になる。
 */
export function useSidebarSwipe(props: {
  sidebarOpen: boolean;
  onSidebarOpenChange?: (open: boolean) => void;
  panelOpen?: boolean;
  onPanelOpenChange?: (open: boolean) => void;
  panelAvailable?: boolean;
  panelTab?: PanelTab;
  onPanelTabChange?: (tab: PanelTab) => void;
}): void {
  const ref = React.useRef(props);
  ref.current = props;
  React.useEffect(() => {
    let start: { x: number; y: number; blocked: boolean; inPanel: boolean } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        start = null;
        return;
      }
      // デスクトップ (pointer: fine) の挙動は変えない
      if (window.matchMedia?.("(pointer: fine)").matches) {
        start = null;
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      const selection = window.getSelection();
      const selecting = selection !== null && !selection.isCollapsed && selection.toString() !== "";
      start = {
        x: touch.clientX,
        y: touch.clientY,
        blocked: selecting || startBlocked(e.target),
        // 作業パネル (右パネルの本体とスマホのシート) の中で始まったかどうかで、タブ移動と開け閉めを切り替える
        inPanel:
          e.target instanceof Element && e.target.closest("[data-panel], .panel-sheet") !== null,
      };
    };
    const onTouchEnd = (e: TouchEvent) => {
      const s = start;
      start = null;
      if (!s || s.blocked) return;
      const touch = e.changedTouches[0];
      if (!touch) return;
      const {
        sidebarOpen,
        onSidebarOpenChange,
        panelOpen,
        onPanelOpenChange,
        panelAvailable,
        panelTab,
        onPanelTabChange,
      } = ref.current;
      if (!onSidebarOpenChange && !onPanelOpenChange) return;
      const dx = touch.clientX - s.x;
      const dy = touch.clientY - s.y;
      // パネル内で始まったスワイプは開け閉めではなくタブ移動にする (最初のタブの右だけ閉じる)
      if (s.inPanel && panelTab !== undefined && onPanelTabChange !== undefined) {
        const tabAction = panelTabSwipeAction(dx, dy, panelTab);
        if (tabAction === "closePanel") {
          onPanelOpenChange?.(false);
        } else if (tabAction !== null) {
          const index = PANEL_TAB_ORDER.indexOf(panelTab);
          const next = PANEL_TAB_ORDER[index + (tabAction === "nextTab" ? 1 : -1)];
          if (next !== undefined) onPanelTabChange(next);
        }
        return;
      }
      const action = swipeAction(dx, dy, {
        sidebarOpen,
        panelOpen: panelOpen ?? false,
        panelAvailable: panelAvailable ?? onPanelOpenChange !== undefined,
      });
      if (action === "openSidebar") onSidebarOpenChange?.(true);
      else if (action === "closeSidebar") onSidebarOpenChange?.(false);
      else if (action === "openPanel") onPanelOpenChange?.(true);
      else if (action === "closePanel") onPanelOpenChange?.(false);
    };
    const onTouchCancel = () => {
      start = null;
    };
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchend", onTouchEnd, { passive: true });
    document.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchend", onTouchEnd);
      document.removeEventListener("touchcancel", onTouchCancel);
    };
  }, []);
}
