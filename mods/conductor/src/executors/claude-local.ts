// claude-local アダプター (9.3, FIX-10)。mac01 / mac02 の Mac で lease ごとの git worktree を作り、
// Remote Control 付きの Claude Code を起動する。起動方法は 9.3 の SSH 方式
// (bridge 環境への create_session は両 Mac で失敗したため、V-06)。
// 経路は RL-07 が ~/.ssh/config に書いた Host (中継経由) に任せ、鍵や ProxyCommand は足さない。
// Conductor 自身が動く Mac (R-37 の mac01) へは ssh を使わずローカルで実行する (FIX-32 (5))。
//
// 起動の細部は V-06 の残りとして 2026-11-28 に mac02 で実測して決めた:
// - claude CLI の認証は GUI セッションのキーチェーンにあり、SSH セッションでは
//   `claude auth status` が loggedIn: false になる。spawn を SSH から直接は実行できないため、
//   GUI セッションの LaunchAgent (lease ごとに io.quartetto.qt-host-<lease>) の本体として
//   `claude remote-control --spawn session` を起動する。launchd が本体を保持するので、
//   起動したセッションは SSH 側の都合で落ちない。
// - セッション ID は起動ログに出る https://claude.ai/code/session_<id> の URL から得る。
// - worktree の作業フォルダは、先に ~/.claude.json の projects へ
//   hasTrustDialogAccepted: true を書いておく (信頼ダイアログが書く値そのもの。
//   親フォルダの信頼は継承されないことを実測した)。
// status / send / cancel は 9.2 と同じ bridge ツールを使う (F-01, F-02)。
import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import {
  type ExecStatus,
  type ExecutorAdapter,
  type LeaseWithContext,
  branchPolicyOf,
  qtBranchName,
} from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { runShellOnHost } from "../host-shell.js";
import { HubRequestError } from "../hub-client.js";
import { unwrapToolResult } from "../tool-result.js";
import { lastResponseText, normalizeBucket } from "./claude-cloud.js";
import { verifyFinished } from "./verify.js";

const REMOTE = "mcp__claude-code-remote__";
/** 起動ログの待ち (Mac 側で最大 60 秒) に、中継の往復の余裕を足した制限時間 */
export const WAIT_SESSION_URL_TIMEOUT_MS = 90_000;
const SESSION_URL_RE = /https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)/;

function sshHost(lease: LeaseWithContext): string {
  const host = lease.executor.config.ssh_host;
  if (typeof host !== "string" || !host)
    throw new Error("executor の config に ssh_host がありません");
  return host;
}

function sessionId(lease: LeaseWithContext): string {
  const id = lease.lease.external_ref?.session_id;
  if (typeof id !== "string" || !id) throw new Error("lease に session_id がありません");
  return id;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** project.repo (URL でも owner/repo でも) から ~/Documents/GitHub/<repo> の名前を取る */
export function repoDirName(repo: string | null | undefined): string {
  if (!repo) throw new Error("project に repo がありません");
  const trimmed = repo.replace(/\/+$/, "").replace(/\.git$/, "");
  const name = trimmed.split(/[/:]/).pop() ?? "";
  if (!name) throw new Error(`repo からフォルダ名を決められません: ${repo}`);
  return name;
}

/** ブランチ名の slug をタスク名から作る。ASCII 化できない場合は lease 由来の固定値 */
export function branchSlug(lease: LeaseWithContext): string {
  const title = lease.task?.title ?? "";
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (slug) return slug;
  return `lease-${lease.lease.id
    .replace(/[^a-z0-9]/gi, "")
    .slice(-8)
    .toLowerCase()}`;
}

/** Claude Code がフォルダの記録を置く ~/.claude/projects/ の下の名前 (英数字以外を - にする。mac01 の実物で確認) */
export function claudeProjectKey(absPath: string): string {
  return absPath.replace(/[^A-Za-z0-9]/g, "-");
}

/** lease ごとのパスとラベル (すべて Mac 側の $HOME 基準) */
export function localPaths(lease: LeaseWithContext) {
  const repo = repoDirName(lease.project.repo);
  const leaseId = lease.lease.id;
  const worktree = `$HOME/Documents/GitHub/${repo}-worktrees/${leaseId}`;
  return {
    repo,
    repoDir: `$HOME/Documents/GitHub/${repo}`,
    worktree,
    label: `io.quartetto.qt-host-${leaseId}`,
    stateDir: "$HOME/.local/share/quartetto",
    log: `$HOME/.local/share/quartetto/spawn-${leaseId}.log`,
    /** FIX-30: lease ごとの settings (worktree の外に置く) */
    settings: `$HOME/.local/share/quartetto/settings-${leaseId}.json`,
  };
}

/**
 * FIX-30 (V-24, R-36): spawn するセッションの permissions.deny を書く小さな python。
 * bypassPermissions でも deny は効く。マージ・強制 push・QT-BRANCH 以外への push のうち、
 * settings で表せるものを書く (base への push の拒否)。QT-BRANCH 以外への push 全般は
 * quartetto-worker の W-05 が tool.call で止める (R-36)。
 */
const SETTINGS_PY = [
  "import json, sys",
  "path, branch, base = sys.argv[1], sys.argv[2], sys.argv[3]",
  "deny = [",
  // 無人の Worker が質問の画面を出すと誰も答えず止まる。迷ったら qt-report の needs_input で返させる
  '    "AskUserQuestion",',
  '    "mcp__github__merge_pull_request",',
  '    "Bash(gh pr merge:*)",',
  '    "Bash(git push --force:*)",',
  '    "Bash(git push --force-with-lease:*)",',
  '    "Bash(git push -f:*)",',
  '    "Bash(git push * --force)",',
  '    "Bash(git push * --force-with-lease)",',
  '    "Bash(git push * -f)",',
  "]",
  "if base and branch != base:",
  "    deny += [",
  '        f"Bash(git push origin {base}:*)",',
  '        f"Bash(git push origin HEAD:{base}:*)",',
  '        f"Bash(git push origin HEAD:{base})",',
  "    ]",
  'json.dump({"permissions": {"deny": deny}}, open(path, "w"), ensure_ascii=False, indent=2)',
  'print("SETTINGS_WRITTEN")',
].join("\n");

/** worktree のパスを ~/.claude.json に信頼済みとして書く小さな python (SSH 側で実行する) */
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

const UNTRUST_PY = [
  "import json, os, sys",
  'p = os.path.expanduser("~/.claude.json")',
  "wt = sys.argv[1]",
  "try:",
  "    d = json.load(open(p))",
  "except Exception:",
  "    d = {}",
  'd.get("projects", {}).pop(wt, None)',
  'json.dump(d, open(p, "w"), ensure_ascii=False)',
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

  async function ssh(
    lease: LeaseWithContext,
    script: string,
    init?: { timeoutMs?: number },
  ): Promise<string> {
    const host = sshHost(lease);
    const { result, local } = await runShellOnHost(caps, host, script, init);
    if (result.exitCode !== 0) {
      const where = local ? `ローカル (${host})` : `ssh ${host}`;
      throw new Error(
        `${where} で失敗しました (exit ${result.exitCode}): ${result.stderr || result.stdout}`.trim(),
      );
    }
    return result.stdout;
  }

  async function lastResponse(lease: LeaseWithContext): Promise<string> {
    const events = await call("list_events", {
      session_id: sessionId(lease),
      kinds: ["assistant", "result"],
    });
    return lastResponseText(events);
  }

  return {
    kind: "claude-local",

    async start(lease, brief) {
      const paths = localPaths(lease);
      const taskId = lease.lease.task_id;
      if (!taskId) throw new Error("lease に task_id がありません");
      // FIX-22 (9.1/9.3): worktree のブランチは指示書の QT-BRANCH。無い場合だけ既定名で作る
      const branch = parseBriefHeaders(brief).branch ?? qtBranchName(taskId, branchSlug(lease));
      // FIX-26: direct のプロジェクトでは QT-BRANCH が既定ブランチそのものなので、
      // ブランチは作らず --detach で worktree を作る (push は Worker が HEAD:<base> で行う)
      const isDirect = branchPolicyOf(lease.project.config)?.mode === "direct";
      // plist のパスは launchd が $HOME を展開しないため、絶対パスで書く
      const home = (await ssh(lease, "printenv HOME")).trim();
      const absWorktree = `${home}/Documents/GitHub/${paths.repo}-worktrees/${lease.lease.id}`;
      const absLog = `${home}/.local/share/quartetto/spawn-${lease.lease.id}.log`;
      const absSettings = `${home}/.local/share/quartetto/settings-${lease.lease.id}.json`;
      // FIX-27: GUI セッションでの起動は共通の補助スクリプト qt-gui-run に寄せる。
      // 常駐ホストは起動した側 (このアダプターの close) が終了まで責任を持つため
      // --keep で登録と起動だけを行い、待ちと後片付けはしない
      const guiRun = [
        `"$HOME/.local/bin/qt-gui-run" --keep`,
        `--label "${paths.label}"`,
        `--workdir "${absWorktree}"`,
        `--stdout "${absLog}"`,
        `--stderr "${absLog}.err"`,
        `--env "PATH=/opt/homebrew/bin:${home}/.local/node24/bin:/usr/bin:/bin"`,
        "-- /opt/homebrew/bin/claude remote-control --spawn session",
        `--name "qt-${lease.lease.id}"`,
        "--permission-mode bypassPermissions",
        `--settings "${absSettings}"`,
      ].join(" ");
      const script = [
        "set -e",
        `mkdir -p "$HOME/Documents/GitHub/${paths.repo}-worktrees" "${paths.stateDir}" "$HOME/Library/LaunchAgents"`,
        // 使い回すと、remote-control がフォルダの記録 (bridge-pointer.json) から古いセッションにつなぎ直して失敗する
        `if [ -e "${paths.worktree}" ]; then echo "作業フォルダ ${paths.worktree} が既にあります。lease ごとに新しく作るため使い回しません。別の lease で始め直してください" >&2; exit 3; fi`,
        isDirect
          ? `git -C "${paths.repoDir}" worktree add --detach "${paths.worktree}" "${branch}"`
          : `git -C "${paths.repoDir}" worktree add "${paths.worktree}" -b "${branch}"`,
        // FIX-30: settings を worktree の外へ書く (base は Mac 側で既定ブランチを引く)
        `base=$(git -C "${paths.repoDir}" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||'); [ -z "$base" ] && base=main`,
        `cat > "${paths.stateDir}/qt_settings.py" <<'PYEOF'`,
        SETTINGS_PY,
        "PYEOF",
        `python3 "${paths.stateDir}/qt_settings.py" "${paths.settings}" "${branch}" "$base"`,
        `cat > "${paths.stateDir}/qt_trust.py" <<'PYEOF'`,
        TRUST_PY,
        "PYEOF",
        `python3 "${paths.stateDir}/qt_trust.py" "${paths.worktree}"`,
        guiRun,
        "echo QT_STARTED",
      ].join("\n");
      const out = await ssh(lease, script);
      const trustEntryCreated = out.includes("TRUST_CREATED");

      // 起動ログにセッションの URL が出るまで待つ (V-06: ID はこの URL から得る)。
      // FIX-29: ssh を2秒ごとに張り直すと中継のストリームを消費するため、
      // 1 回の ssh の中で Mac 側が最大 60 秒ループして待つ
      const waitScript = [
        "for i in $(seq 1 30); do",
        `  url=$(grep -o "https://claude.ai/code/session_[A-Za-z0-9]*" "${paths.log}" 2>/dev/null | head -1)`,
        '  if [ -n "$url" ]; then echo "$url"; exit 0; fi',
        "  sleep 2",
        "done",
        "echo QT_NO_SESSION_URL",
      ].join("\n");
      // $.process.run の既定の制限時間 (30 秒) では、最大 60 秒の待ちの途中で打ち切られる
      const waited = await ssh(lease, waitScript, { timeoutMs: WAIT_SESSION_URL_TIMEOUT_MS });
      const found = waited.match(SESSION_URL_RE)?.[1] ?? null;
      if (!found) {
        throw new Error(
          `セッションの URL が起動ログ (${paths.log}) に現れませんでした。Mac 側の claude のログインと信頼設定を確かめてください`,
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
          worktree: absWorktree,
          branch,
          branch_created: !isDirect,
          host_label: paths.label,
          trust_entry_created: trustEntryCreated,
        },
      };
    },

    async status(lease): Promise<ExecStatus> {
      const session = asRecord(await call("get_session", { session_id: sessionId(lease) }));
      const bucket = normalizeBucket(session.status_bucket ?? session.status);
      switch (bucket) {
        case "working":
          return { state: "working" };
        case "failed":
          return {
            state: "failed",
            reason: String(session.status_reason ?? session.error ?? "session failed"),
          };
        case "blocked": {
          const text = await lastResponse(lease);
          if (/usage|limit|上限/i.test(text)) return { state: "usage_limited" };
          return { state: "needs_input", questions: [text || "Worker が入力を待っています"] };
        }
        case "review_ready":
        case "completed":
          return verifyFinished(caps.toolCall, lease, await lastResponse(lease), caps.processRun);
        default:
          return { state: "working", note: `status_bucket: ${bucket}` };
      }
    },

    async send(lease, text) {
      await call("send_message", { session_id: sessionId(lease), message: text });
    },

    async cancel(lease) {
      await call("interrupt_session", { session_id: sessionId(lease) });
    },

    async close(lease) {
      const paths = localPaths(lease);
      const worktreeAbs =
        (lease.lease.external_ref?.worktree as string | undefined) ?? paths.worktree;
      // 未 push の変更があれば worktree を消さず、needs_input で知らせる (9.3)。
      // close は ExecStatus を返せないため、理由つきの needs_input エラーとして返す
      const check = await ssh(
        lease,
        [
          `if [ -d "${worktreeAbs}" ]; then`,
          `  dirty=$(git -C "${worktreeAbs}" status --porcelain | wc -l | tr -d " ")`,
          `  unpushed=$(git -C "${worktreeAbs}" rev-list --count HEAD --not --remotes 2>/dev/null || echo 0)`,
          `  echo "dirty=$dirty unpushed=$unpushed"`,
          "else",
          `  echo "dirty=0 unpushed=0"`,
          "fi",
        ].join("\n"),
      );
      const dirty = Number(check.match(/dirty=(\d+)/)?.[1] ?? 0);
      const unpushed = Number(check.match(/unpushed=(\d+)/)?.[1] ?? 0);
      if (dirty > 0 || unpushed > 0) {
        throw new HubRequestError(
          409,
          "needs_input",
          `未 push の変更があるため worktree を削除しませんでした (未コミットの変更 ${dirty} 件、未 push のコミット ${unpushed} 件)。push してから閉じ直してください`,
        );
      }
      await call("archive_session", { session_id: sessionId(lease) });
      const script = [
        `/bin/launchctl bootout "gui/$(id -u)/${paths.label}" 2>/dev/null || true`,
        `rm -f "$HOME/Library/LaunchAgents/${paths.label}.plist"`,
        // FIX-30: lease ごとの settings は close で消す
        `rm -f "${paths.settings}"`,
        `git -C "${paths.repoDir}" worktree remove "${worktreeAbs}"`,
        `rm -f "$HOME/.claude/projects/${claudeProjectKey(worktreeAbs)}/bridge-pointer.json"`,
      ];
      // FIX-30 (3): 未 push のコミットがない作業ブランチを git branch -d で消す。
      // 既定ブランチ (base) は消さない。-d が統合不足で断る場合はブランチが残る (それが -d の役目)。
      // FIX-26: direct では作業ブランチを作っていない (branch_created: false) ので消さない
      const workBranch = lease.lease.external_ref?.branch;
      if (
        typeof workBranch === "string" &&
        workBranch &&
        lease.lease.external_ref?.branch_created !== false
      ) {
        script.push(
          `base=$(git -C "${paths.repoDir}" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||'); [ -z "$base" ] && base=main`,
          `if [ "${workBranch}" != "$base" ]; then git -C "${paths.repoDir}" branch -d "${workBranch}" || true; fi`,
        );
      }
      if (lease.lease.external_ref?.trust_entry_created === true) {
        script.push(
          `cat > "${paths.stateDir}/qt_untrust.py" <<'PYEOF'`,
          UNTRUST_PY,
          "PYEOF",
          `python3 "${paths.stateDir}/qt_untrust.py" "${worktreeAbs}"`,
        );
      }
      script.push("echo QT_CLOSED");
      await ssh(lease, script.join("\n"));
    },
  };
}
