// Worker の録画・画像の置き場 (MediaStore) の中身。保存の形に依らない分けて置く・範囲で返す処理だけを置き、vitest で確かめる。
export const MEDIA_CHUNK_BYTES = 1_048_576;
export const MEDIA_MAX_BYTES = 64 * 1_048_576;
export const MEDIA_KEEP_MS = 14 * 24 * 60 * 60 * 1000;
export const MEDIA_MIMES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "image/png",
  "image/jpeg",
  "image/webp",
] as const;

export interface MediaMeta {
  id: string;
  mime: string;
  size: number;
  chunk_bytes: number;
  name: string | null;
  task_id: string | null;
  created_at: number;
}

/** 保存の口。DO では SQLite、テストでは Map で持つ */
export interface MediaRepo {
  putMeta(meta: MediaMeta): void;
  putChunk(id: string, seq: number, data: Uint8Array): void;
  getMeta(id: string): MediaMeta | null;
  getChunks(id: string, fromSeq: number, toSeq: number): Uint8Array[];
  deleteBefore(createdBefore: number): number;
}

export class MediaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function storeMedia(
  repo: MediaRepo,
  input: {
    id: string;
    mime: string;
    bytes: Uint8Array;
    name?: string | null;
    task_id?: string | null;
  },
  now: number,
): MediaMeta {
  if (!(MEDIA_MIMES as readonly string[]).includes(input.mime)) {
    throw new MediaError(
      415,
      `録画・画像の形式は ${MEDIA_MIMES.join("・")} だけです: ${input.mime}`,
    );
  }
  if (input.bytes.length === 0) throw new MediaError(400, "録画・画像が空です");
  if (input.bytes.length > MEDIA_MAX_BYTES) {
    throw new MediaError(413, `録画・画像は ${MEDIA_MAX_BYTES / 1_048_576}MB までです`);
  }
  for (let seq = 0; seq * MEDIA_CHUNK_BYTES < input.bytes.length; seq++) {
    const start = seq * MEDIA_CHUNK_BYTES;
    repo.putChunk(input.id, seq, input.bytes.subarray(start, start + MEDIA_CHUNK_BYTES));
  }
  // 中身を置き終えてから meta を置く。途中で落ちても半端な録画・画像は見えない
  const meta: MediaMeta = {
    id: input.id,
    mime: input.mime,
    size: input.bytes.length,
    chunk_bytes: MEDIA_CHUNK_BYTES,
    name: input.name ?? null,
    task_id: input.task_id ?? null,
    created_at: now,
  };
  repo.putMeta(meta);
  return meta;
}

/** Range の頭を [start, end] (両端を含む) にする。読めない・満たせないときは null で全体を返させる */
export function parseRange(
  header: string | null,
  size: number,
): [number, number] | "unsatisfiable" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start: number;
  let end: number;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return "unsatisfiable";
  return [start, end];
}

export interface MediaRead {
  status: 200 | 206 | 416;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

/** Safari は Range で少しずつ読むので、要る塊だけを読んで 206 で返す */
export function readMedia(
  repo: MediaRepo,
  id: string,
  rangeHeader: string | null,
): MediaRead | null {
  const meta = repo.getMeta(id);
  if (!meta) return null;
  const base = {
    "Content-Type": meta.mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=86400",
  };
  const range = parseRange(rangeHeader, meta.size);
  if (range === "unsatisfiable") {
    return {
      status: 416,
      headers: { ...base, "Content-Range": `bytes */${meta.size}` },
      body: null,
    };
  }
  const [start, end] = range ?? [0, meta.size - 1];
  const fromSeq = Math.floor(start / meta.chunk_bytes);
  const toSeq = Math.floor(end / meta.chunk_bytes);
  const chunks = repo.getChunks(id, fromSeq, toSeq);
  const joined = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    joined.set(c, off);
    off += c.length;
  }
  const skip = start - fromSeq * meta.chunk_bytes;
  const body = joined.subarray(skip, skip + (end - start + 1));
  const headers: Record<string, string> = { ...base, "Content-Length": String(body.length) };
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${meta.size}`;
  return { status: range ? 206 : 200, headers, body };
}
