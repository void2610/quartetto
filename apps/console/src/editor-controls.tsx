import * as Dialog from "@radix-ui/react-dialog";
import * as React from "react";

export function EditorDialog({
  open,
  busy,
  onClose,
  input,
  trigger,
  className,
  title,
  description,
  icon,
  children,
}: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  input: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  trigger?: React.RefObject<HTMLElement | null>;
  className: string;
  title: React.ReactNode;
  description: React.ReactNode;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  const previous = React.useRef<HTMLElement | null>(null);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="editor-scrim" />
        <Dialog.Content
          className={`editor-dialog ${className}`}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previous.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            input.current?.focus();
            if (input.current instanceof HTMLInputElement) input.current.select();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (trigger?.current ?? previous.current)?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            if (busy || event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <div className="ctx-grab pl-grab" aria-hidden="true" />
          <div className="pl-head">
            {icon}
            <div className="pl-head-main">
              <Dialog.Title className="pl-title">{title}</Dialog.Title>
              <Dialog.Description className="pl-sub">{description}</Dialog.Description>
            </div>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function EditorActions({
  onCancel,
  busy,
  ...button
}: React.ComponentPropsWithRef<"button"> & { onCancel: () => void; busy?: boolean }) {
  return (
    <div className="pl-actions">
      <span className="spacer" />
      <button type="button" className="pl-cancel" onClick={onCancel} disabled={busy}>
        キャンセル
      </button>
      <button {...button} className="pl-save" disabled={busy || button.disabled} aria-busy={busy} />
    </div>
  );
}
