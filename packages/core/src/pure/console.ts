// Console (15節) の型と検証。外部依存なし (MR-02: mod へコピーされる)。
// RPC の入出力の型は Hub と Console がここで共有する (CN-09)。
export * from "./console-types.js";
export * from "./console-tasks.js";
export * from "./console-events.js";

/** URL の # で開いている画面 */
export type ConsoleRoute =
  | { kind: "overview" }
  | { kind: "machines"; hostId?: string }
  | { kind: "ai" }
  | { kind: "projects"; projectId?: string }
  | { kind: "quartetto" }
  | { kind: "settings" };

/** プロジェクトを追加する画面。プロジェクトの id には使えない文字にする */
export const NEW_PROJECT = "+";

const PLAIN = ["machines", "ai", "projects", "quartetto", "settings"] as const;

/** # を読む。未指定・未知の URL では概況を開く */
export function parseRoute(hash: string): ConsoleRoute {
  const h = hash.replace(/^#\/?/, "");
  const plain = PLAIN.find((kind) => kind === h);
  if (plain) return { kind: plain };
  const [, kind, id] = /^(machines|projects)\/([^/]+)$/.exec(h) ?? [];
  try {
    if (kind === "machines" && id) return { kind, hostId: decodeURIComponent(id) };
    if (kind === "projects" && id) return { kind, projectId: decodeURIComponent(id) };
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
  return { kind: "overview" };
}

/** route から # を作る (parseRoute と往復する) */
export function routeHash(route: ConsoleRoute): string {
  if (route.kind === "overview") return "#/";
  if (route.kind === "machines" && route.hostId)
    return `#/machines/${encodeURIComponent(route.hostId)}`;
  if (route.kind === "projects" && route.projectId)
    return `#/projects/${encodeURIComponent(route.projectId)}`;
  return `#/${route.kind}`;
}
