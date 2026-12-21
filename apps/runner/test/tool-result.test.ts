import { describe, expect, it } from "vitest";
import { toToolResultText, unwrapToolResult } from "../src/tool-result.js";

describe("toToolResultText", () => {
  it("オブジェクトは JSON の文字列にする", () => {
    const text = toToolResultText({ error: { code: "not_found", message: "x" } });
    expect(typeof text).toBe("string");
    expect(JSON.parse(text)).toEqual({ error: { code: "not_found", message: "x" } });
  });

  it("文字列はそのまま返す", () => {
    expect(toToolResultText("ok")).toBe("ok");
  });

  it("unwrapToolResult で元の値に戻せる", () => {
    const value = { items: [{ id: "tsk_1" }], next_cursor: null };
    expect(unwrapToolResult({ result: toToolResultText(value) })).toEqual(value);
  });
});
