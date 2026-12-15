import type * as React from "react";

export function EditorHeading({
  icon,
  children,
}: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <>
      <div className="ctx-grab pl-grab" aria-hidden="true" />
      <div className="pl-head">
        {icon}
        <div className="pl-head-main">{children}</div>
      </div>
    </>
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
        やめる
      </button>
      <button {...button} className="pl-save" disabled={busy || button.disabled} aria-busy={busy} />
    </div>
  );
}
