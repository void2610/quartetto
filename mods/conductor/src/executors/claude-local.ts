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
//   GUI セッションの LaunchAgent (lease ごとに io.quartetto.qt-host-<lease>) の本体として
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
  workerConfigString,
  workerHostConfigOf,
} from "@quartetto/core/pure/executor";
import { parseQtReport } from "@quartetto/core/pure/report";
import type { Caps } from "../caps.js";
import { REMOTE_CONTROL_PIDS_SHELL, runShellOnHost } from "../host-shell.js";
import { HubRequestError } from "../hub-client.js";
import { unwrapToolResult } from "../tool-result.js";
import { normalizeBucket } from "./claude-cloud.js";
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

function sshHost(lease: LeaseWithContext): string {
  return workerConfigString(lease, "ssh_host");
}

function sessionId(lease: LeaseWithContext): string {
  const id = lease.lease.external_ref?.session_id;
  if (typeof id !== "string" || !id) throw new Error("lease に session_id がありません");
  return id;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export type ProjectLocal = { host: string; path: string };

/** projects.config.local (FIX-36)。~/Documents/GitHub の外のプロジェクトの置き場。{host, path} 1つか、実行先ごとの配列 */
export function projectLocalsOf(
  config: Record<string, unknown> | null | undefined,
): ProjectLocal[] {
  const raw = config?.local;
  const items = Array.isArray(raw) ? raw : [raw];
  return items.flatMap((item) => {
    const { host, path } = asRecord(item);
    if (typeof host !== "string" || !host || typeof path !== "string" || !path) return [];
    return [{ host, path: path.replace(/\/+$/, "") || "/" }];
  });
}

/** host の実行先の置き場。合うものが無ければ最初のもの (起動は start が host の違いで止める) */
export function projectLocalOf(
  config: Record<string, unknown> | null | undefined,
  host?: string | null,
): ProjectLocal | null {
  const locals = projectLocalsOf(config);
  return locals.find((local) => local.host === host) ?? locals[0] ?? null;
}

function executorHost(lease: LeaseWithContext): string {
  return workerConfigString(lease, "ssh_host");
}

/** local.path を Mac 側のシェルで使う形にする ($HOME 始まりか絶対パス) */
function localShellPath(path: string): string {
  if (path === "~") return "$HOME";
  return path.startsWith("~/") ? `$HOME/${path.slice(2)}` : path;
}

/**
 * Worker の作業フォルダ。準備の段が別の作業フォルダを用意していれば (external_ref.prepared_workdir、
 * served-folder の段) それ、無ければプロジェクトのフォルダ (projectWorkDirShell)
 */
export function workDirShell(lease: LeaseWithContext): string {
  const prepared = lease.lease.external_ref?.prepared_workdir;
  if (typeof prepared === "string" && prepared) return prepared;
  return projectWorkDirShell(lease);
}

/** プロジェクトのフォルダ。local.path があればそれ、無ければ <executor の repo_root>/<repo>。Mac 側のシェルで使う形 */
export function projectWorkDirShell(lease: LeaseWithContext): string {
  const local = projectLocalOf(lease.project.config, executorHost(lease));
  if (local) return localShellPath(local.path);
  const root = workerConfigString(lease, "repo_root");
  return `${localShellPath(root.replace(/\/+$/, ""))}/${repoDirName(lease.project.repo)}`;
}

/** workDirShell の $HOME を home に置き換えた絶対パス (plist や記録のキーは絶対パスで書く) */
function absWorkDir(lease: LeaseWithContext, home: string): string {
  return workDirShell(lease).replace(/^\$HOME/, home);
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

/** Claude Code がフォルダの記録を置く ~/.claude/projects/ の下の名前 (英数字以外を - にする。Conductor の台の実物で確認) */
export function claudeProjectKey(absPath: string): string {
  return absPath.replace(/[^A-Za-z0-9]/g, "-");
}

/** lease ごとのパスとラベル (すべて Mac 側の $HOME 基準) */
export function localPaths(lease: LeaseWithContext) {
  const repoDir = workDirShell(lease);
  const repo = repoDir.split("/").pop() ?? repoDir;
  const leaseId = lease.lease.id;
  return {
    repo,
    /** R-38: Worker は人間が普段使うこのフォルダでそのまま作業する */
    repoDir,
    label: `io.quartetto.qt-host-${leaseId}`,
    stateDir: "$HOME/.local/share/quartetto",
    log: `$HOME/.local/share/quartetto/spawn-${leaseId}.log`,
    /** FIX-30: lease ごとの settings (リポジトリの外に置く) */
    settings: `$HOME/.local/share/quartetto/settings-${leaseId}.json`,
  };
}

/** Mac 側のシェルで $base を決める。プロジェクトの branch_policy の base をそのまま使う (推し量らない) */
export function baseShell(policyBase: string): string {
  return `base="${policyBase}"`;
}

/** remote (origin) が無いリポジトリ (git と Diversion のローカル管理など) では pull しない (FIX-36) */
function pullShell(git: string): string {
  // 親だけを進めると submodule が古い版のまま「未コミットの変更」に見え、閉じるときに止まる
  return `if [ -n "$(${git} remote)" ]; then ${git} pull --ff-only && { ${git} submodule update --init --recursive || true; }; fi`;
}

/**
 * R-38: 普段のフォルダなので、人間や前の Worker の書きかけを切り替えで巻き込まない (QT_DIRTY を出して止める)。
 * ただし作業ブランチ (base 以外) のままの書きかけは、止めた Worker の続きとしてそのまま引き継ぐ ($resume=1)
 */
export function dirtyCheckShell(git: string, branch: string): string[] {
  return [
    `changes=$(${git} status --porcelain | wc -l | tr -d " ")`,
    `cur=$(${git} rev-parse --abbrev-ref HEAD)`,
    "resume=0",
    `if [ "$changes" != 0 ]; then if [ "$cur" = "${branch}" ] && [ "${branch}" != "$base" ]; then resume=1; echo "QT_RESUME changes=$changes"; else echo "QT_DIRTY changes=$changes"; exit 0; fi; fi`,
  ];
}

/** 続きでなければ base を最新にしてから作業ブランチ (QT-BRANCH) へ移る。$base と $resume を使う */
export function branchSwitchShell(git: string, branch: string, makeBranch: boolean): string[] {
  return [
    'if [ "$resume" = 0 ]; then',
    ...(makeBranch
      ? [
          `${git} switch "$base"`,
          pullShell(git),
          // FIX-67: origin に同じ名前のブランチ (開いている PR の続き) があれば、その続きから始める
          `if [ -n "$(${git} remote)" ] && ${git} ls-remote --exit-code --heads origin "${branch}" >/dev/null 2>&1; then`,
          `  ${git} fetch origin "${branch}"`,
          `  if ${git} show-ref --verify --quiet "refs/heads/${branch}"; then ${git} switch "${branch}" && ${git} merge --ff-only "origin/${branch}"; else ${git} switch -c "${branch}" --track "origin/${branch}"; fi`,
          `  ${git} submodule update --init --recursive || true`,
          "else",
          `  ${git} switch -c "${branch}"`,
          "fi",
        ]
      : [`${git} switch "${branch}"`, pullShell(git)]),
    "fi",
  ];
}

/**
 * worker-plugin の段が台に置いた quartetto-worker の置き場 (external_ref.worker_plugin_dir)。
 * 起動の引数へそのまま埋め込むので、絶対パスで引用符や空白の無い形だけを通す
 */
export function workerPluginDirOf(lease: LeaseWithContext): string | null {
  const dir = lease.lease.external_ref?.worker_plugin_dir;
  if (typeof dir !== "string" || !/^\/[A-Za-z0-9._/-]+$/.test(dir)) return null;
  return dir;
}

/** Worker の claude だけに quartetto-worker を読み込ませる引数。置き場が無ければ付けない (段が起こしに出す) */
export function workerPluginDirArg(lease: LeaseWithContext): string {
  const dir = workerPluginDirOf(lease);
  return dir ? `--plugin-dir "${dir}"` : "";
}

/** lease ごとの settings (禁止の一覧とモデル) を書く。$base を使う */
export function workerSettingsShell(
  paths: { stateDir: string; settings: string },
  branch: string,
  model: string,
  pluginDir: string | null = null,
): string[] {
  return [
    `cat > "${paths.stateDir}/qt_settings.py" <<'PYEOF'`,
    SETTINGS_PY,
    "PYEOF",
    `python3 "${paths.stateDir}/qt_settings.py" "${paths.settings}" "${branch}" "$base" "${model}" "${pluginDir ? "plugin-dir" : ""}"`,
  ];
}

/** 閉じるとき、作業ブランチを作った普段のフォルダを base に戻し、push 済みの作業ブランチを消す */
export function restoreBaseShell(lease: LeaseWithContext, git: string): string[] {
  // FIX-26: QT-PR が none では作業ブランチを作っていない (branch_created: false) ので base のまま
  const workBranch = lease.lease.external_ref?.branch;
  // 準備の段が用意した別の作業フォルダは、段の片付けがフォルダごと消すので base に戻さない
  const preparedWorkdir = lease.lease.external_ref?.prepared_workdir;
  if (
    preparedWorkdir ||
    typeof workBranch !== "string" ||
    !workBranch ||
    lease.lease.external_ref?.branch_created === false
  ) {
    return [];
  }
  return [
    baseShell(requireBranchPolicy(lease.project.config, lease.project.id).base),
    `${git} switch "$base" || { echo "作業フォルダを $base に戻せませんでした" >&2; exit 5; }`,
    // FIX-64: 作業ブランチの版のサブモジュールが残ると、次の起動が「未コミットの変更」で止まる
    `${git} submodule update --init --recursive || true`,
    // FIX-30 (3): push 済みの作業ブランチは git branch -d で消す。-d が統合不足で断る場合は残る (それが -d の役目)
    `if [ "${workBranch}" != "$base" ]; then ${git} branch -d "${workBranch}" || true; fi`,
  ];
}

/** remote-control がフォルダごとに置く最後のセッションの記録 (F-09) */
function bridgePointer(absRepoDir: string): string {
  return `$HOME/.claude/projects/${claudeProjectKey(absRepoDir)}/bridge-pointer.json`;
}

/**
 * Worker が使わない接続・プラグイン・スキル・道具を最初の呼び出しの文脈から外す (どのプロジェクトの Worker にも効かせる)。
 * quartetto の .claude/settings.json と同じ中身から、ゲームの Worker が使うスキル (uloop・画面の操作) を残したもの。
 */
export const WORKER_LEAN_SETTINGS = {
  disableClaudeAiConnectors: true,
  autoMemoryEnabled: false,
  enabledPlugins: {
    "learning-output-style@claude-plugins-official": false,
    "akaridou@akari-awesome-cc-plugins": false,
    "statusline@akari-awesome-cc-plugins": false,
    "warp@claude-code-warp": false,
    "clangd-lsp@claude-plugins-official": false,
    "pyright-lsp@claude-plugins-official": false,
    "swift-lsp@claude-plugins-official": false,
  },
  skillOverrides: {
    "branch-create": "off",
    "cognitive-rhythm-writing": "off",
    "discord-image": "off",
    "drive-sync": "off",
    "explain-diff-html": "off",
    "find-skills": "off",
    flow: "off",
    "game-idea-loop": "off",
    "grill-me": "off",
    "grill-with-docs": "off",
    "nix-pkg-update": "off",
    "paper-summary": "off",
    "pr-create": "off",
    "pr-mark-mechanical-viewed": "off",
    "pr-review-fix": "off",
    "review-branch": "off",
    "slack-message": "off",
    "task-contract": "off",
    "terminal-browser": "off",
    "yab-browser": "off",
    "zenn-article": "off",
    "deep-research": "off",
    design: "off",
    "design-sync": "off",
    batch: "off",
    "fewer-permission-prompts": "off",
    doctor: "off",
    "claude-approvals": "off",
    loop: "off",
    schedule: "off",
    "claude-api": "off",
    "workflow-authoring": "off",
    "run-skill-generator": "off",
    "code-review": "off",
    simplify: "off",
    "anthropic-skills:artifact-emulator": "off",
    "anthropic-skills:corrections-to-checks": "off",
    "anthropic-skills:deep-research": "off",
    "anthropic-skills:docs": "off",
    "anthropic-skills:docx": "off",
    "anthropic-skills:google-workspace": "off",
    "anthropic-skills:import-memory": "off",
    "anthropic-skills:morning": "off",
    "anthropic-skills:pdf": "off",
    "anthropic-skills:pptx": "off",
    "anthropic-skills:skill-creator": "off",
    "anthropic-skills:xlsx": "off",
    "japanese-tech-writing": "name-only",
    dataviz: "name-only",
  },
  // Worker の確かめのセッションに要る create_session・archive_session などは外さない
  deny: [
    "Workflow",
    "ScheduleWakeup",
    "SendUserFile",
    "ReportFindings",
    "ListAgents",
    "mcp__claude-code-remote__create_environment",
    "mcp__claude-code-remote__update_environment",
    "mcp__claude-code-remote__get_environment",
    "mcp__claude-code-remote__switch_environment",
    "mcp__claude-code-remote__add_repo",
    "mcp__claude-code-remote__list_computer_folders",
    "mcp__claude-code-remote__confirm_repository_trust",
    "mcp__claude-code-remote__report_preview_port",
    "mcp__claude-code-remote__register_repo_root",
    "mcp__claude-code-remote__watch_url",
    "mcp__claude-code-remote__unwatch_url",
    "mcp__claude-code-remote__set_session_tags",
    "mcp__claude-code-remote__set_session_title",
    "mcp__claude-code-remote__unsubscribe_pr_activity",
    "mcp__claude-code-remote__unarchive_session",
    "mcp__claude-code-remote__list_repos",
    "mcp__claude-code-remote__create_trigger",
    "mcp__claude-code-remote__fire_trigger",
  ],
};

/**
 * FIX-30 (V-24, R-36): spawn するセッションの permissions.deny を書く小さな python。
 * bypassPermissions でも deny は効く。マージ・強制 push・QT-BRANCH 以外への push のうち、
 * settings で表せるものを書く (base への push の拒否)。QT-BRANCH 以外への push 全般は
 * quartetto-worker の W-05 が tool.call で止める (R-36)。
 */
const SETTINGS_PY = [
  "import json, sys",
  // JSON の真偽値をそのまま python の文字列に埋め、json.loads で読む
  `LEAN = r'''${JSON.stringify(WORKER_LEAN_SETTINGS)}'''`,
  "path, branch, base = sys.argv[1], sys.argv[2], sys.argv[3]",
  'model = sys.argv[4] if len(sys.argv) > 4 else ""',
  // --plugin-dir で渡すときだけ、user スコープや同期で入った同じ mod を止めて二重に読み込ませない。
  // 置き場が無ければ止めない (入っている台ではそちらでガードが効く)
  'plugin_dir = len(sys.argv) > 5 and sys.argv[5] == "plugin-dir"',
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
  // 同期で入った古いプラグインの think ガード (G-04・G-05) に書き込みを拒まれないよう無効にする (FIX-48)
  // Conductor の mod は指示書が届く前の session.start で起こしと Console の待ち受けを始めてしまうので、Worker では読み込まない
  "lean = json.loads(LEAN)",
  'settings = {"permissions": {"deny": deny + lean["deny"]}, "enabledPlugins": {**lean["enabledPlugins"], "quartetto-conductor@synced": False, "quartetto-conductor@quartetto": False}}',
  "if plugin_dir:",
  '    settings["enabledPlugins"].update({"quartetto-worker@synced": False, "quartetto-worker@quartetto": False})',
  'for key in ("disableClaudeAiConnectors", "autoMemoryEnabled", "skillOverrides"):',
  "    settings[key] = lean[key]",
  // remote-control には --model が無いので、spawn するセッションのモデルは settings の model で渡す
  "if model:",
  '    settings["model"] = model',
  'json.dump(settings, open(path, "w"), ensure_ascii=False, indent=2)',
  'print("SETTINGS_WRITTEN")',
].join("\n");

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

/** lease の Mac でスクリプトを走らせ、標準出力を返す。終了コードが 0 でなければ投げる */
export async function runOnLeaseHost(
  caps: Caps,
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

/** 作業フォルダの絶対パス。start が記録していなければ Mac の $HOME から求める */
export async function leaseWorkdir(caps: Caps, lease: LeaseWithContext): Promise<string> {
  const recorded = lease.lease.external_ref?.workdir;
  if (typeof recorded === "string" && recorded) return recorded;
  return absWorkDir(lease, (await runOnLeaseHost(caps, lease, "printenv HOME")).trim());
}

/** 未 push の変更があれば、閉じずに作業フォルダをそのまま残す理由を返す (9.3) */
export async function unpushedWorkRefusal(
  caps: Caps,
  lease: LeaseWithContext,
): Promise<string | null> {
  const git = `git -C "${localPaths(lease).repoDir}"`;
  const check = await runOnLeaseHost(
    caps,
    lease,
    [
      `dirty=$(${git} status --porcelain 2>/dev/null | wc -l | tr -d " ")`,
      // remote が無いリポジトリはローカル管理なので、未 push のコミットとして数えない (FIX-36)
      `if [ -n "$(${git} remote)" ]; then unpushed=$(${git} rev-list --count HEAD --not --remotes 2>/dev/null || echo 0); else unpushed=0; fi`,
      `echo "dirty=$dirty unpushed=$unpushed"`,
    ].join("\n"),
  );
  const dirty = Number(check.match(/dirty=(\d+)/)?.[1] ?? 0);
  const unpushed = Number(check.match(/unpushed=(\d+)/)?.[1] ?? 0);
  if (dirty === 0 && unpushed === 0) return null;
  return `未 push の変更があるため、作業フォルダをそのまま残しました (未コミットの変更 ${dirty} 件、未 push のコミット ${unpushed} 件)。push してから閉じ直してください`;
}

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
    takesModel: true,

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
