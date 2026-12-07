// qt-report の型と検証関数 (8.1)。外部依存なし (MR-02)。
// zod 版は schemas.ts の qtReportSchema にあり、同じ形を保つ (5.2)。

export const QT_REPORT_STATUSES = ["done", "blocked", "needs_input"] as const;
export type QtReportStatus = (typeof QT_REPORT_STATUSES)[number];

export interface QtReportArtifact {
  kind: string;
  ref: string;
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
}

const LEASE_ID_RE = /^lse_[0-9a-f]{16}$/;
const TASK_ID_RE = /^tsk_[0-9a-f]{16}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return typeof value === "string" || value === null;
}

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
    // ref ではなく url で書かれた要素も、url を ref として受ける (報告全体を捨てないため)
    let item: Record<string, unknown> = a;
    if (typeof a.ref !== "string" && typeof a.url === "string") {
      const { url, ...rest } = a;
      item = { ...rest, ref: url };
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
  return {
    lease_id,
    task_id,
    status: status as QtReportStatus,
    summary,
    pr: prValue,
    branch: branchValue,
    questions: questionsValue as string[],
    artifacts: artifactsValue as QtReportArtifact[],
  };
}

/** 応答テキストから ```qt-report ブロックを取り出して検証する。無ければ null */
export function parseQtReport(text: string): QtReport | null {
  const raw = extractQtReportRaw(text);
  if (raw === null) return null;
  try {
    return validateQtReport(JSON.parse(raw));
  } catch {
    return null;
  }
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
