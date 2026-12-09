// qt-muse record の純粋な部分: 記録の整形 (値を残さない) と、押してよい操作の判定。
// 記録に残すのは方式・ID を {id} に置き換えたパス・本文の鍵の形・応答の状態・
// 応答 JSON の鍵の形だけ。値・Cookie・認証ヘッダー・トークンは一切残さない。

export type JsonShape =
  | { type: "string" | "number" | "boolean" | "null" | "unknown" }
  | { type: "array"; items: JsonShape | null }
  | { type: "object"; keys: Record<string, JsonShape> }
  | { type: "form"; keys: string[] }
  | { type: "non-json"; content_type: string };

const MAX_DEPTH = 5;

/** JSON の値から、値そのものを含まない「鍵の形」だけを作る */
export function shapeOfJson(value: unknown, depth = 0): JsonShape {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return {
      type: "array",
      items: value.length > 0 && depth < MAX_DEPTH ? shapeOfJson(value[0], depth + 1) : null,
    };
  }
  if (typeof value === "object") {
    if (depth >= MAX_DEPTH) return { type: "object", keys: {} };
    const keys: Record<string, JsonShape> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      keys[key] = shapeOfJson((value as Record<string, unknown>)[key], depth + 1);
    }
    return { type: "object", keys };
  }
  if (typeof value === "string") return { type: "string" };
  if (typeof value === "number") return { type: "number" };
  if (typeof value === "boolean") return { type: "boolean" };
  return { type: "unknown" };
}

/** 要求・応答の本文 (文字列) から鍵の形だけを作る。JSON でなければ形式の種類だけを残す */
export function shapeOfBody(
  text: string | null | undefined,
  contentType?: string,
): JsonShape | null {
  if (text === null || text === undefined || text === "") return null;
  const ct = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct.includes("json") || ct === "") {
    try {
      return shapeOfJson(JSON.parse(text));
    } catch {
      if (ct.includes("json")) return { type: "non-json", content_type: ct };
    }
  }
  if (ct.includes("x-www-form-urlencoded")) {
    const keys = [...new Set([...new URLSearchParams(text).keys()])].sort();
    return { type: "form", keys };
  }
  if (ct.includes("multipart/form-data")) {
    const keys = [...new Set([...text.matchAll(/name="([^"]+)"/g)].map((m) => m[1] ?? ""))]
      .filter(Boolean)
      .sort();
    return { type: "form", keys };
  }
  return { type: "non-json", content_type: ct || "unknown" };
}

const ID_SEGMENT =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d{4,}|[A-Za-z0-9_-]{24,})$/i;

/** URL のパスの中の ID らしい節を {id} に置き換え、クエリは鍵の名前だけを残す */
export function sanitizeUrlPath(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl.split("?")[0] ?? rawUrl;
  }
  const path = url.pathname
    .split("/")
    .map((seg) => {
      if (!seg) return seg;
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // デコードできない節はそのまま判定する
      }
      return ID_SEGMENT.test(decoded) || decoded.includes("@") ? "{id}" : seg;
    })
    .join("/");
  const queryKeys = [...new Set([...url.searchParams.keys()])].sort();
  return queryKeys.length > 0 ? `${path}?${queryKeys.join("&")}` : path;
}

export interface RecordedRequest {
  kind: "http" | "websocket";
  method: string;
  /** ID を {id} に置き換えたパス (クエリは鍵名のみ) */
  path: string;
  resource_type?: string;
  request_shape?: JsonShape | null;
  status?: number;
  response_shape?: JsonShape | null;
  /** WebSocket のフレームの鍵の形 (送受あわせて重複を除く) */
  frame_shapes?: JsonShape[];
}

export interface ScreenRecord {
  screen: string;
  /** 開いた画面のパス ({id} 置き換え済み)。開けなければ null */
  path: string | null;
  ui_names: string[];
  requests: RecordedRequest[];
  note?: string;
}

export interface RecordOutput {
  recorded_at: string;
  screens: ScreenRecord[];
}

function shapeKey(shape: JsonShape | null | undefined): string {
  return shape ? JSON.stringify(shape) : "";
}

/** 同じ方式・パス・形の要求を1件にまとめる (状態が違うものは分ける) */
export function dedupeRequests(entries: RecordedRequest[]): RecordedRequest[] {
  const byKey = new Map<string, RecordedRequest>();
  for (const e of entries) {
    const key = [
      e.kind,
      e.method,
      e.path,
      e.status ?? "",
      shapeKey(e.request_shape),
      shapeKey(e.response_shape),
      (e.frame_shapes ?? []).map((s) => shapeKey(s)).join(","),
    ].join("\n");
    if (!byKey.has(key)) byKey.set(key, e);
  }
  return [...byKey.values()];
}

/** record の間に押さない操作 (変更を起こすもの)。名前の収集だけ行う */
export const DENIED_ACTION_PARTS = [
  "送信",
  "削除",
  "作成",
  "保存",
  "承認",
  "支払",
  "購入",
  "ログアウト",
  "サインアウト",
  "退会",
  "Send",
  "Delete",
  "Create",
  "Save",
  "Approve",
  "Pay",
  "Log out",
  "Sign out",
  "Remove",
  "Checkout",
] as const;

export function isDeniedAction(name: string): boolean {
  return DENIED_ACTION_PARTS.some((part) => name.includes(part));
}

/** タブや開閉など、変更を起こさない操作として押してよいかの判定 */
export function isSafeAction(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return !isDeniedAction(trimmed);
}

/** 記録する画面の計画。path はサイドバーのリンクから見つけたものを優先し、無ければ候補のパスを使う */
export interface ScreenPlan {
  id: string;
  /** サイドバーや設定で探す名前の候補 */
  names: string[];
  /** リンクが見つからないときに試すパスの候補 */
  paths: string[];
  kind: "page" | "settings";
}

export const PAGE_SCREENS: ScreenPlan[] = [
  { id: "home", names: ["メインチャット", "Main chat"], paths: ["/"], kind: "page" },
  { id: "search", names: ["検索", "Search"], paths: ["/"], kind: "page" },
  { id: "feed", names: ["フィード", "Feed"], paths: ["/feed"], kind: "page" },
  { id: "ideas", names: ["アイデア", "Ideas"], paths: ["/ideas"], kind: "page" },
  { id: "goals", names: ["目標", "Goals"], paths: ["/goals"], kind: "page" },
  { id: "library", names: ["ライブラリ", "Library"], paths: ["/library"], kind: "page" },
  { id: "spaces", names: ["スペース", "Spaces"], paths: ["/spaces"], kind: "page" },
  { id: "side-chats", names: ["サイドチャット", "Side chats"], paths: ["/"], kind: "page" },
];

export const SETTINGS_SCREENS: ScreenPlan[] = [
  { id: "settings-general", names: ["一般", "General"], paths: [], kind: "settings" },
  {
    id: "settings-browser",
    names: ["ブラウザー", "ブラウザ", "Browser"],
    paths: [],
    kind: "settings",
  },
  { id: "settings-connectors", names: ["コネクター", "Connectors"], paths: [], kind: "settings" },
  { id: "settings-wallet", names: ["ウォレット", "Wallet"], paths: [], kind: "settings" },
  {
    id: "settings-secure-storage",
    names: ["セキュアストレージ", "Secure storage", "Secure Storage"],
    paths: [],
    kind: "settings",
  },
  {
    id: "settings-permissions",
    names: ["アクセス許可", "Permissions"],
    paths: [],
    kind: "settings",
  },
  {
    id: "settings-message-channels",
    names: ["メッセージチャネル", "Message channels"],
    paths: [],
    kind: "settings",
  },
  { id: "settings-devices", names: ["デバイス", "Devices"], paths: [], kind: "settings" },
  {
    id: "settings-data-controls",
    names: ["データコントロール", "Data controls"],
    paths: [],
    kind: "settings",
  },
  {
    id: "settings-help",
    names: ["ヘルプとサポート", "Help and support", "Help"],
    paths: [],
    kind: "settings",
  },
  { id: "settings-legal", names: ["法的情報", "Legal"], paths: [], kind: "settings" },
];

/** アクセス許可の画面の中のタブ */
export const PERMISSION_TAB_NAMES = [
  "アクティビティ",
  "Activity",
  "承認",
  "本人確認",
  "Identity",
  "メール",
  "Email",
] as const;

/** UI の名前の一覧を、重複を除いて出てきた順に並べる */
export function dedupeNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.replace(/\s+/g, " ").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}
