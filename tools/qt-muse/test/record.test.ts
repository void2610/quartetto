import { describe, expect, it } from "vitest";
import { parseApiBody, validateApiPath } from "../src/api.js";
import {
  type FileRow,
  childRange,
  findChildRow,
  isExpanded,
  normalizeFilePath,
  pathSegments,
  stripExportNote,
} from "../src/files.js";
import {
  dedupeNames,
  dedupeRequests,
  isDeniedAction,
  isSafeAction,
  sanitizeUrlPath,
  shapeOfBody,
  shapeOfJson,
} from "../src/record.js";

describe("sanitizeUrlPath (値は残さない)", () => {
  it("UUID・長い16進・数字の ID を {id} に置き換える", () => {
    expect(sanitizeUrlPath("https://muse.ai/thread/123e4567-e89b-12d3-a456-426614174000")).toBe(
      "/thread/{id}",
    );
    expect(sanitizeUrlPath("https://muse.ai/api/items/0123456789abcdef0123")).toBe(
      "/api/items/{id}",
    );
    expect(sanitizeUrlPath("https://muse.ai/api/items/12345")).toBe("/api/items/{id}");
  });

  it("クエリは鍵の名前だけを残し、値は残さない", () => {
    const out = sanitizeUrlPath("https://muse.ai/api/x?token=secret-value&limit=3");
    expect(out).toBe("/api/x?limit&token");
    expect(out).not.toContain("secret-value");
  });

  it("通常の節はそのまま残す", () => {
    expect(sanitizeUrlPath("https://muse.ai/settings/general")).toBe("/settings/general");
  });
});

describe("shapeOfJson / shapeOfBody (値は残さない)", () => {
  it("鍵と型だけを残す", () => {
    const shape = shapeOfJson({ name: "someone", age: 3, tags: ["a"], nested: { ok: true } });
    expect(JSON.stringify(shape)).not.toContain("someone");
    expect(shape).toEqual({
      type: "object",
      keys: {
        age: { type: "number" },
        name: { type: "string" },
        nested: { type: "object", keys: { ok: { type: "boolean" } } },
        tags: { type: "array", items: { type: "string" } },
      },
    });
  });

  it("JSON でない本文は形式だけ、フォームは鍵名だけ", () => {
    expect(shapeOfBody("<html>secret</html>", "text/html")).toEqual({
      type: "non-json",
      content_type: "text/html",
    });
    expect(shapeOfBody("a=1&b=2", "application/x-www-form-urlencoded")).toEqual({
      type: "form",
      keys: ["a", "b"],
    });
    expect(shapeOfBody(null)).toBeNull();
    expect(shapeOfBody("")).toBeNull();
  });

  it("記録用の fixture (値を除いた記録) から形を解釈できる", () => {
    // 値を除いた記録の形: 本文そのものではなく鍵の形だけが残っている
    const recorded = shapeOfBody(JSON.stringify({ files: [{ path: "/x" }] }), "application/json");
    expect(recorded).toEqual({
      type: "object",
      keys: {
        files: {
          type: "array",
          items: { type: "object", keys: { path: { type: "string" } } },
        },
      },
    });
  });
});

describe("dedupeRequests / dedupeNames", () => {
  it("同じ方式・パス・形は1件にまとめ、状態が違えば分ける", () => {
    const base = {
      kind: "http" as const,
      method: "GET",
      path: "/api/x",
      request_shape: null,
      response_shape: null,
    };
    const out = dedupeRequests([
      { ...base, status: 200 },
      { ...base, status: 200 },
      { ...base, status: 404 },
    ]);
    expect(out).toHaveLength(2);
  });

  it("名前は空白を整えて重複を除く", () => {
    expect(dedupeNames([" 検索 ", "検索", "フィード  一覧"])).toEqual(["検索", "フィード 一覧"]);
  });
});

describe("押してよい操作の判定", () => {
  it("変更を起こす操作は deny、タブなどは safe", () => {
    for (const name of [
      "送信",
      "削除",
      "スペースを作成",
      "保存",
      "承認する",
      "ログアウト",
      "Delete",
    ]) {
      expect(isDeniedAction(name)).toBe(true);
      expect(isSafeAction(name)).toBe(false);
    }
    for (const name of ["一般", "フィード", "アクティビティ", "もっと見る"]) {
      expect(isSafeAction(name)).toBe(true);
    }
    expect(isSafeAction("  ")).toBe(false);
  });
});

describe("api の検証", () => {
  it("相対パスだけを受け、絶対 URL は断る", () => {
    expect(validateApiPath("/api/x?y=1")).toBe("/api/x?y=1");
    expect(() => validateApiPath("https://example.com/x")).toThrow();
    expect(() => validateApiPath("//example.com/x")).toThrow();
  });

  it("body は JSON なら値として、でなければ文字列として解釈する", () => {
    expect(parseApiBody('{"a":1}')).toEqual({ a: 1 });
    expect(parseApiBody("hello")).toBe("hello");
  });
});

describe("files のパス整形とツリー", () => {
  it("~ 始まりを絶対パスにし、節に分ける", () => {
    expect(normalizeFilePath("~/MEMORY.md")).toBe("/MEMORY.md");
    expect(normalizeFilePath("MEMORY.md")).toBe("/MEMORY.md");
    expect(normalizeFilePath("~")).toBe("/");
    expect(pathSegments("~/workspace/goals/x.md")).toEqual(["workspace", "goals", "x.md"]);
    expect(pathSegments("/")).toEqual([]);
  });

  const rows: FileRow[] = [
    { index: 0, name: "workspace", is_dir: true, depth: 0, loading: false },
    { index: 1, name: "goals", is_dir: true, depth: 1, loading: false },
    { index: 2, name: "a.md", is_dir: false, depth: 2, loading: false },
    { index: 3, name: "b.md", is_dir: false, depth: 1, loading: false },
    { index: 4, name: "MEMORY.md", is_dir: false, depth: 0, loading: false },
  ];

  it("子は深さで範囲を切り、同名でも深さで区別する", () => {
    const ws = rows[0] as FileRow;
    expect(isExpanded(rows, ws)).toBe(true);
    const range = childRange(rows, ws);
    expect(rows.slice(range.start, range.end).map((r) => r.name)).toEqual([
      "goals",
      "a.md",
      "b.md",
    ]);
    expect(findChildRow(rows, "MEMORY.md", 0)?.index).toBe(4);
    expect(findChildRow(rows, "a.md", 2, range.start, range.end)?.index).toBe(2);
    expect(findChildRow(rows, "a.md", 1, range.start, range.end)).toBeNull();
    const mem = rows[4] as FileRow;
    expect(isExpanded(rows, mem)).toBe(false);
  });

  it("書き出しの注記は、付いている場合だけ取り除く", () => {
    const noted =
      "> **About this file.** 説明。This note is not part of the file.\n\n# MEMORY.md\n本文\n";
    expect(stripExportNote(noted)).toBe("# MEMORY.md\n本文\n");
    expect(stripExportNote("# 通常のファイル\n")).toBe("# 通常のファイル\n");
    expect(stripExportNote("> **About this file.** 注記だが標識が無い\n\n本文")).toBe(
      "> **About this file.** 注記だが標識が無い\n\n本文",
    );
  });
});
