// 組み込みの準備・後片付けの段。増やすときは LifecycleStep を1件書いて LIFECYCLE_STEPS に並べる
import {
  type LeaseWithContext,
  adapterKindOf,
  profileOf,
  workerHostConfigOf,
} from "@quartetto/core/pure/worker";
import { acceptanceRefusal } from "./acceptance.js";
import { unpushedWorkRefusal } from "./adapters/workspace-git.js";
import { leaseWorkdir, runOnLeaseHost } from "./adapters/workspace.js";
import { briefRulesBrief, briefRulesOf } from "./brief-rules.js";
import { closeCompanionProcesses } from "./companion-processes.js";

import { archiveMuseThread } from "./adapters/muse.js";
import { prepareLeftoverWork } from "./leftover-work.js";
import type { LifecycleStep } from "./lifecycle.js";
import { museThreadOf, museThreadWords } from "./muse-thread-words.js";
import { closeMuseUnity } from "./muse-unity.js";
import {
  cleanupOrganizerLease,
  isOrganizerLease,
  prepareOrganizerLease,
} from "./organizer-lease.js";
import { isResearchLease, researchFollowUpRefusal } from "./research-follow-up.js";
import { cleanupServedFolder, prepareServedFolder, preparedWorkdirOf } from "./served-folder.js";
import { archiveLeaseSession } from "./session-archive.js";
import { prepareWorkerPlugin } from "./worker-plugin.js";
import { checkWorkloadBudget } from "./workload-budget.js";

// claude-api も人間の普段のフォルダで動くので、フォルダの準備と片付けは claude-local と同じ段を通す
const onHostFolder = (lease: LeaseWithContext): boolean => profileOf(lease)?.hostFolder === true;
// 整理役はコード作業ではないので、ブランチ・未 push・進み具合・決まりの段は当てない
const notOrganizer = (lease: LeaseWithContext): boolean => !isOrganizerLease(lease);
// WSL から Windows のプロセスは見えない。ブラウザの操作先やコンテナは実際の作業先と一致しない
const checksWorkload = (lease: LeaseWithContext): boolean => {
  const profile = profileOf(lease);
  return Boolean(
    profile &&
      (profile.hostFolder || profile.session === "cli") &&
      workerHostConfigOf(lease).platform === "darwin",
  );
};

export const WORKLOAD_BUDGET_STEP: LifecycleStep = {
  name: "workload-budget",
  appliesTo: checksWorkload,
  // 枠を読めなかったときは通す。読めないだけで Worker を始められなくするより、膨らみの見張りに任せる
  prepare: (caps, lease, env) => checkWorkloadBudget(caps, lease, env.hubUrl).catch(() => null),
};

// Remote Control (Claude アプリ・端末の claude remote-control) が使っているフォルダでは Worker を起こせないので、
// 別の clone を用意してそこで起こし、閉じる・取り消す・起動に失敗したときに消す。用意しなかった lease は片付けない
export const SERVED_FOLDER_STEP: LifecycleStep = {
  name: "served-folder",
  refuseCode: "needs_input",
  appliesTo: (lease, phase) =>
    notOrganizer(lease) &&
    onHostFolder(lease) &&
    (phase !== "cleanup" || preparedWorkdirOf(lease) !== null),
  prepare: prepareServedFolder,
  cleanup: cleanupServedFolder,
};

// 整理役は人間の clone を切り替えず、別の clone とトークンのファイルを用意し、閉じるときに取り消して消す
export const ORGANIZER_STEP: LifecycleStep = {
  name: "organizer",
  appliesTo: (lease) => isOrganizerLease(lease),
  prepare: prepareOrganizerLease,
  cleanup: (caps, lease, _reason, env) => cleanupOrganizerLease(caps, lease, env),
};

// 落ちた Worker の書きかけで同じタスクの付け直しが断られないよう、前の lease の変更だけをパッチへ退かす
export const LEFTOVER_WORK_STEP: LifecycleStep = {
  name: "leftover-work",
  refuseCode: "needs_input",
  appliesTo: (lease) => notOrganizer(lease) && onHostFolder(lease),
  prepare: prepareLeftoverWork,
};

// 直したガードが Worker に届くよう、起こす前にホストへ quartetto-worker の置き場を用意し、
// --plugin-dir でその Worker の claude だけに読み込ませる (user スコープには入れない)。失敗しても起こす
export const WORKER_PLUGIN_STEP: LifecycleStep = {
  name: "worker-plugin",
  // quartetto-worker のプラグインは claude の Worker だけに渡す
  appliesTo: (lease) =>
    adapterKindOf(lease) === "claude-local" || adapterKindOf(lease) === "claude-api",
  prepare: prepareWorkerPlugin,
};

// 人間の言った症状のあるタスクは、Conductor が場面のコマを見て受け取るまで、済みとして閉じさせない (task-state.md 2.2)
export const SYMPTOM_ACCEPTANCE_STEP: LifecycleStep = {
  name: "symptom-acceptance",
  refuseCode: "needs_acceptance",
  appliesTo: (lease) => notOrganizer(lease) && lease.lease.task_id !== null,
  closeCheck: async (caps, lease, env) =>
    env.hubUrl && lease.lease.task_id
      ? acceptanceRefusal(caps.fetch, env.hubUrl, lease.lease.task_id, lease.lease.id)
      : null,
};

// 調べ物のレポートは閉じて終わりにせず、取り入れる実装のタスクに渡すか取り入れない理由を残してから閉じる
export const RESEARCH_FOLLOW_UP_STEP: LifecycleStep = {
  name: "research-follow-up",
  refuseCode: "needs_follow_up",
  appliesTo: (lease) =>
    notOrganizer(lease) && lease.lease.task_id !== null && isResearchLease(lease),
  closeCheck: async (caps, lease, env) =>
    env.hubUrl && lease.lease.task_id
      ? researchFollowUpRefusal(caps.fetch, env.hubUrl, lease.lease.task_id)
      : null,
};

export const UNPUSHED_WORK_STEP: LifecycleStep = {
  name: "unpushed-work",
  refuseCode: "needs_input",
  appliesTo: (lease) => notOrganizer(lease) && onHostFolder(lease),
  closeCheck: unpushedWorkRefusal,
};

export const COMPANION_PROCESSES_STEP: LifecycleStep = {
  name: "companion-processes",
  appliesTo: (lease) => notOrganizer(lease) && onHostFolder(lease),
  async cleanup(caps, lease) {
    const workdir = await leaseWorkdir(caps, lease);
    const closed = await closeCompanionProcesses(
      (script, init) => runOnLeaseHost(caps, lease, script, init),
      workdir,
    );
    if (closed.length === 0) return null;
    return `閉じた: ${closed.map((c) => `${c.kind} (pid ${c.pids.join(", ")})`).join("、")}`;
  },
};

// 閉じた・取り消した・起動に失敗した Worker のセッションを残さない。人間が開いたセッションは lease に結びつかないので触れない
export const CLAUDE_SESSION_STEP: LifecycleStep = {
  name: "claude-session",
  appliesTo: (lease) => profileOf(lease)?.session === "claude",
  cleanup: archiveLeaseSession,
};

export const MUSE_THREAD_STEP: LifecycleStep = {
  name: "muse-thread",
  appliesTo: (lease) => profileOf(lease)?.session === "muse",
  cleanup: archiveMuseThread,
};

export const MUSE_UNITY_STEP: LifecycleStep = {
  name: "muse-unity",
  appliesTo: (lease) => profileOf(lease)?.session === "muse",
  cleanup: (caps, lease, _reason, env) => closeMuseUnity(caps, lease, env),
};

// Muse のスレッドから引き継いだタスクは、スレッドの人間の発言を原文で指示書に載せる。エージェントの種類によらない
export const MUSE_THREAD_WORDS_STEP: LifecycleStep = {
  name: "muse-thread-words",
  appliesTo: (lease) => notOrganizer(lease) && museThreadOf(lease) !== null,
  brief: museThreadWords,
};

export const PROGRESS_ARTIFACT_BRIEF = [
  "# 途中経過の見せ方",
  "人間は途中経過の画や動きを Console のタスクから見て方針を伝える。見た目や動きの結果（画面の画像・動画・コマの一覧）を撮るたびに、Artifact の道具で publish する。",
  "- 元のファイルは ~/Documents/claude-artifacts/ の下に置く。動画は 15MB 以下に縮める。撮り直したら同じファイルのパスで publish し、同じ URL に版を重ねる。",
  "- 良し悪しを決める前でも、壊れた画でも載せ、どこが壊れているかを添える。",
  '- URL は qt-report の artifacts に {"kind": "doc", "ref": "<URL>"} で書く（Quartetto がタスクの成果物に結ぶ）。Artifact の道具が無ければ、ファイルのパスを報告に書く。',
].join("\n");

// 人間は途中経過を Console のタスクから見て方針を伝えるので、画や動きを Artifact に載せて報告に書かせる。Muse には Artifact の道具が無い
export const PROGRESS_ARTIFACT_STEP: LifecycleStep = {
  name: "progress-artifact",
  appliesTo: (lease) => notOrganizer(lease) && profileOf(lease)?.publish === true,
  brief: async () => ({ brief: PROGRESS_ARTIFACT_BRIEF }),
};

export const RECORDING_BRIEF = [
  "# 録画の渡し方",
  "人間は録画を Console のタスクから再生する。録画（前後の比べ・動きの確かめ）を作ったら、mp4（H.264・yuv420p・-movflags +faststart、64MB 以下）でホストに置く。",
  '- qt-report の artifacts に {"kind": "video", "ref": "<ホストでの mp4 の絶対パス>"} で書く。Quartetto がホストから取ってタスクの成果物にする。',
  "- コマの連番のままにせず、報告の前に mp4 にまとめる。",
].join("\n");

// 人間は録画を Console のタスクから再生するので、mp4 をホストに置いて報告に kind: video で書かせる (docs/design/worker-recordings.md)
export const RECORDING_STEP: LifecycleStep = {
  name: "recording",
  appliesTo: notOrganizer,
  brief: async () => ({ brief: RECORDING_BRIEF }),
};

// プロジェクトごとの決まり (Hub のプロジェクトの行の config.brief_rules) を、
// 指示書の末尾の「プロジェクトの決まり」の節に載せる。行に無ければ何も足さない
export const BRIEF_RULES_STEP: LifecycleStep = {
  name: "brief-rules",
  appliesTo: (lease) => notOrganizer(lease) && briefRulesOf(lease.project).length > 0,
  brief: async (_caps, lease) => {
    const brief = briefRulesBrief(lease.project);
    return brief ? { brief } : null;
  },
};

export const LIFECYCLE_STEPS: LifecycleStep[] = [
  WORKLOAD_BUDGET_STEP,
  // 片付けは逆順なので、clone の中の一体プロセスとセッションを閉じた後に clone を消す
  SERVED_FOLDER_STEP,
  ORGANIZER_STEP,
  // 別の clone を用意した後に、Worker が実際に使う作業フォルダを見る
  LEFTOVER_WORK_STEP,
  // 前の段が断ったときに無駄に入れ直さないよう、準備の最後に置く
  WORKER_PLUGIN_STEP,
  SYMPTOM_ACCEPTANCE_STEP,
  RESEARCH_FOLLOW_UP_STEP,
  UNPUSHED_WORK_STEP,
  CLAUDE_SESSION_STEP,
  COMPANION_PROCESSES_STEP,
  MUSE_THREAD_STEP,
  MUSE_UNITY_STEP,
  MUSE_THREAD_WORDS_STEP,
  PROGRESS_ARTIFACT_STEP,
  RECORDING_STEP,
  // プロジェクトの決まりの節は指示書の末尾に置く
  BRIEF_RULES_STEP,
];
