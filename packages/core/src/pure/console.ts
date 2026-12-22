// Console (15節) の型と検証。外部依存なし (MR-02: mod へコピーされる)。
// RPC の入出力の型は Hub と Console がここで共有する (CN-09)。
export * from "./console-content.js";
export * from "./console-types.js";
export * from "./console-tasks.js";
export * from "./console-events.js";

/** CN-23: URL の # で開いているもの */
export type ConsoleRoute =
  | { kind: "overview" }
  | { kind: "project"; projectId: string }
  | { kind: "project-none" }
  | { kind: "tasks"; finished: boolean }
  | { kind: "task"; taskId: string }
  | { kind: "reviews" }
  | { kind: "resources" }
  | { kind: "agent"; agentId: string }
  | { kind: "host"; hostId: string }
  | { kind: "artifacts" };

/** CN-23: # を読む。未指定・未知の URL ではホームを開く */
export function parseRoute(hash: string): ConsoleRoute {
  try {
    return readRoute(hash);
  } catch (error) {
    if (error instanceof URIError) return { kind: "overview" };
    throw error;
  }
}
function readRoute(hash: string): ConsoleRoute {
  const h = hash.replace(/^#/, "");
  if (h === "/projects/none") return { kind: "project-none" };
  const project = /^\/projects\/(.+)$/.exec(h);
  if (project) return { kind: "project", projectId: decodeURIComponent(project[1] ?? "") };
  if (h === "/tasks") return { kind: "tasks", finished: false };
  if (h === "/tasks?finished") return { kind: "tasks", finished: true };
  if (h === "/reviews") return { kind: "reviews" };
  const task = /^\/tasks\/(.+)$/.exec(h);
  if (task) return { kind: "task", taskId: decodeURIComponent(task[1] ?? "") };
  if (h === "/resources") return { kind: "resources" };
  const agent = /^\/resources\/agents\/(.+)$/.exec(h);
  if (agent) return { kind: "agent", agentId: decodeURIComponent(agent[1] ?? "") };
  const host = /^\/resources\/hosts\/(.+)$/.exec(h);
  if (host) return { kind: "host", hostId: decodeURIComponent(host[1] ?? "") };
  if (h === "/artifacts") return { kind: "artifacts" };
  return { kind: "overview" };
}

/** CN-23: route から # を作る (parseRoute と往復する) */
export function routeHash(route: ConsoleRoute): string {
  switch (route.kind) {
    case "overview":
      return "#/";
    case "project":
      return `#/projects/${encodeURIComponent(route.projectId)}`;
    case "project-none":
      return "#/projects/none";
    case "tasks":
      return route.finished ? "#/tasks?finished" : "#/tasks";
    case "reviews":
      return "#/reviews";
    case "task":
      return `#/tasks/${encodeURIComponent(route.taskId)}`;
    case "resources":
      return "#/resources";
    case "agent":
      return `#/resources/agents/${encodeURIComponent(route.agentId)}`;
    case "host":
      return `#/resources/hosts/${encodeURIComponent(route.hostId)}`;
    case "artifacts":
      return "#/artifacts";
  }
}
export * from "./task-start-note.js";
