// 本番の Cloudflare D1 は1つの文に結べる値が100個まで (too many SQL variables)。
// テストの Miniflare (SQLite) は上限が大きいため、238396a のように本番でだけ
// 壊れる文が verify を通ってしまった (2026-11-30 の snapshot 400)。
// env.DB をこの包みで渡すことで、Hub の全テストで同じ上限を再現する。
export const D1_MAX_BIND_VARIABLES = 100;

const originals = new WeakMap<object, unknown>();

function wrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
  const wrapped = {
    bind: (...values: unknown[]) => {
      if (values.length > D1_MAX_BIND_VARIABLES) {
        throw new Error(
          `D1_ERROR: too many SQL variables: 1つの文に ${values.length} 個の値を結んでいます (D1 の上限は ${D1_MAX_BIND_VARIABLES} 個)`,
        );
      }
      return wrapStatement(stmt.bind(...values));
    },
    first: (...args: unknown[]) => (stmt.first as (...a: unknown[]) => unknown)(...args),
    all: (...args: unknown[]) => (stmt.all as (...a: unknown[]) => unknown)(...args),
    run: (...args: unknown[]) => (stmt.run as (...a: unknown[]) => unknown)(...args),
    raw: (...args: unknown[]) => (stmt.raw as (...a: unknown[]) => unknown)(...args),
  } as unknown as D1PreparedStatement;
  originals.set(wrapped, stmt);
  return wrapped;
}

function unwrap(stmt: unknown): unknown {
  return (typeof stmt === "object" && stmt !== null && originals.get(stmt as object)) || stmt;
}

/** D1Database の prepare / batch を包み、bind の数が上限を超えたら throw する */
export function wrapD1Database(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => wrapStatement(target.prepare(query));
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) =>
          target.batch(statements.map((s) => unwrap(s) as D1PreparedStatement));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}
