// 完了の関門で数える成果物の URL。報告の pr と、ref が http(s) の artifacts だけが成果物になる

export interface DeliverableUrl {
  kind: string;
  ref: string;
}

export interface DeliverableReportLike {
  pr?: string | null;
  artifacts?: readonly { kind?: string | null; ref?: string | null }[] | null;
}

const HTTP_REF = /^https?:\/\//;
const GITHUB_COMMIT_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/commit\/[0-9a-f]{7,40}\b/i;
const DIVERSION_COMMIT_URL =
  /^https:\/\/app\.diversion\.dev\/repo\/dv\.repo\.[0-9a-f-]+\/commit\/dv\.commit\.\d+(?:[/?#]|$)/i;

// 開いてもサービスの入口が出るだけで、成果物そのものを指さない URL の host
const SERVICE_HOME_HOSTS = new Set([
  "muse.ai",
  "github.com",
  "claude.ai",
  "diversion.dev",
  "www.diversion.dev",
]);

/** 成果物を指さないサービスの URL か (入口のパスの無い URL と、押すと Diversion が開くだけのコミット以外の URL) */
export function isServiceOnlyUrl(ref: string): boolean {
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return false;
  }
  const host = url.host.toLowerCase();
  if (host === "app.diversion.dev") return !DIVERSION_COMMIT_URL.test(ref);
  return SERVICE_HOME_HOSTS.has(host) && url.pathname === "/" && !url.search && !url.hash;
}

// Worker が Diversion の API の道 (repos/…/commits/…) で書くことがあり、そのままでは画面で開けない
const DIVERSION_API_COMMIT_URL =
  /^https:\/\/app\.diversion\.dev\/repos\/(dv\.repo\.[0-9a-f-]+)\/commits\/(dv\.commit\.\d+)\/?$/i;

/** 成果物の URL を、押して成果物そのものが開く形にそろえる */
export function canonicalDeliverableRef(ref: string): string {
  const m = DIVERSION_API_COMMIT_URL.exec(ref);
  return m ? `https://app.diversion.dev/repo/${m[1]}/commit/${m[2]}/view` : ref;
}

/** 種類が url の GitHub と Diversion のコミットの URL は commit として扱う。それ以外は渡された種類のまま */
export function normalizeArtifactKind(kind: string, ref: string): string {
  return kind === "url" && (GITHUB_COMMIT_URL.test(ref) || DIVERSION_COMMIT_URL.test(ref))
    ? "commit"
    : kind;
}

/** 報告から成果物の URL を取り出す。種類が書かれていない URL は url として扱う */
export function deliverableUrls(
  report: DeliverableReportLike | null | undefined,
): DeliverableUrl[] {
  if (!report) return [];
  const out: DeliverableUrl[] = [];
  if (typeof report.pr === "string" && report.pr.length > 0) {
    out.push({ kind: "pr", ref: report.pr });
  }
  for (const a of report.artifacts ?? []) {
    if (typeof a?.ref !== "string") continue;
    const ref = canonicalDeliverableRef(a.ref);
    if (!HTTP_REF.test(ref) || isServiceOnlyUrl(ref)) continue;
    const kind = typeof a.kind === "string" && a.kind.length > 0 ? a.kind : "url";
    out.push({ kind: normalizeArtifactKind(kind, ref), ref });
  }
  return out;
}

/** ref が http(s) の成果物かどうか (Hub のタスクに付いた成果物の判定に使う) */
export function isDeliverableRef(ref: unknown): ref is string {
  return typeof ref === "string" && HTTP_REF.test(ref);
}

/** 人の手の作業が済んだことを、Hub にある記録を成果物にして示す種類 */
export const HUMAN_DONE_KIND = "human_done";

const HUMAN_DONE_REF = /^(?:con_[0-9a-f]{16}|evt_[0-9]+)$/;

/** human_done の ref の形か (人間の発言 con_… か、そのタスクの出来事 evt_<seq>) */
export function isHumanDoneRef(ref: unknown): ref is string {
  return typeof ref === "string" && HUMAN_DONE_REF.test(ref);
}

/** evt_<seq> の ref から出来事の seq を取る。形が違えば null */
export function humanDoneEventSeq(ref: unknown): number | null {
  if (typeof ref !== "string") return null;
  const m = /^evt_([0-9]+)$/.exec(ref);
  return m ? Number(m[1]) : null;
}

/** 成果物が human_done (人の手の作業の済みの記録) か */
export function isHumanDoneArtifact(
  artifact: { kind?: unknown; ref?: unknown } | null | undefined,
): boolean {
  return artifact?.kind === HUMAN_DONE_KIND && isHumanDoneRef(artifact.ref);
}

function nonEmptyString(v: unknown): boolean {
  return typeof v === "string" && v.trim().length > 0;
}

/**
 * 人の手の作業のタスクか。data.waiting_on が human だったことがあり
 * (いま human か、wasWaitingOnHuman)、data.human_action か data.why_human の
 * どちらかを持つもの。古いタスクには human_action が無く why_human だけのものがあり、
 * 人間が済んだと伝えた後は human_action が消えて waiting_on も conductor や
 * condition に移るので、いまの waiting_on だけでは見分けない
 */
export function isHumanActionTask(
  data: Record<string, unknown> | null | undefined,
  wasWaitingOnHuman = false,
): boolean {
  if (!data) return false;
  if (!nonEmptyString(data.human_action) && !nonEmptyString(data.why_human)) return false;
  return data.waiting_on === "human" || wasWaitingOnHuman;
}

// 済んでいないことを言う文。済んだと言う語が含まれていても完了にしない
const NOT_DONE_TEXT =
  /まだ|済んでいない|済んでない|終わっていない|終わってない|やっていない|やってない|できていない|できてない|未完了|not\s+done|not\s+finished/i;
// 済んだことを言う文
const DONE_TEXT =
  /済んだ|済みました|済み|終わった|終わりました|完了|やった|やりました|できた|できました|\bdone\b|\bfinished\b|\bcomplete[d]?\b/i;

/**
 * Console の go の文が、人の手の作業が済んだことを言うか。
 * タスクの data.done_label (go ボタンの文) と同じ文も済んだと言うものとして扱う
 */
export function isHumanDoneText(
  text: string | null | undefined,
  doneLabel?: string | null,
): boolean {
  if (typeof text !== "string" || text.trim().length === 0) return false;
  const trimmed = text.trim();
  if (typeof doneLabel === "string" && doneLabel.trim().length > 0 && trimmed === doneLabel.trim())
    return true;
  if (NOT_DONE_TEXT.test(trimmed)) return false;
  return DONE_TEXT.test(trimmed);
}
