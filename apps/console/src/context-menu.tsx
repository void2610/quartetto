import { Check, CircleAlert, MoreHorizontal, Undo2 } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";

// ---- 右クリックと長押しのメニュー (CN-27, ContextMenu.dc.html) ----
export interface CtxMenuItem {
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface CtxMenuState {
  items: CtxMenuItem[];
  label: string;
  excerpt?: string;
  x: number;
  y: number;
  sheet: boolean;
  /** 開いた「…」のボタン。開いている間だけ aria-expanded を立てる */
  anchor?: HTMLElement | null;
  /** true なら y を下端として上に開く (パネルの下の行) */
  above?: boolean;
}

const CtxMenuApi = React.createContext<{ open: (state: CtxMenuState) => void }>({
  open: () => undefined,
});

export function useCtxMenu(): { open: (state: CtxMenuState) => void } {
  return React.useContext(CtxMenuApi);
}

/** コピーして「コピーしました」の知らせを出す */
export async function copyWithToast(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showToast("コピーしました");
  } catch {
    showToast("コピーできませんでした", "error");
  }
}

/** 知らせ (トースト) を出す (CN-27) */
/** 「元に戻す」付きの知らせ。押すと undo を呼ぶ (設定の変更など、すぐ反映するものに使う) */
export function showUndoToast(message: string, undo: () => void): void {
  window.dispatchEvent(new CustomEvent("qt-undo-toast", { detail: { message, undo } }));
}

interface Toast {
  text: string;
  kind: "success" | "error";
}

export function showToast(text: string, kind: Toast["kind"] = "success"): void {
  window.dispatchEvent(new CustomEvent<Toast>("qt-toast", { detail: { text, kind } }));
}

/** 削除を戻せる知らせを出すまでの秒数。この間は Hub へ送らない */
export const UNDOABLE_DELETE_DELAY_MS = 6000;

export interface UndoableDeleteRequest {
  /** 知らせの文 (例: 「…」を消しました / 記憶を消しました) */
  message: string;
  /** 対象を画面から外す */
  remove: () => void;
  /** 戻すアイコンが押されたときに画面へ戻す */
  restore: () => void;
  /** 6秒たった (または次の削除が来た) ときに Hub へ送る */
  commit: () => Promise<void>;
  /** ページを離れるときに送る。戻せる知らせの残り時間を待たず、keepalive で送り切る */
  commitOnLeave?: () => void;
  /** 送れなかったときに読み直す */
  onFailure?: () => void | Promise<void>;
}

const UndoableDeleteApi = React.createContext<{ request: (req: UndoableDeleteRequest) => void }>({
  request: () => undefined,
});

/** 削除を戻せる知らせの共通の口 (CtxMenuHost が持つ) */
export function useUndoableDelete(): { request: (req: UndoableDeleteRequest) => void } {
  return React.useContext(UndoableDeleteApi);
}

function undoableErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
}

/** 長押しで開いた後に指を離した click は、指の下の行のリンクや開いたメニューの項目へ届くので捨てる */
function swallowNextClick(): () => void {
  let timer: number | undefined;
  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    done();
  };
  // 指を離しても click が来ない端末では、次の操作の click を捨てないよう少し後に外す
  const onPointerUp = () => {
    timer = window.setTimeout(done, 400);
  };
  const done = () => {
    window.clearTimeout(timer);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("pointerdown", done, true);
    document.removeEventListener("pointerup", onPointerUp, true);
  };
  document.addEventListener("click", onClick, true);
  document.addEventListener("pointerdown", done, true);
  document.addEventListener("pointerup", onPointerUp, true);
  return done;
}

/** 引き出しの中で開いたメニューを押しても、引き出しは閉じない */
export function keepSheetForCtxMenu(e: Event) {
  if ((e.target as Element | null)?.closest?.(".ctx-menu, .ctx-sheet, [data-ctx-backdrop]")) {
    e.preventDefault();
  }
}

/** 右クリック・長押し (500ms)・Shift+F10 / メニューキーでメニューを開く対象で包む */
export function CtxTarget({
  label,
  excerpt,
  items,
  children,
}: {
  label: string;
  excerpt?: string;
  items: CtxMenuItem[];
  children: React.ReactNode;
}) {
  const api = useCtxMenu();
  const timerRef = React.useRef<number | null>(null);
  const sheetOpenedAtRef = React.useRef(0);
  const releaseClickRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => releaseClickRef.current?.(), []);
  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const openSheet = () => {
    sheetOpenedAtRef.current = Date.now();
    releaseClickRef.current?.();
    releaseClickRef.current = swallowNextClick();
    api.open({ items, label, excerpt, x: 0, y: 0, sheet: true });
  };
  return (
    <div
      style={{ display: "contents" }}
      onContextMenu={(e) => {
        e.preventDefault();
        clearTimer();
        // 長押しで開いた直後の contextmenu は二重に開かない
        if (Date.now() - sheetOpenedAtRef.current < 700) return;
        api.open({ items, label, excerpt, x: e.clientX, y: e.clientY, sheet: false });
      }}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" || !isCoarsePointer()) return;
        clearTimer();
        timerRef.current = window.setTimeout(openSheet, 500);
      }}
      onPointerUp={clearTimer}
      onPointerMove={clearTimer}
      onPointerLeave={clearTimer}
      onKeyDown={(e) => {
        if (!((e.shiftKey && e.key === "F10") || e.key === "ContextMenu")) return;
        e.preventDefault();
        const rect = (e.target as HTMLElement).getBoundingClientRect();
        if (isCoarsePointer()) openSheet();
        else api.open({ items, label, excerpt, x: rect.left, y: rect.bottom, sheet: false });
      }}
    >
      {children}
    </div>
  );
}

// Radix は開いているシートの外を読み上げとキーボード操作の対象から外す。
const MenuLayer = React.createContext<React.RefCallback<HTMLDivElement> | null>(null);

export function SheetMenuLayer() {
  return <div ref={React.useContext(MenuLayer)} style={{ display: "contents" }} />;
}

/** 開いているメニューと「コピーしました」の知らせを描く (AppView の内側に置く) */
export function CtxMenuHost({ children }: { children: React.ReactNode }) {
  const [menu, setMenu] = React.useState<CtxMenuState | null>(null);
  const [layer, setLayer] = React.useState<HTMLDivElement | null>(null);
  const placeLayer = React.useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    setLayer(node);
    return () => setLayer((current) => (current === node ? null : current));
  }, []);
  const [toast, setToast] = React.useState<Toast | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<UndoableDeleteRequest | null>(null);
  const [undoToast, setUndoToast] = React.useState<{ message: string; undo: () => void } | null>(
    null,
  );
  const pendingRef = React.useRef<{ req: UndoableDeleteRequest; timer: number } | null>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const returnFocusRef = React.useRef<Element | null>(null);
  const commitDelete = React.useCallback(async (req: UndoableDeleteRequest) => {
    try {
      await req.commit();
    } catch (err) {
      req.restore();
      // 断られた理由は読めるよう、通常の知らせより長く出す
      setToast({ text: `消せませんでした（${undoableErrorText(err)}）`, kind: "error" });
      await req.onFailure?.();
    }
  }, []);
  const undoApi = React.useMemo(
    () => ({
      request: (req: UndoableDeleteRequest) => {
        // 続けて別のものを消したら、前の分はその場で送ってから新しい知らせに替える
        const prev = pendingRef.current;
        if (prev) {
          window.clearTimeout(prev.timer);
          pendingRef.current = null;
          void commitDelete(prev.req);
        }
        req.remove();
        const timer = window.setTimeout(() => {
          pendingRef.current = null;
          setPendingDelete(null);
          void commitDelete(req);
        }, UNDOABLE_DELETE_DELAY_MS);
        pendingRef.current = { req, timer };
        setPendingDelete(req);
      },
    }),
    [commitDelete],
  );
  const undoDelete = React.useCallback(() => {
    const prev = pendingRef.current;
    if (!prev) return;
    window.clearTimeout(prev.timer);
    pendingRef.current = null;
    setPendingDelete(null);
    prev.req.restore();
  }, []);
  // 戻せる知らせの6秒の間に画面を離れたら、その場で送る。タイマーだけ消すと
  // Hub へ何も届かず、消したはずのものが戻ってくる
  const flushPending = React.useCallback(
    (leave: boolean) => {
      const prev = pendingRef.current;
      if (!prev) return;
      window.clearTimeout(prev.timer);
      pendingRef.current = null;
      setPendingDelete(null);
      if (leave && prev.req.commitOnLeave) prev.req.commitOnLeave();
      else void commitDelete(prev.req);
    },
    [commitDelete],
  );
  React.useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) flushPending(false);
    };
    const onPageHide = () => flushPending(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      flushPending(false);
    };
  }, [flushPending]);
  const api = React.useMemo(
    () => ({
      open: (state: CtxMenuState) => {
        returnFocusRef.current = state.anchor ?? document.activeElement;
        setMenu(state);
      },
    }),
    [],
  );
  React.useEffect(() => {
    const onToast = (e: Event) => setToast((e as CustomEvent<Toast>).detail);
    window.addEventListener("qt-toast", onToast);
    return () => window.removeEventListener("qt-toast", onToast);
  }, []);
  React.useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), toast.kind === "error" ? 6000 : 1600);
    return () => window.clearTimeout(t);
  }, [toast]);
  React.useEffect(() => {
    const onUndoToast = (e: Event) =>
      setUndoToast((e as CustomEvent<{ message: string; undo: () => void }>).detail);
    window.addEventListener("qt-undo-toast", onUndoToast);
    return () => window.removeEventListener("qt-undo-toast", onUndoToast);
  }, []);
  React.useEffect(() => {
    if (!undoToast) return;
    const t = window.setTimeout(() => setUndoToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [undoToast]);
  React.useEffect(() => {
    const anchor = menu?.anchor;
    if (!anchor) return;
    anchor.setAttribute("aria-expanded", "true");
    return () => {
      anchor.setAttribute("aria-expanded", "false");
    };
  }, [menu]);
  React.useEffect(() => {
    if (!menu) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-ctx-item]");
    items?.[0]?.focus({ preventScroll: true });
    const close = () => setMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      // 下から出るメニューの幕は click で閉じる。押した瞬間に消すと、指を離した click が下の行へ抜ける
      if ((e.target as Element | null)?.closest?.("[data-ctx-backdrop]")) return;
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);
  const closeAndRun = (item: CtxMenuItem) => {
    setMenu(null);
    (returnFocusRef.current as HTMLElement | null)?.focus?.();
    item.onSelect();
  };
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setMenu(null);
      (returnFocusRef.current as HTMLElement | null)?.focus?.();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-ctx-item]") ?? [],
    );
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "ArrowDown"
        ? items[(idx + 1) % items.length]
        : items[(idx - 1 + items.length) % items.length];
    next?.focus();
  };
  const renderItems = () =>
    menu?.items.map((item) => (
      <React.Fragment key={item.label}>
        {item.separatorBefore ? <div className="ctx-sep" aria-hidden="true" /> : null}
        <button
          type="button"
          role="menuitem"
          data-ctx-item
          className={`ctx-item${item.danger ? " danger" : ""}`}
          onClick={() => closeAndRun(item)}
        >
          {item.icon}
          {item.label}
        </button>
      </React.Fragment>
    ));
  const overlays = (
    <>
      {menu ? (
        menu.sheet ? (
          <>
            <button
              type="button"
              className="ctx-backdrop"
              aria-label="メニューを閉じる"
              onClick={() => setMenu(null)}
              data-ctx-backdrop
            />
            <div
              className="ctx-sheet"
              role="menu"
              aria-label={menu.label}
              ref={menuRef}
              onKeyDown={onMenuKeyDown}
            >
              <div className="ctx-grab" aria-hidden="true" />
              {menu.excerpt ? <div className="ctx-excerpt">{menu.excerpt}</div> : null}
              {renderItems()}
            </div>
          </>
        ) : (
          <div
            className="ctx-menu"
            role="menu"
            aria-label={menu.label}
            ref={menuRef}
            onKeyDown={onMenuKeyDown}
            style={
              menu.above
                ? {
                    left: Math.max(8, Math.min(menu.x, window.innerWidth - 232)),
                    bottom: Math.max(8, window.innerHeight - menu.y),
                  }
                : {
                    left: Math.max(8, Math.min(menu.x, window.innerWidth - 232)),
                    top: Math.max(
                      8,
                      Math.min(menu.y, window.innerHeight - menu.items.length * 38 - 24),
                    ),
                  }
            }
          >
            {renderItems()}
          </div>
        )
      ) : null}
      {undoToast && !pendingDelete ? (
        <output className="ctx-toast ctx-toast-undo">
          <span>{undoToast.message}</span>
          <button
            type="button"
            className="ctx-toast-undo-btn"
            aria-label="元に戻す"
            title="元に戻す"
            onClick={() => {
              const { undo } = undoToast;
              setUndoToast(null);
              undo();
            }}
          >
            <Undo2 size={18} />
          </button>
        </output>
      ) : pendingDelete ? (
        <output className="ctx-toast ctx-toast-undo">
          <span>{pendingDelete.message}</span>
          <button
            type="button"
            className="ctx-toast-undo-btn"
            aria-label="元に戻す"
            title="元に戻す"
            onClick={undoDelete}
          >
            <Undo2 size={18} />
          </button>
        </output>
      ) : toast ? (
        <output className="ctx-toast">
          {toast.kind === "error" ? <CircleAlert size={16} /> : <Check size={16} />}
          {toast.text}
        </output>
      ) : null}
    </>
  );
  return (
    <CtxMenuApi.Provider value={api}>
      <MenuLayer.Provider value={placeLayer}>
        <UndoableDeleteApi.Provider value={undoApi}>{children}</UndoableDeleteApi.Provider>
      </MenuLayer.Provider>
      {layer ? createPortal(overlays, layer) : overlays}
    </CtxMenuApi.Provider>
  );
}

/** 一覧の項目の右端に出る「…」ボタン。押すと右クリックと同じメニューを開く (CN-27 (2)) */
export function NavMoreButton({
  buttonRef,
  items,
  label,
  above = false,
}: {
  buttonRef?: React.Ref<HTMLButtonElement>;
  items: CtxMenuItem[];
  label: string;
  /** 下端に近い行では、行の上に「…」の右端へそろえて開く (WorkPanel.dc.html) */
  above?: boolean;
}) {
  const api = useCtxMenu();
  return (
    <button
      type="button"
      ref={buttonRef}
      className="nav-more"
      aria-label="その他の操作"
      aria-haspopup="menu"
      aria-expanded={false}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const anchor = e.currentTarget as HTMLElement;
        const rect = anchor.getBoundingClientRect();
        api.open({
          items,
          label,
          x: above ? rect.right + 4 - 224 : rect.left,
          y: above ? rect.top - 6 : rect.bottom,
          sheet: isCoarsePointer(),
          anchor,
          above,
        });
      }}
    >
      <MoreHorizontal size={16} />
    </button>
  );
}
