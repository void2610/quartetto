import { leaseOwner, taskStatusLabel, workerStatusLabel } from "./console-tasks.js";
import type { ConsoleEventItem, ConsoleSnapshot, ConsoleTaskItem } from "./console-types.js";

/** 「最近」タブの1件の見た目。アイコンと色の組は ui 側の部品に対応する */
export type RecentEventTone = "green" | "red" | "amber" | "blue" | "gray" | "violet";

export type RecentEventIcon =
  | "check"
  | "x"
  | "input"
  | "working"
  | "limit"
  | "start"
  | "release"
  | "repo"
  | "pr"
  | "send"
  | "info";

export interface RecentEventView {
  tone: RecentEventTone;
  icon: RecentEventIcon;
  title: string;
  /** エージェントや理由などの補足。無ければ null */
  desc: string | null;
  taskId: string | null;
  projectId: string | null;
  /** 外部リンク (PR など。タスクリンクが無いときの行き先) */
  href: string | null;
}

const payloadString = (payload: Record<string, unknown>, key: string): string | null => {
  const v = payload[key];
  return typeof v === "string" && v !== "" ? v : null;
};

/**
 * CN-22: 出来事は種類の文字列や JSON でなく、アイコンつきの人間の文で出す。
 * 「最近」タブ用に、出来事を「何が・どうなった」+ エージェント/理由へ翻訳する。
 * タスクとエージェントはスナップショットから引く (リース解放後はリースが残らない
 * ことがあるので、引けない場合は文だけにする)。
 */
/** lease を返した理由 (exec-tools が書く) を人の言葉にする */
export function leaseReleaseReasonText(reason: string): string {
  if (reason === "failed") return "作業に失敗しました";
  if (reason === "closed") return "作業を終えて閉じました";
  if (reason === "stopped") return "済む前に止めて閉じました";
  if (reason === "cancelled") return "取り消しました";
  if (reason === "reassigned") return "同じ Worker に次のタスクを渡しました";
  const [code, ...rest] = reason.split(": ");
  const detail = rest.join(": ");
  if (code === "start_failed") return `起動に失敗しました: ${detail}`;
  if (code === "assign_failed") return `次のタスクを渡せませんでした: ${detail}`;
  if (code === "workload_memory_full") return "重い作業に必要なメモリが足りず始めませんでした";
  if (code === "unity_slots_full") return "Unity の枠がいっぱいで始めませんでした";
  if (code?.startsWith("muse_not_sent")) return "Muse に送れませんでした。送り直せます";
  if (code === "needs_input" && detail) return detail;
  return `理由: ${reason}`;
}

/** 手を止めた Worker の報告が済み以外 (needs_input・blocked) なら、完了ではなく返事待ちとして見せる */
export function shownWorkerState(state: string, reportStatus: string | null | undefined): string {
  if (state === "finished" && reportStatus && reportStatus !== "done") return "needs_input";
  return state;
}

/** withinTask はタスクの画面の経過用。タスク名を繰り返さず、担当の名前で始める */
export function describeRecentEvent(
  ev: ConsoleEventItem,
  snapshot: ConsoleSnapshot,
  opts: { withinTask?: boolean } = {},
): RecentEventView {
  const task = ev.task_id ? (snapshot.tasks.find((t) => t.id === ev.task_id) ?? null) : null;
  const lease = ev.lease_id ? (snapshot.leases.find((l) => l.id === ev.lease_id) ?? null) : null;
  const agentId = lease?.agent_id ?? payloadString(ev.payload, "agent_id");
  const projectId =
    task?.project_id ?? lease?.project_id ?? payloadString(ev.payload, "project_id");
  const base = { taskId: task?.id ?? null, projectId, href: null as string | null };
  const agentName =
    leaseOwner(snapshot, { agent_id: agentId, provider_id: lease?.provider_id }).name ?? null;
  const taskName = opts.withinTask
    ? `${agentName ?? "Worker"} が`
    : task
      ? `「${task.title}」`
      : "タスク";
  const where = opts.withinTask ? null : agentName;

  if (ev.type === "worker.activity") {
    return {
      ...base,
      tone: "blue",
      icon: "info",
      title: opts.withinTask ? (agentName ?? "Worker") : (task?.title ?? "作業中"),
      desc: payloadString(ev.payload, "text"),
    };
  }
  if (ev.type === "worker.status") {
    const state = shownWorkerState(
      payloadString(ev.payload, "state") ?? payloadString(ev.payload, "status") ?? "",
      payloadString(ev.payload, "report_status"),
    );
    switch (state) {
      case "finished":
        return {
          ...base,
          tone: "green",
          icon: "check",
          title: `${taskName}完了`,
          desc: where,
        };
      case "failed":
        return { ...base, tone: "red", icon: "x", title: `${taskName}失敗`, desc: where };
      case "needs_input":
        return {
          ...base,
          tone: "amber",
          icon: "input",
          title: `${taskName}入力待ち`,
          desc: where,
        };
      case "held":
        return { ...base, tone: "amber", icon: "info", title: `${taskName}保留中`, desc: where };
      case "usage_limited":
        return {
          ...base,
          tone: "amber",
          icon: "limit",
          title: `${taskName}利用上限`,
          desc: where,
        };
      case "working":
        return {
          ...base,
          tone: "blue",
          icon: "working",
          title: `${taskName}作業中`,
          desc: where,
        };
      default:
        return {
          ...base,
          tone: "gray",
          icon: "info",
          title: `Worker: ${workerStatusLabel(state)}`,
          desc: where,
        };
    }
  }
  if (ev.type === "task.status") {
    const to = payloadString(ev.payload, "to") ?? "";
    const from = payloadString(ev.payload, "from");
    const label = taskStatusLabel(to);
    const look: Record<string, [RecentEventTone, RecentEventIcon]> = {
      done: ["green", "check"],
      cancelled: ["gray", "x"],
      review: ["violet", "pr"],
      waiting: ["amber", "input"],
      in_progress: ["blue", "start"],
    };
    const [tone, icon] = look[to] ?? ["gray", "info"];
    return {
      ...base,
      tone,
      icon,
      title: opts.withinTask ? `「${label}」になった` : `${taskName}「${label}」に`,
      desc: from ? `${taskStatusLabel(from)} → ${label}` : null,
    };
  }
  if (ev.type === "start.external") {
    const accepted = ev.payload.status === "accepted";
    return {
      ...base,
      tone: accepted ? "blue" : "red",
      icon: accepted ? "start" : "x",
      title: accepted ? "起動依頼を受け付けました" : "起動依頼を受け付けられませんでした",
      desc: accepted
        ? opts.withinTask
          ? null
          : (task?.title ?? null)
        : payloadString(ev.payload, "reason"),
    };
  }
  const taskActions: Record<string, [RecentEventTone, RecentEventIcon, string]> = {
    "task.human_request": ["amber", "input", "確認を依頼しました"],
    "task.human_answered": ["green", "check", "確認が終わりました"],
    "task.reopened": ["blue", "start", "タスクを再開しました"],
    "task.cancelled": ["gray", "x", "タスクを取り消しました"],
    "task.accepted": ["green", "check", "検収が完了しました"],
    "task.symptom_added": ["amber", "input", "検収項目を追加しました"],
    "task.symptom_dropped": ["gray", "info", "検収項目を取り消しました"],
    "task.acceptance_failed": ["red", "x", "検収項目が残っています"],
    "deploy.satisfied": ["green", "check", "配信を確認しました"],
  };
  if (Object.hasOwn(taskActions, ev.type)) {
    const [tone, icon, title] = taskActions[ev.type] ?? ["gray", "info", "更新しました"];
    return { ...base, tone, icon, title, desc: opts.withinTask ? null : (task?.title ?? null) };
  }
  if (ev.type === "lease.acquired") {
    return {
      ...base,
      tone: "blue",
      icon: "start",
      title: `${taskName}開始`,
      desc: where,
    };
  }
  if (ev.type === "lease.released") {
    const reason = payloadString(ev.payload, "reason");
    return {
      ...base,
      tone: "gray",
      icon: "release",
      title: opts.withinTask ? `${agentName ?? "Worker"} を閉じた` : `${taskName}閉じた`,
      desc: reason ? leaseReleaseReasonText(reason) : where,
    };
  }
  if (ev.type === "project.repo_changed") {
    const to = payloadString(ev.payload, "to") ?? payloadString(ev.payload, "repo");
    const from = payloadString(ev.payload, "from");
    return {
      ...base,
      tone: "violet",
      icon: "repo",
      title: "リポジトリ変更",
      desc: from && to && from !== to ? `${from} → ${to}` : (to ?? null),
    };
  }
  if (ev.type === "artifact" || ev.type === "pr.ci") {
    const kind = payloadString(ev.payload, "kind");
    const ref = payloadString(ev.payload, "ref");
    const to = payloadString(ev.payload, "to");
    const from = payloadString(ev.payload, "from");
    // プロジェクトは ref の repo からも引く (GitHub 由来は task_id が無い)
    const repo = ref?.split("#")[0] ?? null;
    const byRepo = repo ? (snapshot.projects.find((p) => p.repo === repo) ?? null) : null;
    const prMatch = ref?.match(/^(.+)#(\d+)$/) ?? null;
    const prRepo = prMatch?.[1] ?? null;
    const prNum = prMatch?.[2] ?? null;
    const href = prRepo && prNum ? `https://github.com/${prRepo}/pull/${prNum}` : null;
    const withProject = { ...base, projectId: base.projectId ?? byRepo?.id ?? null, href };
    // プロジェクトが引ける PR は番号だけで十分 (チップに名前が出る)
    const prLabel = prNum
      ? withProject.projectId
        ? `PR #${prNum}`
        : `PR ${prRepo?.split("/").pop() ?? ""}#${prNum}`
      : `PR ${ref ?? ""}`;
    if (ev.type === "pr.ci") {
      return {
        ...withProject,
        tone: "green",
        icon: "check",
        title: `${prLabel} CI 通過`,
        desc: null,
      };
    }
    if (kind === "pr" && ref) {
      switch (to) {
        case "merged":
          return {
            ...withProject,
            tone: "violet",
            icon: "pr",
            title: `${prLabel} マージ`,
            desc: null,
          };
        case "approved":
          return {
            ...withProject,
            tone: "green",
            icon: "check",
            title: `${prLabel} 承認`,
            desc: null,
          };
        case "changes_requested":
          return {
            ...withProject,
            tone: "amber",
            icon: "input",
            title: `${prLabel} 変更依頼`,
            desc: null,
          };
        case "closed":
          return {
            ...withProject,
            tone: "gray",
            icon: "x",
            title: `${prLabel} 終了`,
            desc: null,
          };
        case "draft":
          return {
            ...withProject,
            tone: "gray",
            icon: "pr",
            title: `${prLabel} 下書き`,
            desc: null,
          };
        case "open":
          return {
            ...withProject,
            tone: "blue",
            icon: "pr",
            title: from ? `${prLabel} 再開` : `${prLabel} 作成`,
            desc: null,
          };
        default:
          return {
            ...withProject,
            tone: "gray",
            icon: "pr",
            title: `${prLabel} 状態変更`,
            desc: to ?? null,
          };
      }
    }
    return {
      ...withProject,
      tone: "gray",
      icon: "pr",
      title: ref ? `成果物 ${ref} 更新` : "成果物 更新",
      desc: kind ?? null,
    };
  }
  if (ev.type === "hub.deployed") {
    const text = payloadString(ev.payload, "text") ?? payloadString(ev.payload, "message");
    return { ...base, tone: "gray", icon: "info", title: "デプロイ", desc: text };
  }
  const text = payloadString(ev.payload, "text") ?? payloadString(ev.payload, "message");
  return { ...base, tone: "gray", icon: "info", title: text ?? ev.type, desc: where };
}

/** CN-22: 機械の出来事 (relay.* / ssh.*) か */
export function isMachineEvent(event: ConsoleEventItem): boolean {
  return event.type.startsWith("relay.") || event.type.startsWith("ssh.");
}

function workerStatusValue(event: ConsoleEventItem): string {
  const state = event.payload?.state;
  if (typeof state !== "string") return JSON.stringify(event.payload ?? {});
  const report = event.payload?.report_status;
  return shownWorkerState(state, typeof report === "string" ? report : null);
}

const STATUS_ROW_STATES = new Set([
  "review",
  "waiting",
  "deploy_waiting",
  "done",
  "cancelled",
  "interrupted",
]);

/**
 * タスクの経過 (新しい順) のいちばん上を全体の状態に揃える。状態の変化の出来事が無い (古いタスク)、
 * または最新でないときは、いまの状態の行を上に足す。進行中と未着手は Worker の経過がそのまま状態を示す
 */
export function withCurrentStatusRow(
  task: Pick<ConsoleTaskItem, "id" | "status" | "updated_at">,
  events: ConsoleEventItem[],
): ConsoleEventItem[] {
  if (!STATUS_ROW_STATES.has(task.status)) return events;
  const top = events[0];
  if (top?.type === "task.status" && top.payload?.to === task.status) return events;
  const at = top && top.created_at > task.updated_at ? top.created_at : task.updated_at;
  const row: ConsoleEventItem = {
    seq: -1,
    task_id: task.id,
    lease_id: null,
    type: "task.status",
    payload: { to: task.status },
    created_at: at,
  };
  return [row, ...events];
}

/** CN-22: 機械の出来事と、直前と同じ値の worker.status を除く */
export function filterConsoleEvents(events: ConsoleEventItem[]): ConsoleEventItem[] {
  const out: ConsoleEventItem[] = [];
  for (const event of events) {
    if (isMachineEvent(event)) continue;
    if (event.type === "worker.status") {
      const prev = out[out.length - 1];
      if (prev?.type === "worker.status" && workerStatusValue(prev) === workerStatusValue(event)) {
        continue;
      }
    }
    out.push(event);
  }
  return out;
}

/** CN-22: payload を1行に縮めて120字で切る */
export function formatEventPayload(payload: Record<string, unknown>, max = 120): string {
  const oneLine = JSON.stringify(payload ?? {}).replace(/\s+/g, " ");
  return oneLine.length > max ? oneLine.slice(0, max) : oneLine;
}
