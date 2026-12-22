import type { ConsoleArtifactPage, ConsoleRoute } from "@quartetto/core/pure/console";
import type { AppProps } from "./app-props.js";
import { ArtifactsView } from "./artifacts.js";
import { Home } from "./home.js";
import { ProjectView } from "./project-view.js";
import { AgentDetailView, HostDetailView, ResourceSkeleton } from "./resource-detail.js";
import { ResourcesView } from "./resources.js";
import { ReviewsView } from "./reviews-view.js";
import { agentFromSnapshot, hostFromSnapshot, taskFromSnapshot } from "./snapshot-details.js";
import { TaskDetailView, TaskSkeleton } from "./task-detail.js";
import { TasksView } from "./tasks-view.js";

const loadNoArtifacts = async (): Promise<ConsoleArtifactPage> => ({
  items: [],
  counts: null,
  next_cursor: null,
});

function Missing({ name }: { name: "AI" | "マシン" | "タスク" }) {
  return (
    <section className="p-3">
      <p className="empty">{name}が見つかりません</p>
    </section>
  );
}

export function RouteContent({
  app: props,
  route,
}: {
  app: AppProps;
  route: ConsoleRoute;
}) {
  const { snapshot, now, detailLoading } = props;
  switch (route.kind) {
    case "artifacts":
      return (
        <ArtifactsView
          projects={snapshot.projects ?? []}
          now={now}
          onLoad={props.onLoadArtifacts ?? loadNoArtifacts}
        />
      );
    case "overview":
      return <Home app={props} />;
    case "tasks":
      return (
        <TasksView
          snapshot={snapshot}
          now={now}
          finished={route.finished}
          onLoadFinishedTasks={props.onLoadFinishedTasks}
        />
      );
    case "reviews":
      return <ReviewsView snapshot={snapshot} now={now} />;
    case "project-none":
    case "project":
      return (
        <ProjectView
          snapshot={snapshot}
          now={now}
          projectId={route.kind === "project" ? route.projectId : null}
          onLoadFinishedTasks={props.onLoadFinishedTasks}
          onLoadFinishedTasksCount={props.onLoadFinishedTasksCount}
          finishedTasks={props.finishedTasks}
          onCancelTask={props.onCancelTask}
        />
      );
    case "resources":
      return <ResourcesView snapshot={snapshot} now={now} />;
    case "task": {
      if (detailLoading && !props.taskDetail) return <TaskSkeleton />;
      const detail = props.taskDetail ?? taskFromSnapshot(snapshot, route.taskId);
      return detail ? (
        <TaskDetailView
          key={detail.task.id}
          detail={detail}
          snapshot={snapshot}
          now={now}
          onSubmitInstruction={props.onSubmitInstruction}
          onReopenTask={props.onReopenTask}
        />
      ) : (
        <Missing name="タスク" />
      );
    }
    case "agent": {
      if (detailLoading && !props.agentDetail) return <ResourceSkeleton />;
      const detail = props.agentDetail ?? agentFromSnapshot(snapshot, route.agentId);
      return detail ? (
        <AgentDetailView detail={detail} snapshot={snapshot} now={now} />
      ) : (
        <Missing name="AI" />
      );
    }
    case "host": {
      if (detailLoading && !props.hostDetail) return <ResourceSkeleton />;
      const detail = props.hostDetail ?? hostFromSnapshot(snapshot, route.hostId);
      return detail ? (
        <HostDetailView detail={detail} snapshot={snapshot} now={now} />
      ) : (
        <Missing name="マシン" />
      );
    }
  }
}
