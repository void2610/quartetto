// Console に出す成果物の種類・題・開く先・日付の区切り (docs/design/console の ChatArtifacts と Artifacts)

/** 人間向けの成果物のまとまり。verify_check などの機械の記録は入らない */
export type ArtifactGroup = "report" | "pr" | "commit";

export const ARTIFACT_GROUPS: readonly ArtifactGroup[] = ["report", "pr", "commit"];

export const ARTIFACT_GROUP_KINDS: Readonly<Record<ArtifactGroup, readonly string[]>> = {
  report: ["doc", "url", "file", "video", "image"],
  pr: ["pr"],
  commit: ["commit"],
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

const HTTP_REF = /^https?:\/\//;
const GITHUB_COMMIT_URL = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/commit\/([0-9a-f]{7,40})/i;
const DIVERSION_COMMIT_URL =
  /^https:\/\/app\.diversion\.dev\/repo\/[^/\s]+\/commit\/(dv\.commit\.\d+)/i;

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

/** 作業カードに出す成果物の件数 */
export const LEASE_CARD_ARTIFACTS = 3;

/** 成果物の画面の1ページの件数 */
export const ARTIFACTS_PAGE_SIZE = 30;
