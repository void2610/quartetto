import { describe, expect, it } from "vitest";
import {
  MEDIA_CHUNK_BYTES,
  MEDIA_KEEP_MS,
  MediaError,
  type MediaMeta,
  type MediaRepo,
  parseRange,
  readMedia,
  storeMedia,
} from "../src/media-core.js";

function memRepo(): MediaRepo & { chunks: Map<string, Uint8Array> } {
  const metas = new Map<string, MediaMeta>();
  const chunks = new Map<string, Uint8Array>();
  return {
    chunks,
    putMeta: (m) => void metas.set(m.id, m),
    putChunk: (id, seq, data) => void chunks.set(`${id}:${seq}`, data.slice()),
    getMeta: (id) => metas.get(id) ?? null,
    getChunks: (id, from, to) => {
      const out: Uint8Array[] = [];
      for (let s = from; s <= to; s++) {
        const c = chunks.get(`${id}:${s}`);
        if (c) out.push(c);
      }
      return out;
    },
    deleteBefore: (t) => {
      let n = 0;
      for (const [id, m] of metas) {
        if (m.created_at < t) {
          metas.delete(id);
          for (const k of [...chunks.keys()]) if (k.startsWith(`${id}:`)) chunks.delete(k);
          n++;
        }
      }
      return n;
    },
  };
}

const bytesOf = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

describe("録画の置き場", () => {
  it("1MB ずつに分けて置き、全体を元のバイト列で返す", () => {
    const repo = memRepo();
    const src = bytesOf(MEDIA_CHUNK_BYTES * 2 + 10);
    storeMedia(repo, { id: "med_0000000000000001", mime: "video/mp4", bytes: src }, 1);
    expect(repo.chunks.size).toBe(3);
    const read = readMedia(repo, "med_0000000000000001", null);
    expect(read?.status).toBe(200);
    expect(read?.headers["Accept-Ranges"]).toBe("bytes");
    expect(read?.body).toEqual(src);
  });

  it("Range には塊の境目をまたいでも 206 と Content-Range で返す", () => {
    const repo = memRepo();
    const src = bytesOf(MEDIA_CHUNK_BYTES * 2 + 10);
    storeMedia(repo, { id: "med_0000000000000002", mime: "video/mp4", bytes: src }, 1);
    const start = MEDIA_CHUNK_BYTES - 5;
    const read = readMedia(repo, "med_0000000000000002", `bytes=${start}-${start + 9}`);
    expect(read?.status).toBe(206);
    expect(read?.headers["Content-Range"]).toBe(`bytes ${start}-${start + 9}/${src.length}`);
    expect(read?.body).toEqual(src.subarray(start, start + 10));
    // Safari が最初に送る bytes=0-1
    expect(readMedia(repo, "med_0000000000000002", "bytes=0-1")?.body).toEqual(src.subarray(0, 2));
    // 末尾からの指定
    expect(readMedia(repo, "med_0000000000000002", "bytes=-4")?.body).toEqual(src.subarray(-4));
    expect(readMedia(repo, "med_0000000000000002", `bytes=${src.length}-`)?.status).toBe(416);
  });

  it("画像 (png・jpeg・webp) も置いて、そのまま返す", () => {
    const repo = memRepo();
    const src = bytesOf(10);
    for (const [i, mime] of ["image/png", "image/jpeg", "image/webp"].entries()) {
      const id = `med_000000000000001${i}`;
      storeMedia(repo, { id, mime, bytes: src }, 1);
      const read = readMedia(repo, id, null);
      expect(read?.headers["Content-Type"]).toBe(mime);
      expect(read?.body).toEqual(src);
    }
  });

  it("録画・画像でない形式・空・無いものは受けない", () => {
    const repo = memRepo();
    expect(() =>
      storeMedia(repo, { id: "med_0000000000000003", mime: "text/plain", bytes: bytesOf(4) }, 1),
    ).toThrow(MediaError);
    expect(() =>
      storeMedia(
        repo,
        { id: "med_0000000000000003", mime: "video/mp4", bytes: new Uint8Array() },
        1,
      ),
    ).toThrow(MediaError);
    expect(readMedia(repo, "med_0000000000000009", null)).toBeNull();
  });

  it("14 日より前の録画を消す", () => {
    const repo = memRepo();
    storeMedia(repo, { id: "med_0000000000000004", mime: "video/mp4", bytes: bytesOf(8) }, 0);
    storeMedia(
      repo,
      { id: "med_0000000000000005", mime: "video/mp4", bytes: bytesOf(8) },
      MEDIA_KEEP_MS,
    );
    expect(repo.deleteBefore(MEDIA_KEEP_MS)).toBe(1);
    expect(readMedia(repo, "med_0000000000000004", null)).toBeNull();
    expect(readMedia(repo, "med_0000000000000005", null)?.status).toBe(200);
  });

  it("Range の頭の読み方", () => {
    expect(parseRange(null, 100)).toBeNull();
    expect(parseRange("bytes=10-", 100)).toEqual([10, 99]);
    expect(parseRange("bytes=10-500", 100)).toEqual([10, 99]);
    expect(parseRange("items=0-1", 100)).toBeNull();
  });
});
