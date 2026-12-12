import type {
  ConsoleAgendaListPage,
  ConsoleArtifactPage,
  ConsoleRoute,
} from "@quartetto/core/pure/console";
import { AgendaView } from "./agenda.js";
import type { AppProps } from "./app-props.js";
import { ArtifactsView } from "./artifacts.js";
import { Conversation } from "./conversation.js";
import { ExecutorDetailView } from "./executor-detail.js";
import { MemoryView } from "./memory.js";
import { ProjectView } from "./project-view.js";
import { AgentDetailView, HostDetailView, ResourceSkeleton } from "./resource-detail.js";
import { ResourcesView } from "./resources.js";
import {
  agentFromSnapshot,
  executorFromSnapshot,
  hostFromSnapshot,
  taskFromSnapshot,
} from "./snapshot-details.js";
import { TaskDetailView, TaskSkeleton } from "./task-detail.js";
import type { ConsoleViewModel } from "./view.js";

const loadNoArtifacts = async (): Promise<ConsoleArtifactPage> => ({
  items: [],
  counts: null,
  next_cursor: null,
});

const loadNoAgenda = async (): Promise<ConsoleAgendaListPage> => ({
  items: [],
  next_cursor: null,
});

function Missing({ name }: { name: "エージェント" | "ホスト" | "実行先" | "タスク" }) {
  return (
    <section className="p-3">
      <h2 className="t-heading">{name === "タスク" ? name : "リソース"}</h2>
      <p className="empty">{name}が見つかりません</p>
    </section>
  );
}

export function RouteContent({
  app: props,
  route,
  vm,
  onOpenWaiting,
}: {
  app: AppProps;
  route: ConsoleRoute;
  vm: ConsoleViewModel;
  onOpenWaiting: () => void;
}) {
  const { snapshot, now, detailLoading } = props;
  switch (route.kind) {
    case "agenda":
      return (
        <AgendaView
          openCount={snapshot.agenda_open_count}
          now={now}
          onLoad={props.onLoadAgenda ?? loadNoAgenda}
          onChange={props.onChangeAgenda}
        />
      );
    case "artifacts":
      return (
        <ArtifactsView
          projects={snapshot.projects ?? []}
          now={now}
          onLoad={props.onLoadArtifacts ?? loadNoArtifacts}
        />
      );
    case "memory":
      return (
        <MemoryView
          projects={snapshot.projects ?? []}
          reviewCount={snapshot.memory_review_count ?? 0}
          onLoad={props.onLoadMemory ?? (async () => ({ memories: [], reviews: [] }))}
          onAnswer={props.onAnswerMemoryReview ?? (async () => undefined)}
          onInstruction={props.onMemoryInstruction ?? (async () => undefined)}
          onAdd={props.onAddMemory ?? (async () => undefined)}
          onDelete={props.onDeleteMemory ?? (async () => undefined)}
          onDreamingRun={props.onDreamingRun ?? (async () => undefined)}
        />
      );
    case "conductor":
      return (
        <Conversation
          vm={vm}
          snapshot={snapshot}
          now={now}
          local={props.local}
          composerKey={props.composerKey}
          pendingAttachments={props.pendingAttachments}
          onOpenWaiting={onOpenWaiting}
          onLoadOlder={props.onLoadOlderConversation}
          messageId={route.messageId}
        />
      );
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
        <TaskDetailView detail={detail} snapshot={snapshot} now={now} />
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
        <Missing name="エージェント" />
      );
    }
    case "host": {
      if (detailLoading && !props.hostDetail) return <ResourceSkeleton />;
      const detail = props.hostDetail ?? hostFromSnapshot(snapshot, route.hostId);
      return detail ? (
        <HostDetailView detail={detail} snapshot={snapshot} now={now} />
      ) : (
        <Missing name="ホスト" />
      );
    }
    case "resource": {
      if (detailLoading && !props.executorDetail) return <ResourceSkeleton />;
      const detail = props.executorDetail ?? executorFromSnapshot(snapshot, route.executorId);
      return detail ? (
        <ExecutorDetailView detail={detail} snapshot={snapshot} now={now} />
      ) : (
        <Missing name="実行先" />
      );
    }
  }
}
