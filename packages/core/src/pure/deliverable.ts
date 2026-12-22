// 完了の関門で数える成果物の URL。報告の pr と、ref が http(s) の artifacts だけが成果物になる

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

/** 種類が url の GitHub と Diversion のコミットの URL は commit として扱う。それ以外は渡された種類のまま */
export function normalizeArtifactKind(kind: string, ref: string): string {
  return kind === "url" && (GITHUB_COMMIT_URL.test(ref) || DIVERSION_COMMIT_URL.test(ref))
    ? "commit"
    : kind;
}
