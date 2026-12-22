// タスクの状態は 出来事を古い順にたどって Hub が決める (docs/design/task-state.md)
import { DEPLOY_SURFACE_NAMES, type DeploySurface, isDeploySurface } from "./deploy.js";

import { WORKER_TEXT_ARTIFACT_EVENT } from "./report.js";

export type TaskState =
  | "open"
  | "in_progress"
  | "review"
  | "deploy_waiting"
  | "done"
  | "interrupted"
  | "cancelled";

/** 状態を動かす出来事の種類。Hub の events.type と同じ名前 */
export const TASK_STATE_EVENT_TYPES = [
  "lease.acquired",
  "lease.released",
  "worker.status",
  "artifact",
  WORKER_TEXT_ARTIFACT_EVENT,
  "task.cancelled",
  "task.reopened",
  "task.state_seed",
  "deploy.recorded",
  "deploy.satisfied",
] as const;

export interface TaskStateEvent {
  type: string;
  lease_id: string | null;
  payload: Record<string, unknown>;
}

// Worker の報告が済みで閉じたものと、同じ Worker に次を渡したもの。それ以外 (済む前に止めて閉じた stopped・起動の失敗・取り消しなど) は済んでいない
const FINISHED_RELEASE = new Set(["closed", "reassigned"]);

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

export interface FoldTaskStateResult {
  state: TaskState;
  /** 完了の関門で中断にしたときは "no_deliverable"、デプロイ待ちは "awaiting_deploy" */
  reason: string | null;
  /** デプロイ待ちで残っている面。待ちでなければ空 */
  deploy_surfaces: DeploySurface[];
  /** いまのデプロイの記録で含まれたことが分かったコミットと面。Hub が deploy.satisfied として残す分 */
  deploy_newly_satisfied: { sha: string; surfaces: DeploySurface[] }[];
}

/** 出来事を古い順にたどって、いまの状態を返す。出来事が無ければ未着手 */
export function foldTaskState(events: readonly TaskStateEvent[]): TaskState {
  return foldTaskStateDetail(events).state;
}

/** foldTaskState に、中断の理由 (成果物の URL が無いための完了の関門) も返す版 */
export function foldTaskStateDetail(events: readonly TaskStateEvent[]): FoldTaskStateResult {
  let state: TaskState = "open";
  const active = new Set<string>();
  // 報告して終えたが、使い回しのため lease は開いたままの Worker
  const finishedOpen = new Set<string>();
  const prs = new Map<string, string>();
  // 成果物の URL (http(s) の ref を持つ artifact) がタスクに付いたか
  let hasDeliverable = false;
  // lease ごとの最後の作業開始 (取得か working) と、最後に付いた http(s) 成果物の出来事の位置
  const workStartedAt = new Map<string, number>();
  let deliverableAt = -1;
  let gated = false;
  // 完了へ移る直前で関門をかける。PR のマージは PR そのものが成果物なので通す
  const gateDone = (after: TaskState): TaskState => {
    if (after !== "done" || hasDeliverable || anyMerged()) {
      gated = false;
      return after;
    }
    gated = true;
    return "interrupted";
  };
  // デプロイの面を変えたコミット (sha -> 面。null は判定できなかったもので、両面待ちとして扱う。
  // satisfied は、登録時に git を持つ側が記録の祖先だと判定した面) と、
  // 面ごとの最新のデプロイの記録が含むコミット。記録は面ごとに最新の1件だけが効く (ロールバックで待ちに戻る)。
  // 記録の sha 自身も含むものとして数える。includes はそのとき待っていたコミットの分だけが渡るため、
  // デプロイ済みの版そのものを後から付けても待ちに入らないようにする
  const deployCommits = new Map<
    string,
    { surfaces: DeploySurface[] | null; satisfied: Set<DeploySurface> }
  >();
  const deployedIncludes = new Map<DeploySurface, Set<string>>();
  // 一度デプロイに含まれたことが分かったコミットは、後の記録が含む一覧から外れても待ちに戻さない。
  // 記録の includes は、そのとき待っていたコミットの分だけが渡るため
  const deploySatisfied = new Map<string, Set<DeploySurface>>();
  const pendingDeploySurfaces = (): DeploySurface[] => {
    const pending = new Set<DeploySurface>();
    for (const [sha, commit] of deployCommits) {
      for (const surface of commit.surfaces ?? DEPLOY_SURFACE_NAMES) {
        if (commit.satisfied.has(surface)) continue;
        if (deploySatisfied.get(sha)?.has(surface)) continue;
        if (!deployedIncludes.get(surface)?.has(sha)) pending.add(surface);
      }
    }
    return DEPLOY_SURFACE_NAMES.filter((s) => pending.has(s));
  };
  const newlySatisfied = (): { sha: string; surfaces: DeploySurface[] }[] => {
    const out: { sha: string; surfaces: DeploySurface[] }[] = [];
    for (const [sha, commit] of deployCommits) {
      const got = (commit.surfaces ?? DEPLOY_SURFACE_NAMES).filter(
        (surface) =>
          (commit.satisfied.has(surface) || deployedIncludes.get(surface)?.has(sha)) &&
          !deploySatisfied.get(sha)?.has(surface),
      );
      if (got.length > 0) out.push({ sha, surfaces: got });
    }
    return out;
  };
  const prValues = () => [...prs.values()];
  const hasOpenPr = () => prValues().some((s) => s !== "merged" && s !== "closed");
  const anyMerged = () => prValues().some((s) => s === "merged");
  // Worker がいないときの、PR から決まる状態。PR が無ければ null
  const fromPrs = (): TaskState | null => {
    if (prs.size === 0) return null;
    if (hasOpenPr()) return "review";
    return anyMerged() ? "done" : "interrupted";
  };

  for (const [index, ev] of events.entries()) {
    switch (ev.type) {
      case "lease.acquired": {
        if (ev.lease_id) {
          active.add(ev.lease_id);
          workStartedAt.set(ev.lease_id, index);
        }
        state = "in_progress";
        break;
      }
      case "worker.status": {
        const lease = ev.lease_id;
        if (!lease || state === "cancelled") break;
        if (str(ev.payload.state) === "finished") {
          // 報告が済み以外 (needs_input・blocked) なら、Worker は手を止めただけでタスクは進行中のまま
          const reported = str(ev.payload.report_status);
          if (reported && reported !== "done") break;
          if (!active.has(lease)) break;
          active.delete(lease);
          finishedOpen.add(lease);
          if (active.size > 0) break;
          state = gateDone(hasOpenPr() ? "review" : "done");
        } else if (str(ev.payload.state) === "working") {
          workStartedAt.set(lease, index);
          if (!finishedOpen.has(lease)) break;
          // 終えた Worker にまた作業を渡すと、ふたたび作業中に戻る
          finishedOpen.delete(lease);
          active.add(lease);
          state = "in_progress";
        }
        break;
      }
      case "lease.released": {
        if (ev.lease_id) active.delete(ev.lease_id);
        // 報告で済みにした lease を後で閉じても、状態はもう決まっている
        if (ev.lease_id && finishedOpen.delete(ev.lease_id)) break;
        if (active.size > 0 || state === "cancelled") break;
        const reason = str(ev.payload.reason) ?? "";
        const startedAt = ev.lease_id ? workStartedAt.get(ev.lease_id) : undefined;
        // 作業開始の後に成果物が付いてから閉じられた (stopped) ものは、済み報告と同じ扱いにする
        const finished =
          FINISHED_RELEASE.has(reason) ||
          (reason === "stopped" && startedAt !== undefined && deliverableAt > startedAt);
        // 済まずに外れても、開いた PR があれば Worker のいない PR の決まりと同じくレビューにする
        const after: TaskState = finished
          ? gateDone(hasOpenPr() ? "review" : "done")
          : hasOpenPr()
            ? "review"
            : "interrupted";
        if (after === "interrupted" && !finished) gated = false;
        state = after;
        break;
      }
      case WORKER_TEXT_ARTIFACT_EVENT:
      case "artifact": {
        const deploy = ev.payload.deploy;
        const deploySha =
          deploy && typeof deploy === "object"
            ? str((deploy as Record<string, unknown>).sha)
            : null;
        // 載せ直しで置き換わったコミットは、main に入らないのでデプロイを待たない
        if (str(ev.payload.state) === "superseded" || str(ev.payload.to) === "superseded") {
          const refSha = str(ev.payload.ref)?.match(/\/commit\/([0-9a-f]{40})(?:[/?#]|$)/i)?.[1];
          const sha = deploySha ?? refSha;
          if (sha) deployCommits.delete(sha.toLowerCase());
        } else if (deploy && typeof deploy === "object" && deploySha) {
          const d = deploy as Record<string, unknown>;
          deployCommits.set(deploySha.toLowerCase(), {
            surfaces: Array.isArray(d.surfaces) ? d.surfaces.filter(isDeploySurface) : null,
            satisfied: new Set(
              Array.isArray(d.satisfied) ? d.satisfied.filter(isDeploySurface) : [],
            ),
          });
        }
        const anyRef = str(ev.payload.ref);
        const hasRef = anyRef !== null && /^https?:\/\//.test(anyRef);
        const hasPrivateText =
          ev.type === WORKER_TEXT_ARTIFACT_EVENT &&
          ev.lease_id !== null &&
          /^art_[0-9a-f]{16}$/.test(str(ev.payload.artifact_id) ?? "");
        if (hasRef || hasPrivateText) {
          hasDeliverable = true;
          deliverableAt = index;
        }
        // 関門で中断したタスクに後から成果物の URL が付いたら、関門が無ければ移っていた先へ移す
        if ((hasRef || hasPrivateText) && gated && active.size === 0 && state !== "cancelled") {
          if (state === "interrupted") {
            state = hasOpenPr() ? "review" : "done";
            gated = false;
          }
        }
        if (ev.payload.kind !== "pr") break;
        const ref = str(ev.payload.ref);
        const to = str(ev.payload.to);
        if (!ref || !to) break;
        prs.set(ref, to);
        if (active.size > 0 || state === "cancelled") break;
        const fromPr = fromPrs();
        if (fromPr) {
          state = fromPr;
          gated = false;
        }
        break;
      }
      case "task.cancelled": {
        state = "cancelled";
        break;
      }
      case "task.reopened": {
        // 報告して終えた後も lease を持っている Worker は付いたままで、次の報告でまた状態を決める
        for (const lease of finishedOpen) active.add(lease);
        finishedOpen.clear();
        state = active.size > 0 ? "in_progress" : "open";
        break;
      }
      case "deploy.recorded": {
        const surface = ev.payload.surface;
        if (isDeploySurface(surface)) {
          const includes = Array.isArray(ev.payload.includes)
            ? ev.payload.includes
                .filter((v): v is string => typeof v === "string")
                .map((v) => v.toLowerCase())
            : [];
          // 記録の sha 自身は、その版に含まれる。includes に無くても済みとして数える
          const sha = str(ev.payload.sha);
          if (sha) includes.push(sha.toLowerCase());
          deployedIncludes.set(surface, new Set(includes));
        }
        break;
      }
      case "deploy.satisfied": {
        const sha = str(ev.payload.sha)?.toLowerCase();
        const surfaces = Array.isArray(ev.payload.surfaces)
          ? ev.payload.surfaces.filter(isDeploySurface)
          : [];
        if (sha && surfaces.length > 0) {
          deploySatisfied.set(sha, new Set([...(deploySatisfied.get(sha) ?? []), ...surfaces]));
        }
        break;
      }
      case "task.state_seed": {
        // 状態機械を入れる前のタスクの状態を、出来事の続きとして引き継ぐ
        const to = str(ev.payload.to);
        if (to) state = to as TaskState;
        break;
      }
    }
  }
  // デプロイの関門: 完了に移るところで、面を変えたコミットを本番のデプロイの記録が含むまで
  // デプロイ待ちに留める。レビュー・取り消し・進行中・中断にはかけない
  const pending = pendingDeploySurfaces();
  if (pending.length > 0 && state === "done") state = "deploy_waiting";
  if (state === "deploy_waiting") {
    return {
      state,
      reason: "awaiting_deploy",
      deploy_surfaces: pending,
      deploy_newly_satisfied: newlySatisfied(),
    };
  }
  if (gated && state === "interrupted") {
    return { state, reason: "no_deliverable", deploy_surfaces: [], deploy_newly_satisfied: [] };
  }
  return { state, reason: null, deploy_surfaces: [], deploy_newly_satisfied: newlySatisfied() };
}
