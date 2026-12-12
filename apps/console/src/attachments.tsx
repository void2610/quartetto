import { X } from "lucide-react";
import * as React from "react";
import {
  Dialog,
  DialogContentPrimitive,
  DialogPortal,
  DialogTitle,
} from "./components/ui/dialog.js";

/** 画像をページの中の画像ビューアーで開く (ImageViewerHost が受ける) */
export function openImageViewer(src: string): void {
  window.dispatchEvent(new CustomEvent("qt-image-open", { detail: src }));
}

/** 添付画像の小さい見本。押すと別のタブではなく、ページの中で大きく開く */
export function AttachmentThumb({ id, className }: { id: string; className?: string }) {
  const src = `/api/attachments/${id}`;
  return (
    <button
      type="button"
      className={className ? `attachment-thumb ${className}` : "attachment-thumb"}
      aria-label="添付画像を大きく見る"
      data-attachment-thumb={id}
      onClick={(e) => {
        // 判断のカードの行などの、外側の押下で開く操作を起こさない
        e.stopPropagation();
        openImageViewer(src);
      }}
    >
      <img src={src} alt="添付画像" loading="lazy" />
    </button>
  );
}

/** 画像ビューアー。背景・閉じるボタン・Esc で閉じる */
export function ImageViewerHost() {
  const [src, setSrc] = React.useState<string | null>(null);
  React.useEffect(() => {
    const onOpen = (e: Event) => setSrc((e as CustomEvent<string>).detail);
    window.addEventListener("qt-image-open", onOpen);
    return () => window.removeEventListener("qt-image-open", onOpen);
  }, []);
  if (!src) return null;
  // スマホの作業パネルと同じ Dialog で重ね、最前面だけがクリックと Escape を受ける
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) setSrc(null);
      }}
    >
      <DialogPortal>
        <DialogContentPrimitive
          className="image-viewer"
          aria-describedby={undefined}
          data-image-viewer
        >
          <DialogTitle className="sr-only">画像</DialogTitle>
          <button
            type="button"
            className="image-viewer-backdrop"
            aria-label="背景を押して画像を閉じる"
            onClick={() => setSrc(null)}
          />
          <img src={src} alt="添付画像" />
          <button
            type="button"
            className="image-viewer-close"
            aria-label="画像を閉じる"
            onClick={() => setSrc(null)}
          >
            <X size={20} />
          </button>
        </DialogContentPrimitive>
      </DialogPortal>
    </Dialog>
  );
}

export function AttachmentImages({
  attachments,
  className = "bubble-attachments",
}: {
  attachments?: { id: string; mime: string; size: number }[];
  className?: string;
}) {
  const list = attachments ?? [];
  if (list.length === 0) return null;
  return (
    <div className={className}>
      {list.map((a) => (
        <AttachmentThumb key={a.id} id={a.id} />
      ))}
    </div>
  );
}
