#!/bin/sh
# nix-config を launchd の別の仕事として当てる (G-16)。Conductor の子で当てると、Conductor のエージェントを下ろした時点で当てる途中ごと殺される
set -eu

label=io.quartetto.qt-apply-nix
conductor=org.nixos.quartetto-conductor
uid=$(id -u)
log="$HOME/Library/Logs/qt-apply-nix.log"

if [ "${1:-}" = "--run" ]; then
  target=$2
  export PATH="/run/current-system/sw/bin:/nix/var/nix/profiles/default/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  cd "$HOME/nix-config"
  echo "$(date '+%F %T') 当て始め: .#$target ($(git rev-parse --short HEAD))"
  rc=0
  # root の ssh は人の ~/.ssh/config を持ち主違いで読めず git+ssh の入力を取れないので、人の権限で先に作る
  nix build --no-link ".#darwinConfigurations.$target.system" || rc=$?
  if [ "$rc" -eq 0 ]; then
    sudo -n /run/current-system/sw/bin/darwin-rebuild switch --flake ".#$target" || rc=$?
  fi
  # 当てが途中で落ちても Conductor が下りたままにならないよう、読み込まれていなければ読み込む
  if [ -f "$HOME/Library/LaunchAgents/$conductor.plist" ] && ! launchctl print "gui/$uid/$conductor" >/dev/null 2>&1; then
    launchctl bootstrap "gui/$uid" "$HOME/Library/LaunchAgents/$conductor.plist" || rc=$?
  fi
  echo "$(date '+%F %T') 当て終わり: rc=$rc"
  exit "$rc"
fi

target="${1:?flake の target (例: server) を渡す}"
# launchd の sh には書類フォルダを読む許しが無い台があるので、書類フォルダの外に写したものを流す
self="$HOME/.local/share/qt-apply-nix/apply-nix-config.sh"
mkdir -p "$(dirname "$self")"
cp "$0" "$self"
job="${TMPDIR:-/tmp}/$label.plist"
cat >"$job" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$self</string><string>--run</string><string>$target</string></array>
  <key>EnvironmentVariables</key><dict><key>HOME</key><string>$HOME</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
EOF
if launchctl print "gui/$uid/$label" 2>/dev/null | grep -q "state = running"; then
  echo "前の当てがまだ動いています。経過は $log" >&2
  exit 1
fi
launchctl bootout "gui/$uid/$label" 2>/dev/null || true
launchctl bootstrap "gui/$uid" "$job"
echo "当て始めました (.#$target)。経過は $log"
