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
  | { kind: "quartetto" }
  | { kind: "settings" };

/** # を読む。未指定・未知の URL では概況を開く */
export function parseRoute(hash: string): ConsoleRoute {
  const h = hash.replace(/^#\/?/, "");
  if (h === "machines" || h === "ai" || h === "quartetto" || h === "settings") return { kind: h };
  const host = /^machines\/([^/]+)$/.exec(h)?.[1];
  try {
    if (host) return { kind: "machines", hostId: decodeURIComponent(host) };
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
  return `#/${route.kind}`;
}
