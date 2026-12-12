// Console に出す成果物の種類・題・開く先・日付の区切り (docs/design/console の ChatArtifacts と Artifacts)

/** 人間向けの成果物のまとまり。verify_check・organizer_run などの機械の記録は入らない */
export type ArtifactGroup = "report" | "pr" | "commit";

export const ARTIFACT_GROUPS: readonly ArtifactGroup[] = ["report", "pr", "commit"];

export const ARTIFACT_GROUP_KINDS: Readonly<Record<ArtifactGroup, readonly string[]>> = {
  report: ["doc", "url", "file", "video", "image"],
  pr: ["pr"],
  commit: ["commit"],
};

export const ARTIFACT_GROUP_LABELS: Readonly<Record<ArtifactGroup, string>> = {
  report: "レポート",
  pr: "PR",
  commit: "コミット",
};

/** 人間向けの成果物の kind のすべて */
export const HUMAN_ARTIFACT_KINDS: readonly string[] = ARTIFACT_GROUPS.flatMap(
  (g) => ARTIFACT_GROUP_KINDS[g],
);

export function isArtifactGroup(value: unknown): value is ArtifactGroup {
  return typeof value === "string" && (ARTIFACT_GROUPS as readonly string[]).includes(value);
}

/** kind が属するまとまり。人間向けでなければ null */
export function artifactGroupOf(kind: string): ArtifactGroup | null {
  for (const g of ARTIFACT_GROUPS) if (ARTIFACT_GROUP_KINDS[g].includes(kind)) return g;
  return null;
}

/** 行の2行目に出す種類の名前。人間向けでないものは kind をそのまま出す */
export function artifactKindLabel(kind: string): string {
  if (kind === "video") return "録画";
  if (kind === "image") return "画像";
  const group = artifactGroupOf(kind);
  return group ? ARTIFACT_GROUP_LABELS[group] : kind;
}

export type PrState = "merged" | "closed" | "open";

export const PR_STATE_LABELS: Readonly<Record<PrState, string>> = {
  merged: "マージ済み",
  closed: "閉じた",
  open: "レビュー待ち",
};

/** PR の artifact の state を3つに寄せる (changes_requested・ci_failed なども開いている) */
export function prStateOf(state: string | null | undefined): PrState {
  if (state === "merged") return "merged";
  if (state === "closed") return "closed";
  return "open";
}

const HTTP_REF = /^https?:\/\//;
const REPO_PR = /^([^/\s#@]+)\/([^/\s#@]+)#(\d+)$/;
const REPO_SHA = /^([^/\s#@]+)\/([^/\s#@]+)@([0-9a-f]{7,40})$/i;
const BARE_SHA = /^[0-9a-f]{7,40}$/i;
const GITHUB_PR_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/;
const GITHUB_COMMIT_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/commit\/([0-9a-f]{7,40})/i;
const DIVERSION_COMMIT_URL =
  /^https:\/\/app\.diversion\.dev\/repo\/[^/\s]+\/commit\/(dv\.commit\.\d+)/i;

const HUB_MEDIA = /\/v1\/media\/(med_[0-9a-f]{16})$/;

/**
 * 成果物そのものを開く URL。http(s) の ref はそのまま、「owner/repo#n」は GitHub の PR、
 * 「owner/repo@sha」は GitHub のコミット。sha だけのコミットはプロジェクトの repo で補う。作れなければ null
 */
export function artifactHref(kind: string, ref: string, repo?: string | null): string | null {
  // Hub の録画・画像は認証が要るので、Console の口から開く
  const media = kind === "video" || kind === "image" ? HUB_MEDIA.exec(ref) : null;
  if (media) return `/api/media/${media[1]}`;
  if (HTTP_REF.test(ref)) return ref;
  const pr = REPO_PR.exec(ref);
  if (pr) return `https://github.com/${pr[1]}/${pr[2]}/pull/${pr[3]}`;
  const sha = REPO_SHA.exec(ref);
  if (sha) return `https://github.com/${sha[1]}/${sha[2]}/commit/${sha[3]}`;
  if (kind === "commit" && repo && BARE_SHA.test(ref)) {
    return `https://github.com/${repo}/commit/${ref}`;
  }
  return null;
}

/**
 * ref を1語に縮める (題の無いものの最後の手)。GitHub の PR は owner/repo#n、
 * コミットは狭い行でも sha が切れないよう持ち主を外した repo@sha7、ほかの URL はホストとパス
 */
export function artifactRefText(kind: string, ref: string): string {
  const pull = GITHUB_PR_URL.exec(ref);
  if (pull) return `PR ${pull[1]}/${pull[2]}#${pull[3]}`;
  const commit = GITHUB_COMMIT_URL.exec(ref);
  if (commit) return `${commit[2]}@${commit[3]?.slice(0, 7)}`;
  const dv = DIVERSION_COMMIT_URL.exec(ref);
  if (dv) return `Diversion ${dv[1]}`;
  if (HTTP_REF.test(ref)) {
    try {
      const url = new URL(ref);
      return `${url.host}${url.pathname.replace(/\/$/, "")}`;
    } catch {
      return ref;
    }
  }
  const sha = REPO_SHA.exec(ref);
  if (sha) return `${sha[2]}@${sha[3]?.slice(0, 7)}`;
  const pr = REPO_PR.exec(ref);
  if (pr) return `PR ${pr[1]}/${pr[2]}#${pr[3]}`;
  if (kind === "commit" && BARE_SHA.test(ref)) return ref.slice(0, 7);
  return ref;
}

/** data.title か data.message の1行目。どちらも無ければ null */
export function artifactOwnTitle(data: Record<string, unknown> | null | undefined): string | null {
  for (const key of ["title", "message"]) {
    const v = data?.[key];
    if (typeof v !== "string") continue;
    const line = v.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (line) return line.trim();
  }
  return null;
}

const FILE_SEGMENT = /^https?:\/\/[^/?#]+\/(?:[^?#]*\/)?([^/?#]+\.[A-Za-z0-9]{1,8})(?:[?#].*)?$/;

/** http(s) の ref の最後の、拡張子のあるファイル名 (URL のまま)。無ければ null */
export function artifactFileSegment(ref: string): string | null {
  return FILE_SEGMENT.exec(ref)?.[1] ?? null;
}

function decodedFileName(ref: string): string | null {
  const seg = artifactFileSegment(ref);
  if (!seg) return null;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * 行の題。成果物の題 → URL のファイル名 → タスクの題 → ref を縮めたもの の順。
 * 題の無い画像や動画がどれもタスクの題になって見分けられなくなるので、ファイル名をタスクの題より先にする。
 * タスクの中 (作業カード・タスクの詳細) ではタスクの題はもう出ているので、taskTitle を渡さない
 */
export function artifactTitle(
  artifact: { kind: string; ref: string; title?: string | null },
  taskTitle?: string | null,
): string {
  if (artifact.title) return artifact.title;
  const file = decodedFileName(artifact.ref);
  if (file) return file;
  if (taskTitle) return taskTitle;
  return artifactRefText(artifact.kind, artifact.ref);
}

/**
 * 行の2行目の真ん中。PR は状態、コミットは短い sha、ほかの URL はホスト。
 * 題にもう出ている語なら null (題の無いコミットは題が repo@sha7 になるので重ねない)
 */
export function artifactPlaceText(
  kind: string,
  ref: string,
  state: string | null | undefined,
  shownTitle: string,
): string | null {
  const place = placeOf(kind, ref, state);
  return place && !shownTitle.includes(place) ? place : null;
}

function placeOf(kind: string, ref: string, state: string | null | undefined): string | null {
  if (kind === "pr") return PR_STATE_LABELS[prStateOf(state)];
  // Hub に置いた録画・画像のホストは、どれでも同じで見分けに使えない
  if ((kind === "video" || kind === "image") && HUB_MEDIA.test(ref)) return null;
  const commit = GITHUB_COMMIT_URL.exec(ref);
  if (commit) return commit[3]?.slice(0, 7) ?? null;
  if (HTTP_REF.test(ref)) {
    try {
      return new URL(ref).host;
    } catch {
      return null;
    }
  }
  const sha = REPO_SHA.exec(ref);
  if (sha) return sha[3]?.slice(0, 7) ?? null;
  if (kind === "commit" && BARE_SHA.test(ref)) return ref.slice(0, 7);
  return ref;
}

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

function jstDay(ms: number): { y: number; m: number; d: number; key: number } {
  const t = new Date(ms + JST_OFFSET_MS);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth() + 1;
  const d = t.getUTCDate();
  return { y, m, d, key: Math.floor((ms + JST_OFFSET_MS) / 86_400_000) };
}

/** 一覧の日付の区切り (日本時間)。今日・昨日・M月D日、年が違えば YYYY年M月D日 */
export function artifactDayLabel(iso: string, now: Date): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const day = jstDay(ms);
  const today = jstDay(now.getTime());
  if (day.key === today.key) return "今日";
  if (day.key === today.key - 1) return "昨日";
  if (day.y !== today.y) return `${day.y}年${day.m}月${day.d}日`;
  return `${day.m}月${day.d}日`;
}

/** 作った順に並んだ行を、日付の区切りごとにまとめる (並びは変えない) */
export function groupArtifactsByDay<T extends { created_at: string }>(
  items: readonly T[],
  now: Date,
): { label: string; items: T[] }[] {
  const out: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = artifactDayLabel(item.created_at, now);
    const last = out.at(-1);
    if (last && last.label === label) last.items.push(item);
    else out.push({ label, items: [item] });
  }
  return out;
}

/** 作業カードに出す成果物の件数 */
export const LEASE_CARD_ARTIFACTS = 3;

/** 成果物の画面の1ページの件数 */
export const ARTIFACTS_PAGE_SIZE = 30;
