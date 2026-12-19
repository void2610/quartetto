// qt-report の型と検証関数 (8.1)。外部依存なし (MR-02)。
// zod 版は schemas.ts の qtReportSchema にあり、同じ形を保つ (5.2)。

export const QT_REPORT_STATUSES = ["done", "blocked", "needs_input"] as const;
export type QtReportStatus = (typeof QT_REPORT_STATUSES)[number];

export interface QtReportArtifact {
  kind: string;
  ref: string;
}

export const WORKER_TEXT_ARTIFACT_KIND = "worker_text";
export const WORKER_TEXT_ARTIFACT_EVENT = "worker.text_artifact";
export const MAX_WORKER_TEXT_ARTIFACT_BYTES = 4096;

/** Intentionally supplied plain text, never a URL to fetch or an attachment reference. */
export function workerTextArtifact(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_WORKER_TEXT_ARTIFACT_BYTES || !value.trim())
    return null;
  for (const c of value) {
    const code = c.codePointAt(0) ?? 0;
    if (
      (code < 32 && !["\t", "\n", "\r"].includes(c)) ||
      (code >= 127 && code <= 159) ||
      (code >= 0xd800 && code <= 0xdfff)
    )
      return null;
  }
  return new TextEncoder().encode(value).length <= MAX_WORKER_TEXT_ARTIFACT_BYTES ? value : null;
}

export interface QtReport {
  lease_id: string;
  task_id: string;
  status: QtReportStatus;
  summary: string;
  pr: string | null;
  branch: string | null;
  questions: string[];
  artifacts: QtReportArtifact[];
  text_artifact?: string;
}

const LEASE_ID_RE = /^lse_[0-9a-f]{16}$/;
const TASK_ID_RE = /^tsk_[0-9a-f]{16}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return typeof value === "string" || value === null;
}

const REF_ALIASES = ["url", "path"] as const;

function artifactKindOf(ref: string): string {
  return /^https?:\/\//.test(ref) ? "url" : "file";
}

/** 値が qt-report の形を満たすか検証し、満たせば QtReport として返す。満たさなければ null */
export function validateQtReport(value: unknown): QtReport | null {
  if (!isRecord(value)) return null;
  const { lease_id, task_id, status, summary, pr, branch, questions, artifacts } = value;
  if (typeof lease_id !== "string" || !LEASE_ID_RE.test(lease_id)) return null;
  if (typeof task_id !== "string" || !TASK_ID_RE.test(task_id)) return null;
  if (typeof status !== "string" || !(QT_REPORT_STATUSES as readonly string[]).includes(status)) {
    return null;
  }
  if (typeof summary !== "string" || summary.length < 1) return null;
  const prValue = pr === undefined ? null : pr;
  const branchValue = branch === undefined ? null : branch;
  if (!isStringOrNull(prValue) || !isStringOrNull(branchValue)) return null;
  const questionsValue = questions === undefined ? [] : questions;
  if (!Array.isArray(questionsValue) || !questionsValue.every((q) => typeof q === "string")) {
    return null;
  }
  const rawArtifacts = artifacts === undefined ? [] : artifacts;
  if (!Array.isArray(rawArtifacts)) return null;
  // Worker が成果物を文字列だけで書いても報告全体を捨てない (捨てると終わった Worker が作業中に見える)
  const artifactsValue = rawArtifacts.map((a: unknown) => {
    if (typeof a === "string") return { kind: artifactKindOf(a), ref: a };
    if (!isRecord(a)) return a;
    // ref ではなく url や path で書かれた要素も、それを ref として受ける (報告全体を捨てないため)
    let item: Record<string, unknown> = a;
    const alias = REF_ALIASES.find((key) => typeof a[key] === "string");
    if (typeof a.ref !== "string" && alias !== undefined) {
      const { [alias]: ref, ...rest } = a;
      item = { ...rest, ref };
    }
    // kind を書き忘れた要素も、文字列だけの要素と同じく ref から種類を決めて受ける
    if ((typeof item.kind !== "string" || item.kind.length < 1) && typeof item.ref === "string") {
      item = { ...item, kind: artifactKindOf(item.ref) };
    }
    return item;
  });
  for (const a of artifactsValue) {
    if (!isRecord(a) || typeof a.kind !== "string" || a.kind.length < 1) return null;
    if (typeof a.ref !== "string" || a.ref.length < 1) return null;
  }
  const textArtifact = workerTextArtifact(value.text_artifact);
  return {
    lease_id,
    task_id,
    status: status as QtReportStatus,
    summary,
    pr: prValue,
    branch: branchValue,
    questions: questionsValue as string[],
    artifacts: artifactsValue as QtReportArtifact[],
    ...(textArtifact === null ? {} : { text_artifact: textArtifact }),
  };
}

/** 応答テキストから ```qt-report ブロックを取り出して検証する。JSON で読めなければ「キー: 値」の行として読む。無ければ null */
/** 報告を読むスレッドやセッションの lease。分かっていれば Worker が書き落とした lease_id・task_id を補う */
export interface QtReportOwner {
  lease_id: string;
  task_id: string;
}

function withOwner(value: unknown, owner?: QtReportOwner): unknown {
  return owner && isRecord(value) ? { ...owner, ...value } : value;
}

export function parseQtReport(text: string, owner?: QtReportOwner): QtReport | null {
  const raw = extractQtReportRaw(text);
  if (raw !== null) {
    try {
      const report = validateQtReport(withOwner(JSON.parse(raw), owner));
      if (report) return report;
    } catch {
      // 行の形として読み直す
    }
  }
  const lines = parseLineReport(text);
  return lines ? validateQtReport(withOwner(lines, owner)) : null;
}

// Muse は指示書の JSON ではなく「task: tsk_…」のような短い名前で書くことがある
const LINE_KEY_ALIASES: Record<string, string> = { lease: "lease_id", task: "task_id" };
const LINE_LIST_KEYS = new Set(["questions", "artifacts"]);
const LINE_NULL_VALUES = new Set(["", "null", "none", "なし", "~"]);

function unquote(value: string): string {
  const v = value.trim();
  return /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v;
}

/**
 * 「qt-report」の行の後に「キー: 値」と「- 項目」の行で書かれた報告を、JSON と同じ形の値へ写す。
 * 項目の値は文字列のままにし、検証は validateQtReport に任せる。status の行が無ければ null
 */
export function parseLineReport(text: string): Record<string, unknown> | null {
  const lines = text.split("\n");
  const marker = lines.findIndex((line) => /^(```)?qt-report$/.test(line.trim()));
  if (marker < 0) return null;
  const out: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const raw of lines.slice(marker + 1)) {
    const line = raw.trim();
    if (line === "```") break;
    if (!line) continue;
    const item = line.match(/^-\s+(.*)$/);
    if (item && listKey) {
      (out[listKey] as string[]).push(unquote(item[1] as string));
      continue;
    }
    const kv = line.match(/^([A-Za-z_]+)\s*:\s*(.*)$/);
    if (!kv) {
      listKey = null;
      continue;
    }
    const key = LINE_KEY_ALIASES[kv[1] as string] ?? (kv[1] as string);
    const value = unquote(kv[2] as string);
    if (LINE_LIST_KEYS.has(key)) {
      out[key] = value && value !== "[]" ? [value] : [];
      listKey = key;
    } else {
      out[key] = LINE_NULL_VALUES.has(value.toLowerCase()) ? null : value;
      listKey = null;
    }
  }
  return "status" in out ? out : null;
}

/** qt-report ブロックが存在するが検証に失敗しているかを区別するための生抽出 */
export function extractQtReportRaw(text: string): string | null {
  const match = text.match(/```qt-report\s*\n([\s\S]*?)\n```/);
  if (match?.[1]) return match[1];
  // FIX-44: 画面から読むと囲みが崩れ、「qt-report」の行の後にキーの間へ空行の入った JSON が続く形になる
  const lines = text.split("\n");
  const marker = lines.findIndex((line) => line.trim() === "qt-report");
  if (marker < 0) return null;
  const rest = lines.slice(marker + 1).join("\n");
  const start = rest.indexOf("{");
  if (start < 0) return null;
  // 対応する閉じ括弧までを切り出す (文字列の中の括弧は数えない)
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < rest.length; i++) {
    const ch = rest[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return rest.slice(start, i + 1);
    }
  }
  return null;
}
