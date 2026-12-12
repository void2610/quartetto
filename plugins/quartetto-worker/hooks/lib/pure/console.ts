// Console (15節) の型と検証。外部依存なし (MR-02: mod へコピーされる)。
// RPC の入出力の型は Hub と Console がここで共有する (CN-09)。
export * from "./console-conversation.js";
export * from "./console-types.js";
export * from "./console-validation.js";
export * from "./console-tasks.js";
export * from "./console-events.js";

/** CN-23: URL の # で開いているもの */
export type ConsoleRoute =
  | { kind: "conductor"; messageId?: string }
  | { kind: "project"; projectId: string }
  | { kind: "project-none" }
  | { kind: "task"; taskId: string }
  | { kind: "resources" }
  | { kind: "agent"; agentId: string }
  | { kind: "host"; hostId: string }
  | { kind: "resource"; executorId: string }
  | { kind: "memory" }
  | { kind: "agenda" }
  | { kind: "artifacts" };

/** CN-23: # を読む。空と未知のものは最初に開く Conductor にする */
export function parseRoute(hash: string): ConsoleRoute {
  const h = hash.replace(/^#/, "");
  if (h === "/projects/none") return { kind: "project-none" };
  const project = /^\/projects\/(.+)$/.exec(h);
  if (project) return { kind: "project", projectId: decodeURIComponent(project[1] ?? "") };
  const task = /^\/tasks\/(.+)$/.exec(h);
  if (task) return { kind: "task", taskId: decodeURIComponent(task[1] ?? "") };
  if (h === "/resources") return { kind: "resources" };
  const agent = /^\/resources\/agents\/(.+)$/.exec(h);
  if (agent) return { kind: "agent", agentId: decodeURIComponent(agent[1] ?? "") };
  const host = /^\/resources\/hosts\/(.+)$/.exec(h);
  if (host) return { kind: "host", hostId: decodeURIComponent(host[1] ?? "") };
  const resource = /^\/resources\/(.+)$/.exec(h);
  if (resource) return { kind: "resource", executorId: decodeURIComponent(resource[1] ?? "") };
  if (h === "/memory") return { kind: "memory" };
  if (h === "/agenda") return { kind: "agenda" };
  if (h === "/artifacts") return { kind: "artifacts" };
  const message = /^\/conductor\?(?:.*&)?message=([^&]+)/.exec(h);
  if (message) return { kind: "conductor", messageId: decodeURIComponent(message[1] ?? "") };
  return { kind: "conductor" };
}

/** CN-23: route から # を作る (parseRoute と往復する) */
export function routeHash(route: ConsoleRoute): string {
  switch (route.kind) {
    case "conductor":
      return route.messageId
        ? `#/conductor?message=${encodeURIComponent(route.messageId)}`
        : "#/conductor";
    case "project":
      return `#/projects/${encodeURIComponent(route.projectId)}`;
    case "project-none":
      return "#/projects/none";
    case "task":
      return `#/tasks/${encodeURIComponent(route.taskId)}`;
    case "resources":
      return "#/resources";
    case "agent":
      return `#/resources/agents/${encodeURIComponent(route.agentId)}`;
    case "host":
      return `#/resources/hosts/${encodeURIComponent(route.hostId)}`;
    case "resource":
      return `#/resources/${encodeURIComponent(route.executorId)}`;
    case "memory":
      return "#/memory";
    case "agenda":
      return "#/agenda";
    case "artifacts":
      return "#/artifacts";
  }
}
