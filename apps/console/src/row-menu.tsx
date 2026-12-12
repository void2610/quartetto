import * as Dialog from "@radix-ui/react-dialog";
import { MoreHorizontal } from "lucide-react";
import * as React from "react";

export function RowMenu({
  label,
  open,
  onOpenChange,
  onClosed,
  busy,
  triggerClassName,
  children,
}: {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClosed?: () => void;
  busy?: boolean;
  triggerClassName?: string;
  children: React.ReactNode;
}) {
  const trigger = React.useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = React.useState<HTMLDivElement | null>(null);
  React.useLayoutEffect(() => {
    if (!menu) return;
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor) return;
      // 開閉中の拡縮に影響されない寸法で、ボタンの上下の空きに合わせる。
      const height = menu.offsetHeight;
      const below = anchor.bottom + 6;
      const above =
        below + height > window.innerHeight - 8 && anchor.top > window.innerHeight - anchor.bottom;
      const top = above ? anchor.top - height - 6 : below;
      const left = Math.min(anchor.right, window.innerWidth - 8) - menu.offsetWidth;
      menu.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
      menu.style.left = `${Math.max(8, left)}px`;
      menu.style.transformOrigin = above ? "bottom right" : "top right";
    };
    place();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    observer?.observe(menu);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [menu]);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <span className="exec-mwrap">
        <Dialog.Trigger
          ref={trigger}
          className={`exec-more ${triggerClassName ?? ""}`}
          aria-label={label}
          disabled={busy}
        >
          <MoreHorizontal size={18} />
        </Dialog.Trigger>
      </span>
      <Dialog.Portal>
        <Dialog.Overlay className="exec-scrim" />
        <Dialog.Content
          className="exec-menu"
          ref={setMenu}
          aria-describedby={undefined}
          onCloseAutoFocus={onClosed}
        >
          <Dialog.Title className="sr-only">{label}</Dialog.Title>
          <div className="exec-grab" />
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
