// claude-local アダプター (9.3, FIX-10)。Conductor の台 / もう1台の Mac の普段のフォルダ ~/Documents/GitHub/<repo> で
// Remote Control 付きの Claude Code を起動する (R-38: worktree は作らない。ただし Remote Control が使っているフォルダでは、served-folder の段が用意した別の clone を使う)。起動方法は 9.3 の SSH 方式
// (bridge 環境への create_session は両 Mac で失敗したため、V-06)。
// 経路は RL-07 が ~/.ssh/quartetto/config に書いた Host (中継経由) に任せ、鍵や ProxyCommand は足さない。
// Conductor 自身が動く Mac (R-37 の Conductor の台) へは ssh を使わずローカルで実行する (FIX-32 (5))。
// FIX-36: projects.config.local = {host, path} があれば path を作業フォルダにする (repo が無くてもよい)。
//
// 起動の細部は V-06 の残りとして 2026-11-28 に もう1台の Mac で実測して決めた:
// - claude CLI の認証は GUI セッションのキーチェーンにあり、SSH セッションでは
//   `claude auth status` が loggedIn: false になる。spawn を SSH から直接は実行できないため、
//   GUI セッションの LaunchAgent (lease ごとに com.void2610.qt-host-<lease>) の本体として
//   `claude remote-control --spawn session` を起動する。launchd が本体を保持するので、
//   起動したセッションは SSH 側の都合で落ちない。
// - セッション ID は起動ログに出る https://claude.ai/code/session_<id> の URL から得る。
// - 作業フォルダは、先に ~/.claude.json の projects へ
//   hasTrustDialogAccepted: true を書いておく (信頼ダイアログが書く値そのもの。
//   親フォルダの信頼は継承されないことを実測した)。
// status / send / cancel は 9.2 と同じ bridge ツールを使う (F-01, F-02)。
import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import {
  type ExecStatus,
  type ExecutorAdapter,
  type LeaseWithContext,
  type PublishedArtifact,
  qtBranchName,
  requireBranchPolicy,
  workerHostConfigOf,
} from "@quartetto/core/pure/executor";
import { parseQtReport } from "@quartetto/core/pure/report";
import type { Caps } from "../caps.js";
import { REMOTE_CONTROL_PIDS_SHELL, runShellOnHost } from "../host-shell.js";
import { HubRequestError } from "../hub-client.js";
import { unwrapToolResult } from "../tool-result.js";
import { normalizeBucket } from "./claude-cloud.js";
import { workerPluginDirArg, workerPluginDirOf, workerSettingsShell } from "./claude-settings.js";
import {
  hostPlatformOf,
  residentDirsShell,
  residentStartShell,
  residentStopShell,
} from "./host-platform.js";
import {
  ACTIVITY_EVENTS_LIMIT,
  ACTIVITY_FALLBACK_LIMITS,
  FALLBACK_EVENTS_LIMITS,
  PERMISSION_EVENTS_LIMIT,
  RESPONSE_EVENTS_LIMIT,
  failedSessionStatus,
  isSessionUnreachable,
  isWaitingOnPermission,
  lastResponseText,
  latestEventActivity,
  pendingPermissionQuestion,
  publishedArtifacts,
  readEventPage,
  responseAndArtifacts,
  unreachableMessage,
  usageLimitedStatus,
} from "./session-events.js";
import { verifyFinished } from "./verify.js";
import {
  baseShell,
  branchSlug,
  branchSwitchShell,
  dirtyCheckShell,
  pullShell,
  restoreBaseShell,
} from "./workspace-git.js";
import {
  absWorkDir,
  asRecord,
  leaseWorkdir,
  localPaths,
  projectLocalsOf,
  runOnLeaseHost,
  sshHost,
} from "./workspace.js";

export {
  type ProjectLocal,
  projectLocalsOf,
  projectLocalOf,
  workDirShell,
  projectWorkDirShell,
  repoDirName,
  localPaths,
  runOnLeaseHost,
  leaseWorkdir,
} from "./workspace.js";
export {
  branchSlug,
  baseShell,
  dirtyCheckShell,
  branchSwitchShell,
  restoreBaseShell,
  unpushedWorkRefusal,
} from "./workspace-git.js";
export {
  workerPluginDirOf,
  workerPluginDirArg,
  workerSettingsShell,
  WORKER_LEAN_SETTINGS,
} from "./claude-settings.js";

const REMOTE = "mcp__claude-code-remote__";

/** 起動ログの待ち (Mac 側で最大 60 秒) に、中継の往復の余裕を足した制限時間 */
export const WAIT_SESSION_URL_TIMEOUT_MS = 90_000;

/** FIX-64: 起動の前処理 (同じフォルダの remote-control が空くのを最大 90 秒待つ) の制限時間 */
export const START_SCRIPT_TIMEOUT_MS = 150_000;

/** 一時的な起動の失敗 (Worker を閉じた直後の「already served」と、Conductor を起動し直した直後のログイン待ち) */
const TRANSIENT_START_RE =
  /already served by a terminal `claude remote-control`|You must be logged in to use Remote Control/;

const TRANSIENT_START_SHELL_RE =
  "already served by a terminal|You must be logged in to use Remote Control";

// Worker を閉じた直後の「already served」は約2分続くので、30秒×5回で越える
export const START_RETRIES = 5;

export const RETRY_DELAY_SECONDS = 30;

/** やり直しの前処理 (RETRY_DELAY_SECONDS の待ちと再起動) の制限時間 */
export const RETRY_SCRIPT_TIMEOUT_MS = 90_000;

const SESSION_URL_RE = /https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)/;

function sessionId(lease: LeaseWithContext): string {
  const id = lease.lease.external_ref?.session_id;
  if (typeof id !== "string" || !id) throw new Error("lease に session_id がありません");
  return id;
}

/** Claude Code がフォルダの記録を置く ~/.claude/projects/ の下の名前 (英数字以外を - にする。Conductor の台の実物で確認) */
export function claudeProjectKey(absPath: string): string {
  return absPath.replace(/[^A-Za-z0-9]/g, "-");
}

/** remote-control がフォルダごとに置く最後のセッションの記録 (F-09) */
function bridgePointer(absRepoDir: string): string {
  return `$HOME/.claude/projects/${claudeProjectKey(absRepoDir)}/bridge-pointer.json`;
}

/** 作業フォルダを ~/.claude.json に信頼済みとして書く小さな python (SSH 側で実行する) */
const TRUST_PY = [
  "import json, os, sys",
  'p = os.path.expanduser("~/.claude.json")',
  "wt = sys.argv[1]",
  "try:",
  "    d = json.load(open(p))",
  "except Exception:",
  "    d = {}",
  'projs = d.setdefault("projects", {})',
  "existed = wt in projs",
  'entry = projs.get(wt) or {"allowedTools": [], "mcpContextUris": [], "mcpServers": {}, "enabledMcpjsonServers": [], "disabledMcpjsonServers": [], "hasClaudeMdExternalIncludesApproved": False, "hasClaudeMdExternalIncludesWarningShown": False, "hasUnseenTeamArtifacts": False}',
  'entry["hasTrustDialogAccepted"] = True',
  "projs[wt] = entry",
  'json.dump(d, open(p, "w"), ensure_ascii=False)',
  'print("TRUST_EXISTED" if existed else "TRUST_CREATED")',
].join("\n");

export function createClaudeLocalAdapter(caps: Caps): ExecutorAdapter {
  const call = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
    const res = await caps.toolCall({ tool: `${REMOTE}${name}`, ...input });
    if (!res || typeof res !== "object") return res;
    if ("deny" in res && typeof res.deny === "string") {
      throw new Error(`${name} が拒否されました: ${res.deny}`);
    }
    return unwrapToolResult(res);
  };

  const ssh = (lease: LeaseWithContext, script: string, init?: { timeoutMs?: number }) =>
    runOnLeaseHost(caps, lease, script, init);

  /** finished の確かめは list_events を1回だけ引き、最後の応答と公開した Artifact をまとめて読む */
  async function lastResponse(
    lease: LeaseWithContext,
  ): Promise<{ text: string; published_artifacts: PublishedArtifact[] }> {
    const read = (kinds: string[]) => (limit: number) =>
      call("list_events", { session_id: sessionId(lease), kinds, limit });
    const events = await readEventPage(read(["result", "assistant", "user"]), [
      RESPONSE_EVENTS_LIMIT,
    ]);
    if (events) return responseAndArtifacts(events);
    // 長い Worker は道具の結果まで含めると道具の結果の上限を超えるので、本文と Artifact を分けて読み直す
    const results = await readEventPage(read(["result"]), [
      RESPONSE_EVENTS_LIMIT,
      ...FALLBACK_EVENTS_LIMITS,
    ]);
    const recent = await readEventPage(read(["assistant", "user"]), FALLBACK_EVENTS_LIMITS);
    return { text: lastResponseText(results), published_artifacts: publishedArtifacts(recent) };
  }

  async function finished(
    lease: LeaseWithContext,
    text: string,
    artifacts: PublishedArtifact[] = [],
  ): Promise<ExecStatus> {
    const status = await verifyFinished(
      caps.toolCall,
      lease,
      text,
      caps.processRun,
      // repo が無いプロジェクトでは、作業フォルダでコミットの実在を確かめる (FIX-36, EX-05)
      async (sha) => {
        const dir = lease.lease.external_ref?.workdir;
        const target =
          typeof dir === "string" && dir
            ? dir
            : absWorkDir(lease, (await ssh(lease, "printenv HOME")).trim());
        const { result } = await runShellOnHost(
          caps,
          sshHost(lease),
          `git -C "${target}" cat-file -e "${sha}^{commit}"`,
        );
        return result.exitCode === 0;
      },
    );
    if (artifacts.length > 0 && (status.state === "finished" || status.state === "working")) {
      return { ...status, published_artifacts: artifacts };
    }
    return status;
  }

  return {
    kind: "claude-local",

    async start(lease, brief, options) {
      const locals = projectLocalsOf(lease.project.config);
      if (locals.length > 0 && !locals.some((local) => local.host === sshHost(lease))) {
        throw new Error(
          `このプロジェクトは ${locals.map((local) => local.host).join("・")} でしか動かせません (実行先 ${sshHost(lease)})`,
        );
      }
      const paths = localPaths(lease);
      const taskId = lease.lease.task_id;
      if (!taskId) throw new Error("lease に task_id がありません");
      const headers = parseBriefHeaders(brief);
      const model = options?.model ?? "";
      // SSH のスクリプトへそのまま埋め込むので、別名や ID に使う文字だけを通す
      if (!/^[A-Za-z0-9._[\]-]*$/.test(model)) throw new Error(`モデル名が不正です: ${model}`);
      // FIX-22 (9.1/9.3): 作業ブランチは指示書の QT-BRANCH。無い場合だけ既定名で作る
      const branch = headers.branch ?? qtBranchName(taskId, branchSlug(lease));
      const policy = requireBranchPolicy(lease.project.config, lease.project.id);
      // FIX-26: QT-BRANCH が base そのもの (direct) なら、ブランチは作らない
      const makeBranch = branch !== policy.base;
      // plist のパスは launchd が $HOME を展開しないため、絶対パスで書く
      const home = (await ssh(lease, "printenv HOME")).trim();
      const absRepoDir = absWorkDir(lease, home);
      const pointer = bridgePointer(absRepoDir);
      const absLog = `${home}/.local/share/quartetto/spawn-${lease.lease.id}.log`;
      const absSettings = `${home}/.local/share/quartetto/settings-${lease.lease.id}.json`;
      const platform = hostPlatformOf(workerHostConfigOf(lease));
      const guiRun = residentStartShell(platform, {
        label: paths.label,
        workdir: absRepoDir,
        stdout: absLog,
        stderr: `${absLog}.err`,
        home,
        claudeArgs: [
          // --plugin-dir は claude 本体の引数 (remote-control の引数ではない) なので前に置く。
          // user スコープに入れず、この Worker の claude だけに quartetto-worker を読み込ませる
          workerPluginDirArg(lease),
          "remote-control --spawn session",
          `--name "qt-${lease.lease.id}"`,
          "--permission-mode bypassPermissions",
          `--settings "${absSettings}"`,
        ]
          .filter(Boolean)
          .join(" "),
      });
      const git = `git -C "${paths.repoDir}"`;
      const script = [
        "set -e",
        ["mkdir -p", `"${paths.stateDir}"`, ...residentDirsShell(platform)].join(" "),
        `if [ ! -d "${paths.repoDir}/.git" ]; then echo "${paths.repoDir} に ${paths.repo} の clone がありません" >&2; exit 4; fi`,
        baseShell(policy.base),
        ...dirtyCheckShell(git, branch),
        // FIX-64: 前の Worker の remote-control が終わりきる前に起動すると「already served」で失敗するので、空くまで待つ
        "busy=1",
        "for i in $(seq 1 45); do",
        "  busy=0",
        `  for pid in $(${REMOTE_CONTROL_PIDS_SHELL}); do`,
        // Linux は /proc から、Mac は lsof で作業フォルダを読む
        `    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')`,
        `    if [ "$cwd" = "${absRepoDir}" ]; then busy=1; fi`,
        "  done",
        '  if [ "$busy" = 0 ]; then break; fi',
        "  sleep 2",
        "done",
        'if [ "$busy" = 1 ]; then echo "QT_FOLDER_BUSY"; exit 0; fi',
        ...branchSwitchShell(git, branch, makeBranch),
        // F-09: 記録が残っていると、remote-control がアーカイブ済みのセッションにつなぎ直して失敗する
        `if [ -f "${pointer}" ]; then mv "${pointer}" "${pointer}.bak-$(date +%s)"; fi`,
        ...workerSettingsShell(paths, branch, model, workerPluginDirOf(lease)),
        `cat > "${paths.stateDir}/qt_trust.py" <<'PYEOF'`,
        TRUST_PY,
        "PYEOF",
        `python3 "${paths.stateDir}/qt_trust.py" "${absRepoDir}"`,
        guiRun,
        "echo QT_STARTED",
      ].join("\n");
      // 同じフォルダの remote-control が空くのを最大 90 秒待つため、既定の 30 秒より長くする
      const out = await ssh(lease, script, { timeoutMs: START_SCRIPT_TIMEOUT_MS });
      if (out.includes("QT_FOLDER_BUSY")) {
        throw new HubRequestError(
          409,
          "needs_input",
          `${absRepoDir} は別の claude remote-control が 90 秒たっても使い続けているため起動しませんでした`,
        );
      }
      const dirty = out.match(/QT_DIRTY changes=(\d+)/);
      if (dirty) {
        // close と同じく、ExecStatus を返せないため理由つきの needs_input エラーで返す
        throw new HubRequestError(
          409,
          "needs_input",
          `${absRepoDir} に未コミットの変更が ${dirty[1]} 件あるため起動しませんでした。変更を片付けてから始め直してください`,
        );
      }

      // 起動ログにセッションの URL が出るまで待つ (V-06: ID はこの URL から得る)。
      // FIX-29: ssh を2秒ごとに張り直すと中継のストリームを消費するため、
      // 1 回の ssh の中で Mac 側が最大 60 秒ループして待つ。一時的な失敗の文が出たら待たずに抜ける
      const waitScript = [
        "for i in $(seq 1 30); do",
        `  url=$(grep -o "https://claude.ai/code/session_[A-Za-z0-9]*" "${paths.log}" 2>/dev/null | head -1)`,
        '  if [ -n "$url" ]; then echo "$url"; exit 0; fi',
        `  if grep -qE "${TRANSIENT_START_SHELL_RE}" "${paths.log}" "${paths.log}.err" 2>/dev/null; then break; fi`,
        "  sleep 2",
        "done",
        "echo QT_NO_SESSION_URL",
        `tail -n 5 "${paths.log}" "${paths.log}.err" 2>/dev/null || true`,
      ].join("\n");
      // 一時的な失敗 (TRANSIENT_START_RE) だけ、常駐を外して RETRY_DELAY_SECONDS 秒あけて立て直す
      const retryScript = [
        ...residentStopShell(platform, paths.label),
        `: > "${absLog}"; : > "${absLog}.err"`,
        `if [ -f "${pointer}" ]; then mv "${pointer}" "${pointer}.bak-$(date +%s)"; fi`,
        `sleep ${RETRY_DELAY_SECONDS}`,
        guiRun,
        "echo QT_STARTED",
      ].join("\n");
      let found: string | null = null;
      let failureText = "";
      for (let attempt = 1; attempt <= START_RETRIES + 1; attempt++) {
        // $.process.run の既定の制限時間 (30 秒) では、最大 60 秒の待ちの途中で打ち切られる
        const waited = await ssh(lease, waitScript, { timeoutMs: WAIT_SESSION_URL_TIMEOUT_MS });
        found = waited.match(SESSION_URL_RE)?.[1] ?? null;
        if (found) break;
        failureText = waited;
        if (attempt === START_RETRIES + 1 || !TRANSIENT_START_RE.test(waited)) break;
        await ssh(lease, retryScript, { timeoutMs: RETRY_SCRIPT_TIMEOUT_MS });
      }
      if (!found) {
        // 人間の普段のフォルダを作業ブランチのまま残さない (R-38)。理由は起動ログに出る (例: 同じフォルダを別の remote-control が使用中)
        const rollback = [
          `tail -n 5 "${paths.log}" "${paths.log}.err" 2>/dev/null || true`,
          ...residentStopShell(platform, paths.label),
          `rm -f "${paths.settings}"`,
          ...(makeBranch
            ? [
                baseShell(policy.base),
                `${git} switch "$base" >/dev/null 2>&1 && ${git} branch -d "${branch}" >/dev/null 2>&1 || true`,
              ]
            : []),
        ].join("\n");
        const tail =
          (await ssh(lease, rollback).catch((err: unknown) => String(err))).trim() ||
          failureText.replace(/^.*QT_NO_SESSION_URL\n?/s, "").trim();
        throw new Error(
          `セッションの URL が起動ログ (${paths.log}) に現れなかったため、作業フォルダと LaunchAgent を起動前に戻しました。起動ログの末尾: ${tail || "(空)"}`,
        );
      }
      const startedSessionId = found;

      // EX-01: 指示書は 9.1 のまま、渡し方だけが実行先で違う (spawn 直後のセッションへ送る)
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await call("send_message", { session_id: startedSessionId, message: brief });
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          await ssh(lease, "sleep 3");
        }
      }
      if (lastError) throw lastError;

      return {
        external_ref: {
          session_id: startedSessionId,
          workdir: absRepoDir,
          branch,
          branch_created: makeBranch,
          host_label: paths.label,
        },
      };
    },

    // worker-reuse (docs/design/worker-reuse.md の3.2): spawn せず、生きているセッションへ次の指示書を送る。
    // 作業フォルダは前のタスクの書きかけを巻き込まないよう、汚れていれば needs_input で止める
    async assign(lease, brief) {
      const paths = localPaths(lease);
      const taskId = lease.lease.task_id;
      if (!taskId) throw new Error("lease に task_id がありません");
      const headers = parseBriefHeaders(brief);
      const branch = headers.branch ?? qtBranchName(taskId, branchSlug(lease));
      const policy = requireBranchPolicy(lease.project.config, lease.project.id);
      const makeBranch = branch !== policy.base;
      const git = `git -C "${paths.repoDir}"`;
      const script = [
        `changes=$(${git} status --porcelain | wc -l | tr -d " ")`,
        'if [ "$changes" != 0 ]; then echo "QT_DIRTY changes=$changes"; exit 0; fi',
        baseShell(policy.base),
        ...(makeBranch
          ? [
              `${git} switch "$base"`,
              pullShell(git),
              `if [ -n "$(${git} remote)" ] && ${git} ls-remote --exit-code --heads origin "${branch}" >/dev/null 2>&1; then`,
              `  ${git} fetch origin "${branch}"`,
              `  if ${git} show-ref --verify --quiet "refs/heads/${branch}"; then ${git} switch "${branch}" && ${git} merge --ff-only "origin/${branch}"; else ${git} switch -c "${branch}" --track "origin/${branch}"; fi`,
              "else",
              `  ${git} switch -c "${branch}"`,
              "fi",
            ]
          : [`${git} switch "${branch}"`, pullShell(git)]),
        "echo QT_ASSIGNED",
      ].join("\n");
      const out = await ssh(lease, script);
      const dirty = out.match(/QT_DIRTY changes=(\d+)/);
      if (dirty) {
        throw new HubRequestError(
          409,
          "needs_input",
          `${paths.repoDir} に未コミットの変更が ${dirty[1]} 件あるため、次のタスクを渡しませんでした。変更を片付けてから渡し直してください`,
        );
      }
      if (!out.includes("QT_ASSIGNED")) {
        throw new Error(
          `次のタスク用のブランチ (${branch}) へ切り替えられませんでした: ${out.trim()}`,
        );
      }
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await call("send_message", { session_id: sessionId(lease), message: brief });
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          await ssh(lease, "sleep 3");
        }
      }
      if (lastError) throw lastError;
      return {
        external_ref: {
          ...(lease.lease.external_ref ?? {}),
          branch,
          branch_created: makeBranch,
        },
      };
    },

    async status(lease): Promise<ExecStatus> {
      const session = asRecord(await call("get_session", { session_id: sessionId(lease) }));
      const bucket = normalizeBucket(session.status_bucket ?? session.status);
      switch (bucket) {
        case "working": {
          // FIX-68: セッションの updated_at は作業中でもほとんど変わらないので、最新の発言の時刻を「最後の動き」にする
          // あわせて最新の発言の本文を note (いまの作業の1行の元) として返す
          const read = (kinds: string[]) => (limit: number) =>
            call("list_events", { session_id: sessionId(lease), kinds, limit });
          // 画像などの大きな道具の結果が user に入ると上限を超えて読めないので、最後は assistant だけで引く
          const rawEvents =
            (await readEventPage(read(["assistant", "user"]), [
              ACTIVITY_EVENTS_LIMIT,
              ...ACTIVITY_FALLBACK_LIMITS,
            ])) ?? (await readEventPage(read(["assistant"]), [ACTIVITY_EVENTS_LIMIT]));
          const latest = latestEventActivity(rawEvents);
          const artifacts = publishedArtifacts(rawEvents);
          return {
            state: "working",
            ...(latest.at ? { last_activity_at: latest.at } : {}),
            ...(latest.text ? { note: latest.text } : {}),
            ...(artifacts.length > 0 ? { published_artifacts: artifacts } : {}),
          };
        }
        case "failed":
          return failedSessionStatus(session);
        case "blocked": {
          if (isWaitingOnPermission(session)) {
            const events = await call("list_events", {
              session_id: sessionId(lease),
              kinds: ["control_request"],
              limit: PERMISSION_EVENTS_LIMIT,
            }).catch(() => null);
            return { state: "needs_input", questions: [pendingPermissionQuestion(events)] };
          }
          const { text, published_artifacts: artifacts } = await lastResponse(lease);
          // 報告を書いて問いを残したセッションも blocked に入る
          if (parseQtReport(text)) return finished(lease, text, artifacts);
          const limited = usageLimitedStatus(session, text);
          if (limited) return limited;
          return { state: "needs_input", questions: [text || "Worker が入力を待っています"] };
        }
        case "review_ready":
        case "completed": {
          const { text, published_artifacts: artifacts } = await lastResponse(lease);
          // 報告を書き終えてから実行先が落ちたときは、報告をそのまま受け取る
          if (isSessionUnreachable(session, { disconnected: true }) && !parseQtReport(text)) {
            return { state: "failed", reason: unreachableMessage(lease.executor.id) };
          }
          return finished(lease, text, artifacts);
        }
        default: {
          // 状態が読めないときは、返り値の形を後で確かめられるよう先頭を残す
          const raw = bucket
            ? ""
            : ` (get_session の返り値: ${JSON.stringify(session).slice(0, 200)})`;
          return { state: "working", note: `status_bucket: ${bucket}${raw}` };
        }
      }
    },

    async send(lease, text) {
      await call("send_message", { session_id: sessionId(lease), message: text });
    },

    // lease を閉じずに今の動きだけを止める。常駐 (remote-control) は残し、同じセッションへ send で続きを送れる
    async interrupt(lease) {
      await call("interrupt_session", { session_id: sessionId(lease) });
    },

    async cancel(lease) {
      // FIX-64: 起動に失敗した lease には止めるセッションが無い
      const id = lease.lease.external_ref?.session_id;
      if (typeof id === "string" && id) {
        await call("interrupt_session", { session_id: id }).catch(() => undefined);
      }
      // 取り消した lease の常駐 (remote-control) を残すと、閉じた後も何時間も動き続ける。作業フォルダは変更を残すため触らない
      const paths = localPaths(lease);
      await ssh(
        lease,
        [
          ...residentStopShell(hostPlatformOf(workerHostConfigOf(lease)), paths.label),
          `rm -f "${paths.settings}"`,
          "echo QT_CANCELLED",
        ].join("\n"),
      );
    },

    // 未 push の確かめと一体のプロセスの片付けは、後片付けの段 (lifecycle-steps.ts) が close の前に行う
    async close(lease) {
      const paths = localPaths(lease);
      const git = `git -C "${paths.repoDir}"`;
      // FIX-64: 起動に失敗した lease にはセッションが無いので、片付けだけを行う
      const rawSession = lease.lease.external_ref?.session_id;
      const session = typeof rawSession === "string" ? rawSession : "";
      // セッションのアーカイブは後片付けの段 (lifecycle-steps.ts の claude-session) が行う
      const pointer = bridgePointer(await leaseWorkdir(caps, lease));
      const script = [
        ...residentStopShell(hostPlatformOf(workerHostConfigOf(lease)), paths.label),
        // FIX-30: lease ごとの settings は close で消す
        `rm -f "${paths.settings}"`,
        // 人間がこのフォルダで remote-control を起動したとき、アーカイブ済みのこのセッションへつなぎ直さないように (F-09)
        ...(session
          ? [
              `if grep -q "${session}" "${pointer}" 2>/dev/null; then mv "${pointer}" "${pointer}.bak-$(date +%s)"; fi`,
            ]
          : []),
      ];
      script.push(...restoreBaseShell(lease, git), "echo QT_CLOSED");
      await ssh(lease, script.join("\n"));
    },
  };
}
