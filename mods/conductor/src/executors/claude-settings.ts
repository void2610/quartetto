import type { LeaseWithContext } from "@quartetto/core/pure/executor";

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
