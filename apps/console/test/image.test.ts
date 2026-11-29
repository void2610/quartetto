import encodeWebp from "@jsquash/webp/encode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processImageFile } from "../src/image.js";

vi.mock("@jsquash/webp/encode", () => ({
  default: vi.fn(async () => new ArrayBuffer(16)),
}));

describe("画像の変換 (CN-26)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("PNG を選んでも WebP (品質 0.85) で送られる", async () => {
    vi.stubGlobal("createImageBitmap", async () => ({
      width: 800,
      height: 600,
      close: () => undefined,
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => undefined,
      getImageData: (x: number, y: number, w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
        colorSpace: "srgb",
      }),
    } as unknown as CanvasRenderingContext2D);
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    const out = await processImageFile(png);
    expect(out.type).toBe("image/webp");
    expect(vi.mocked(encodeWebp)).toHaveBeenCalledWith(expect.anything(), { quality: 85 });
  });
});
