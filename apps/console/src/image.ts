import encodeWebp from "@jsquash/webp/encode";
import { MAX_ATTACHMENT_BYTES } from "@quartetto/core/pure/console";
import { fitLongSide } from "./view.js";

/** CN-26: 画像を長い辺 2048px までに縮め、必ず WebP (品質 0.85) に変換する。1.5MB を超えたら一段ずつ縮める。
    canvas の toBlob は WebP を書けないブラウザ (iPhone の Safari) では PNG になってしまうため、WASM のエンコーダで変換する */
export async function processImageFile(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  let { width, height } = fitLongSide(bitmap.width, bitmap.height, 2048);
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("画像を処理できませんでした");
      ctx.drawImage(bitmap, 0, 0, width, height);
      const data = ctx.getImageData(0, 0, width, height);
      const buffer = await encodeWebp(data, { quality: 85 });
      const blob = new Blob([buffer], { type: "image/webp" });
      if (blob.size <= MAX_ATTACHMENT_BYTES) return blob;
      width = Math.max(1, Math.round(width * 0.8));
      height = Math.max(1, Math.round(height * 0.8));
    }
    throw new Error("画像が大きすぎます");
  } finally {
    bitmap.close();
  }
}
