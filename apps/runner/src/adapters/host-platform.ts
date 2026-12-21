// CLI の実行先の OS と、終了時に使う停止コマンド。
export const HOST_JOB_PREFIX = "io.quartetto.host-";
export type HostPlatform = "darwin" | "linux";

/** agent の config.platform。無い・知らない値は補わずに投げる */
export function hostPlatformOf(config: Record<string, unknown> | null | undefined): HostPlatform {
  const platform = config?.platform;
  if (platform === "darwin" || platform === "linux") return platform;
  throw new Error(
    `agent の config.platform が無いか知らない値 (${String(platform)})。"darwin" か "linux" を登録する`,
  );
}

export const GUI_RUN = `"$(command -v qt-gui-run || echo "$HOME/.local/bin/qt-gui-run")"`;
export const GUI_PATH = `--env "PATH=$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"`;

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
