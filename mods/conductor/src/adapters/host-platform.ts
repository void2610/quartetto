// claude-local の Worker を常駐させる仕組みの OS ごとの違い。Mac は launchd の GUI セッション、Linux (Windows の台の WSL) は systemd --user
export const HOST_JOB_PREFIX = "io.quartetto.host-";
export type HostPlatform = "darwin" | "linux";

/** agent の config.platform (claude-local の登録で必須)。無い・知らない値は補わずに投げる */
export function hostPlatformOf(config: Record<string, unknown> | null | undefined): HostPlatform {
  const platform = config?.platform;
  if (platform === "darwin" || platform === "linux") return platform;
  throw new Error(
    `agent の config.platform が無いか知らない値 (${String(platform)})。"darwin" か "linux" を登録する`,
  );
}

/** nix-config の claude-code-fixed-path.nix が Homebrew の claude を写す先 ($HOME から) */
export const FIXED_CLAUDE = ".local/libexec/claude-code/claude";

export const GUI_RUN = `"$(command -v qt-gui-run || echo "$HOME/.local/bin/qt-gui-run")"`;
export const GUI_PATH = `--env "PATH=$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"`;

export interface ResidentStart {
  label: string;
  workdir: string;
  stdout: string;
  stderr: string;
  home: string;
  /** claude の後ろに付ける引数 (シェルにそのまま埋め込む。単一引用符を含めない) */
  claudeArgs: string;
}

/** remote-control を常駐として登録して起動する1行 */
export function residentStartShell(platform: HostPlatform, o: ResidentStart): string {
  if (platform === "linux") {
    // ssh の非対話のシェルの PATH が NixOS の profile を含むので、それを常駐へ渡す
    return [
      "systemd-run --user --quiet --collect",
      `--unit="${o.label}"`,
      `--working-directory="${o.workdir}"`,
      '--setenv=PATH="$PATH"',
      `/bin/sh -c 'exec claude ${o.claudeArgs} >>"${o.stdout}" 2>>"${o.stderr}"'`,
    ].join(" ");
  }
  // FIX-27: 常駐ホストは起動した側 (アダプターの close) が終了まで責任を持つため --keep で登録と起動だけを行う
  // 書類フォルダの許可は実行パスに付くので、nix-config が版の番号を含まない場所へ写した claude を優先する
  const claude = `"$([ -x "$HOME/${FIXED_CLAUDE}" ] && echo "$HOME/${FIXED_CLAUDE}" || command -v claude || echo /opt/homebrew/bin/claude)"`;
  return [
    `${GUI_RUN} --keep`,
    `--label "${o.label}"`,
    `--workdir "${o.workdir}"`,
    `--stdout "${o.stdout}"`,
    `--stderr "${o.stderr}"`,
    GUI_PATH,
    `-- ${claude} ${o.claudeArgs}`,
  ].join(" ");
}

/** 常駐を止めて登録を消す行。止まっていても失敗しない */
export function residentStopShell(platform: HostPlatform, label: string): string[] {
  if (platform === "linux") {
    return [
      `systemctl --user stop "${label}.service" 2>/dev/null || true`,
      `systemctl --user reset-failed "${label}.service" 2>/dev/null || true`,
    ];
  }
  return [
    `/bin/launchctl bootout "gui/$(id -u)/${label}" 2>/dev/null || true`,
    `rm -f "$HOME/Library/LaunchAgents/${label}.plist"`,
  ];
}

/** 登録されている常駐の名前を1行に1つ出す (Mac は <label>.plist、Linux は <label>.service) */
export function residentListShell(platform: HostPlatform, prefix: string): string {
  if (platform === "linux") {
    return `systemctl --user list-units --all --plain --no-legend --type=service '${prefix}*' 2>/dev/null | awk '{print $1}' || true`;
  }
  return `ls "$HOME/Library/LaunchAgents/" 2>/dev/null | grep '^${prefix}' || true`;
}

/** 常駐の登録先のフォルダを作る行 (Linux は systemd が持つので要らない) */
export function residentDirsShell(platform: HostPlatform): string[] {
  return platform === "linux" ? [] : ['"$HOME/Library/LaunchAgents"'];
}
