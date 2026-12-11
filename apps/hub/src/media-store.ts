// MediaStore: Worker の録画を置く Durable Object (SQLite)。D1 と容量を取り合わないよう録画だけをここに置き、14 日で消す。
// RelayHub と同じく DurableObject 基底クラスは継承しない (vitest で解決できないため)。
import type { Env } from "./env.js";
import {
  MEDIA_KEEP_MS,
  MediaError,
  type MediaMeta,
  type MediaRepo,
  readMedia,
  storeMedia,
} from "./media-core.js";

interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

/** DurableObjectState のうち MediaStore が使う部分 */
export interface MediaStoreState {
  storage: {
    sql: { exec(query: string, ...bindings: unknown[]): SqlCursor };
    getAlarm(): Promise<number | null>;
    setAlarm(at: number): Promise<void>;
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function sqlRepo(sql: MediaStoreState["storage"]["sql"]): MediaRepo {
  return {
    putMeta(m) {
      sql.exec(
        "INSERT OR REPLACE INTO media (id, mime, size, chunk_bytes, name, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        m.id,
        m.mime,
        m.size,
        m.chunk_bytes,
        m.name,
        m.task_id,
        m.created_at,
      );
    },
    putChunk(id, seq, data) {
      sql.exec(
        "INSERT OR REPLACE INTO media_chunks (media_id, seq, data) VALUES (?, ?, ?)",
        id,
        seq,
        data,
      );
    },
    getMeta(id) {
      const row = sql.exec("SELECT * FROM media WHERE id = ?", id).toArray()[0];
      return row ? (row as unknown as MediaMeta) : null;
    },
    getChunks(id, fromSeq, toSeq) {
      return sql
        .exec(
          "SELECT data FROM media_chunks WHERE media_id = ? AND seq BETWEEN ? AND ? ORDER BY seq",
          id,
          fromSeq,
          toSeq,
        )
        .toArray()
        .map((r) => new Uint8Array(r.data as ArrayBuffer));
    },
    deleteBefore(createdBefore) {
      const old = sql
        .exec("SELECT id FROM media WHERE created_at < ?", createdBefore)
        .toArray()
        .map((r) => String(r.id));
      for (const id of old) {
        sql.exec("DELETE FROM media_chunks WHERE media_id = ?", id);
        sql.exec("DELETE FROM media WHERE id = ?", id);
      }
      return old.length;
    },
  };
}

export class MediaStore {
  private readonly repo: MediaRepo;

  constructor(
    private readonly ctx: MediaStoreState,
    private readonly env: Env,
  ) {
    void this.env;
    const sql = ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, mime TEXT NOT NULL, size INTEGER NOT NULL, chunk_bytes INTEGER NOT NULL, name TEXT, task_id TEXT, created_at INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS media_chunks (media_id TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (media_id, seq))",
    );
    this.repo = sqlRepo(sql);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const id = url.pathname.split("/").filter(Boolean).pop() ?? "";
    try {
      if (request.method === "PUT") {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const meta = storeMedia(
          this.repo,
          {
            id,
            mime: (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim() ?? "",
            bytes,
            name: url.searchParams.get("name"),
            task_id: url.searchParams.get("task_id"),
          },
          Date.now(),
        );
        if ((await this.ctx.storage.getAlarm()) === null) {
          await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
        }
        return Response.json(meta, { status: 201 });
      }
      if (request.method === "GET") {
        const read = readMedia(this.repo, id, request.headers.get("Range"));
        if (!read) return Response.json({ error: { code: "not_found" } }, { status: 404 });
        return new Response(read.body, { status: read.status, headers: read.headers });
      }
    } catch (err) {
      if (err instanceof MediaError) {
        return Response.json(
          { error: { code: "media", message: err.message } },
          { status: err.status },
        );
      }
      throw err;
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  }

  async alarm(): Promise<void> {
    this.repo.deleteBefore(Date.now() - MEDIA_KEEP_MS);
    await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
  }
}
