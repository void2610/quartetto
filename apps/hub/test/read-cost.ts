// D1 の読み取り行数 (meta.rows_read) を文ごとに記録する包み。本番の D1 insights と同じ物差しで手元を測る
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ReadRecord {
  sql: string;
  binds: unknown[];
  rowsRead: number;
  rowsWritten: number;
}

export interface Recorder {
  db: D1Database;
  records: ReadRecord[];
  reset(): void;
}

interface Meta {
  rows_read?: number;
  rows_written?: number;
}

export function recordReads(db: D1Database): Recorder {
  const records: ReadRecord[] = [];
  const note = (sql: string, binds: unknown[], meta: Meta | undefined) =>
    records.push({
      sql,
      binds,
      rowsRead: meta?.rows_read ?? 0,
      rowsWritten: meta?.rows_written ?? 0,
    });
  const originals = new WeakMap<object, D1PreparedStatement>();
  const wrap = (sql: string, stmt: D1PreparedStatement, binds: unknown[]): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(sql, stmt.bind(...values), values),
      all: async () => {
        const res = await stmt.all();
        note(sql, binds, res.meta as Meta);
        return res;
      },
      first: async (col?: string) => {
        const res = await stmt.all<Record<string, unknown>>();
        note(sql, binds, res.meta as Meta);
        const row = res.results[0] ?? null;
        return col === undefined ? row : (row?.[col] ?? null);
      },
      run: async () => {
        const res = await stmt.run();
        note(sql, binds, res.meta as Meta);
        return res;
      },
      raw: (...args: unknown[]) => (stmt.raw as (...a: unknown[]) => unknown)(...args),
    } as unknown as D1PreparedStatement;
    originals.set(wrapped, stmt);
    sqlOf.set(wrapped, { sql, binds });
    return wrapped;
  };
  const sqlOf = new WeakMap<object, { sql: string; binds: unknown[] }>();
  const proxied = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(sql, target.prepare(sql), []);
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const res = await target.batch(stmts.map((s) => originals.get(s) ?? s));
          res.forEach((r, i) => {
            const info = sqlOf.get(stmts[i] as D1PreparedStatement);
            if (info) note(info.sql, info.binds, r.meta as Meta);
          });
          return res;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
  return { db: proxied, records, reset: () => records.splice(0) };
}

/** 文の実行計画を1行にまとめる */
export async function queryPlan(db: D1Database, sql: string, binds: unknown[]): Promise<string> {
  const { results } = await db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...binds)
    .all<{ detail: string }>();
  return results.map((r) => r.detail).join(" / ");
}

export async function applyMigrations(db: D1Database): Promise<void> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "../migrations");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const sql = (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("\n");
  const statements: string[] = [];
  let current = "";
  let inTrigger = false;
  for (const line of sql.split("\n")) {
    current += `${line}\n`;
    if (/CREATE TRIGGER/i.test(line)) inTrigger = true;
    if (line.trimEnd().endsWith(";")) {
      if (inTrigger && !/^\s*END;/.test(line)) continue;
      inTrigger = false;
      statements.push(current.trim().replace(/;$/, ""));
      current = "";
    }
  }
  await db.batch(statements.filter((s) => s.length > 0).map((s) => db.prepare(s)));
}
