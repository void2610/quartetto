// $.tool.call の戻り値を、実際に使う値へほどく。
// 実物は { result: [{ type: "text", text: "<JSON文字列>" }] } の形で返り、
// JSON の中身は { ccr: ... } で包まれている (2026-11-28 実セッションで確認)。
// そのまま辞書として読むと全ての値が undefined になり、状態判定が壊れる。

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // 他のセッションの記録は <other-session …> の包みと説明文の中に JSON が入って返る (2026-11-29 実セッションで確認)
    const start = text.search(/[{[]/);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1)) as unknown;
      } catch {
        // 包みの中も JSON でなければ文字列のまま返す
      }
    }
    return text;
  }
}

/** 自前ツール (qt_*) の結果。オブジェクトのまま返すと、実物のエンジン (2.1.332) が出力の形 (文字列か配列) に合わないとして拒否する */
export function toToolResultText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function unwrapToolResult(res: unknown): unknown {
  let value: unknown = res;
  if (isRecord(value) && "result" in value) value = value.result;
  // MCP の CallToolResult の形 ({ content: [...] }) と、text のブロック1つだけの形も読む
  if (isRecord(value) && Array.isArray(value.content)) value = value.content;
  if (isRecord(value) && value.type === "text" && typeof value.text === "string") value = [value];
  if (Array.isArray(value)) {
    const texts = value
      .filter(
        (b): b is { type: string; text: string } =>
          isRecord(b) && b.type === "text" && typeof b.text === "string",
      )
      .map((b) => b.text);
    if (texts.length === 0) return value;
    value = parseJsonText(texts.join(""));
  } else if (typeof value === "string") {
    value = parseJsonText(value);
  }
  // ccr ラッパーを外す (値が文字列なら更に JSON として読む)
  for (let depth = 0; depth < 3 && isRecord(value) && "ccr" in value; depth++) {
    const inner: unknown = value.ccr;
    value = typeof inner === "string" ? parseJsonText(inner) : inner;
  }
  return value;
}

/** エラー通知を通常の結果からほどく前に止める。エラーの本文は運用ログに流さない。 */
export function unwrapCheckedToolResult(name: string, response: unknown): unknown {
  if (isRecord(response)) {
    if (typeof response.deny === "string")
      throw new Error(`${name} が拒否されました: ${response.deny}`);
    if (
      response.isError === true ||
      (isRecord(response.result) && response.result.isError === true)
    )
      throw new Error(`${name} がエラーを返しました`);
  }
  return unwrapToolResult(response);
}
