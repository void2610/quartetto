// スマホの左右スワイプでサイドバーを開け閉めする判定とフック。
// 判定 (向き・距離・縦横の比) は純粋な関数に分け、テストで確かめる。
import * as React from "react";

/** スワイプとみなす最小の横移動 (px) */
export const SWIPE_MIN_DISTANCE = 48;
/** 横の動きが縦の動きの何倍以上なら横スワイプとみなすか */
export const SWIPE_RATIO = 2;

export type SwipeDirection = "left" | "right";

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

/** 開いているかとスワイプの向きから、サイドバーを開くか閉じるかを返す。変えないときは null */
export function swipeAction(dx: number, dy: number, sidebarOpen: boolean): boolean | null {
  const dir = swipeDirection(dx, dy);
  if (dir === "right" && !sidebarOpen) return true;
  if (dir === "left" && sidebarOpen) return false;
  return null;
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
 * 画面のどこからでも始まる1本指のタッチを監視し、左右スワイプでサイドバーを開け閉めする。
 * 細かいポインタ (デスクトップ) では何もしない。文字の選択中も動かさない。
 */
export function useSidebarSwipe(props: {
  sidebarOpen: boolean;
  onSidebarOpenChange?: (open: boolean) => void;
}): void {
  const ref = React.useRef(props);
  ref.current = props;
  React.useEffect(() => {
    let start: { x: number; y: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      start = null;
      const touch = e.touches[0];
      // デスクトップ (pointer: fine) の挙動は変えない
      if (e.touches.length !== 1 || !touch || window.matchMedia?.("(pointer: fine)").matches)
        return;
      const selection = window.getSelection();
      const selecting = selection !== null && !selection.isCollapsed && selection.toString() !== "";
      if (!selecting && !startBlocked(e.target)) start = { x: touch.clientX, y: touch.clientY };
    };
    const onTouchEnd = (e: TouchEvent) => {
      const from = start;
      start = null;
      const touch = e.changedTouches[0];
      if (!from || !touch) return;
      const { sidebarOpen, onSidebarOpenChange } = ref.current;
      const open = swipeAction(touch.clientX - from.x, touch.clientY - from.y, sidebarOpen);
      if (open !== null) onSidebarOpenChange?.(open);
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
