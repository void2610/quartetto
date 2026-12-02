// 本番の Hub に入れないときに撮るための Console。ビルド済みの public と試験用の snapshot を返す
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";

const [publicDir, port = "8799"] = process.argv.slice(2);
const now = Date.now();
const ago = (min) => new Date(now - min * 60_000).toISOString();

const task = (id, title, extra = {}) => ({
  id,
  project_id: "quartetto",
  parent_id: null,
  title,
  status: "in_progress",
  notes: "",
  data: {},
  created_at: ago(300),
  updated_at: ago(5),
  ...extra,
});
const lease = (id, taskId, executorId, status, activity, lastMin) => ({
  id,
  executor_id: executorId,
  project_id: "quartetto",
  task_id: taskId,
  status: "active",
  external_ref: {},
  acquired_at: ago(120),
  updated_at: ago(lastMin),
  latest_worker_status: status,
  latest_worker_status_at: ago(lastMin),
  activity_text: activity,
  last_activity_at: ago(lastMin),
});
const executor = (id, name, kind) => ({
  id,
  kind,
  name,
  pool_id: null,
  capabilities: [],
  max_concurrency: 2,
  config: {},
  enabled: true,
  active: 1,
  created_at: ago(9000),
  updated_at: ago(10),
  ssh_host: null,
  agent_connected: true,
});

// あなた待ち (判断・PR・人間待ちのタスク・問いのある Worker)・稼働中・止まっている・完了した Worker を1つずつ以上含める
const snapshot = {
  summary: {
    tasks_by_status: {},
    active_leases: [],
    pools: [],
    prs_needing_attention: [],
    agenda: { open_questions: 1, due: [] },
  },
  agenda: [
    {
      id: "agd_shot0000000001",
      kind: "question_to_human",
      content: "作業パネルのカードの並びをこの形で確定してよいですか",
      ref: null,
      due_at: null,
      status: "open",
      options: ["この形で進める", "もう一度案を出す"],
      created_at: ago(20),
      updated_at: ago(20),
      resolved_at: null,
    },
  ],
  decided_agenda: [],
  tasks: [
    task("tsk_shot_input-lab", "InputLab の接続を実機で確かめる", {
      status: "waiting",
      notes: "Worker が直した版を TestFlight に上げました。",
      data: {
        waiting_on: "human",
        summary: "TestFlight の版でコントローラーがつながるか",
        human_action: "iPhone で TestFlight の版を入れ、コントローラーがつながるか試して返信する",
      },
    }),
    task("tsk_shot_question", "Hub の移行スクリプトを書く"),
    task("tsk_shot_running", "Console の作業パネルを作り直す"),
    task("tsk_shot_finished", "検索のパレットの並びを直す"),
    task("tsk_shot_stale", "Muse の使用量の読み取りを直す"),
    task("tsk_shot_failed", "デプロイ後のスモークを足す"),
  ],
  leases: [
    lease(
      "lse_shot_input-lab",
      "tsk_shot_input-lab",
      "mac01",
      "finished",
      "TestFlight に上げました",
      40,
    ),
    lease(
      "lse_shot_question",
      "tsk_shot_question",
      "muse",
      "needs_input",
      "移行の順番を確認しています",
      12,
    ),
    lease("lse_shot_running", "tsk_shot_running", "mac01", "working", "スマホの画面を撮っています", 2),
    lease("lse_shot_finished", "tsk_shot_finished", "muse", "finished", "PR を出しました", 75),
    lease("lse_shot_stale", "tsk_shot_stale", "cloud", "working", "テストを流しています", 48),
    lease("lse_shot_failed", "tsk_shot_failed", "cloud", "failed", "ビルドが落ちました", 25),
  ],
  prs: [
    {
      id: "art_shot_pr",
      ref: "sample-team/quartetto#812",
      state: "approved",
      task_id: null,
      lease_id: null,
      task_title: null,
      project_id: "quartetto",
      project_repo: "sample-team/quartetto",
      updated_at: ago(8),
    },
  ],
  events: [
    {
      seq: 6,
      task_id: "tsk_shot_running",
      lease_id: "lse_shot_running",
      type: "worker.status",
      payload: { state: "working" },
      created_at: ago(2),
    },
    {
      seq: 5,
      task_id: "tsk_shot_failed",
      lease_id: "lse_shot_failed",
      type: "worker.status",
      payload: { state: "failed" },
      created_at: ago(25),
    },
    {
      seq: 4,
      task_id: "tsk_shot_finished",
      lease_id: "lse_shot_finished",
      type: "worker.status",
      payload: { state: "finished" },
      created_at: ago(75),
    },
    {
      seq: 3,
      task_id: null,
      lease_id: null,
      type: "artifact",
      payload: { kind: "pr", ref: "sample-team/quartetto#812", from: "open", to: "approved" },
      created_at: ago(8),
    },
  ],
  conversation: [
    {
      kind: "message",
      id: "msg_shot_1",
      text: "作業パネルを作り直して",
      created_at: ago(30),
      action: "note",
      delivered_at: ago(30),
    },
    {
      kind: "reply",
      id: "rpl_shot_1",
      text: "Worker に渡しました。",
      created_at: ago(29),
      in_reply_to: "msg_shot_1",
    },
  ],
  conductor: {
    id: "conductor",
    state: "idle",
    updated_at: ago(1),
    session_id: "s",
    turn_started_at: ago(30),
    turn_completed_at: ago(29),
    heartbeat_at: ago(1),
    usage_limit_until: null,
  },
  projects: [
    {
      id: "quartetto",
      name: "quartetto",
      repo: "sample-team/quartetto",
      config: {},
      status: "active",
      created_at: ago(9000),
      updated_at: ago(10),
    },
  ],
  executors: [
    executor("mac01", "Mac1", "claude-local"),
    executor("muse", "Muse", "muse"),
    executor("cloud", "Cloud", "claude-remote"),
  ],
  pools: [],
};

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const json = (body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/api/snapshot") return json(snapshot);
  // 会話の待ち受けは変化なしで返し続ける
  if (url.pathname === "/api/wait") return setTimeout(() => json({ changed: false }), 30_000);
  const taskMatch = /^\/api\/tasks\/(.+)$/.exec(url.pathname);
  if (taskMatch) {
    const t = snapshot.tasks.find((x) => x.id === decodeURIComponent(taskMatch[1]));
    return json({
      task: t,
      leases: snapshot.leases.filter((l) => l.task_id === t?.id),
      artifacts: [],
      events: [],
    });
  }
  if (url.pathname.startsWith("/api/projects/"))
    return json({ tasks: [], total: 0, limit: 20, offset: 0 });
  if (url.pathname.startsWith("/api/")) return json({});
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  try {
    const body = await readFile(join(publicDir, path));
    res.writeHead(200, { "content-type": types[extname(path)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
}).listen(Number(port));
