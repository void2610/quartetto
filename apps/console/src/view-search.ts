export interface MatchSegment {
  text: string;
  hit: boolean;
}

/** 検索で一致した部分を太字に分ける。大文字小文字は区別しない */
export function matchSegments(text: string, query: string): MatchSegment[] {
  const q = query.trim().toLowerCase();
  if (!q) return [{ text, hit: false }];
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return [{ text, hit: false }];
  const parts: MatchSegment[] = [];
  if (idx > 0) parts.push({ text: text.slice(0, idx), hit: false });
  parts.push({ text: text.slice(idx, idx + q.length), hit: true });
  if (idx + q.length < text.length) parts.push({ text: text.slice(idx + q.length), hit: false });
  return parts;
}

/** 検索の部分一致 (大文字小文字は区別しない) */
export function includesQuery(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q.length === 0 || text.toLowerCase().includes(q);
}

/** 検索のパレットを開閉するキー (⌘K / Ctrl+K) */
export function isSearchShortcut(e: { metaKey: boolean; ctrlKey: boolean; key: string }): boolean {
  return (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
}

/** 題名の先頭の番号 (「FIX-42：…」の FIX-42、「#198：…」の #198)。番号が無ければ null */
export function titleNumber(title: string): string | null {
  const head = title.split(/[：:]/, 1)[0]?.trim() ?? "";
  return /^([A-Z]+-\d+|#\d+)$/.test(head) ? head : null;
}
