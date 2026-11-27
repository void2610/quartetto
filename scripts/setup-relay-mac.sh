#!/bin/bash
# quartetto SSH 中継の Mac 側の準備 (6.13, RL-08)。冪等: 何度流しても同じ状態になる。
#
# 使い方:
#   scripts/setup-relay-mac.sh --host m5 --hub-url https://<hub の URL> \
#       [--ca-pub <CA 公開鍵のパス>] [--token <エージェントのトークン>]
# 環境変数でも渡せる: QT_RELAY_HOST / QT_HUB_URL / QT_CA_PUB / RELAY_AGENT_TOKEN
#
# 行うこと:
#   (1) リモートログインの有効化 (sudo)
#   (2) CA の公開鍵を /etc/ssh/quartetto_ca.pub に置く (sudo)
#   (3) /etc/ssh/sshd_config.d/quartetto.conf に TrustedUserCAKeys を書く (sudo)
#   (4) エージェントのトークンをキーチェーン (dev.void2610.quartetto.relay-agent) に入れる
#   (5) relay-agent をビルドし、launchd の plist を置いて読み込む
set -euo pipefail

HOST_NAME="${QT_RELAY_HOST:-}"
HUB_URL="${QT_HUB_URL:-}"
CA_PUB="${QT_CA_PUB:-}"
TOKEN="${RELAY_AGENT_TOKEN:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST_NAME="$2"; shift 2 ;;
    --hub-url) HUB_URL="$2"; shift 2 ;;
    --ca-pub) CA_PUB="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$HOST_NAME" ] || [ -z "$HUB_URL" ]; then
  echo "usage: $0 --host <m1|m5> --hub-url <https://...> [--ca-pub <path>] [--token <token>]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
KEYCHAIN_SERVICE="dev.void2610.quartetto.relay-agent"
PLIST_LABEL="dev.void2610.quartetto.relay-agent"
PLIST_PATH="$HOME/Library/LaunchAgents/$PLIST_LABEL.plist"

# CA 公開鍵の既定の探し場所 (12.1: 人間が自分の Mac で ssh-keygen で作った鍵の .pub)
if [ -z "$CA_PUB" ]; then
  for candidate in "$HOME/quartetto_ca.pub" "$HOME/.ssh/quartetto_ca.pub"; do
    if [ -f "$candidate" ]; then CA_PUB="$candidate"; break; fi
  done
fi
if [ -z "$CA_PUB" ] || [ ! -f "$CA_PUB" ]; then
  echo "CA の公開鍵が見つかりません。--ca-pub でパスを指定してください" >&2
  echo "(CA は ssh-keygen -t ed25519 で作り、秘密鍵は Hub のシークレット SSH_CA_PRIVATE_KEY に登録します)" >&2
  exit 1
fi

echo "== (1) リモートログイン (sudo)"
if sudo systemsetup -getremotelogin 2>/dev/null | grep -qi "On"; then
  echo "   有効です"
else
  # ターミナルにフルディスクアクセスが無いと失敗する。その場合は案内を出して止まる
  if ! sudo systemsetup -setremotelogin on; then
    echo "   有効化に失敗しました。システム設定 > 一般 > 共有 > リモートログイン を手で有効にしてください" >&2
    exit 1
  fi
  echo "   有効にしました"
fi

echo "== (2) CA の公開鍵を /etc/ssh/quartetto_ca.pub へ (sudo)"
if [ -f /etc/ssh/quartetto_ca.pub ] && cmp -s "$CA_PUB" /etc/ssh/quartetto_ca.pub; then
  echo "   配置済みです"
else
  sudo install -m 644 -o root -g wheel "$CA_PUB" /etc/ssh/quartetto_ca.pub
  echo "   配置しました"
fi

echo "== (3) TrustedUserCAKeys を /etc/ssh/sshd_config.d/quartetto.conf へ (sudo)"
sudo mkdir -p /etc/ssh/sshd_config.d
TMP_CONF="$(mktemp)"
printf 'TrustedUserCAKeys /etc/ssh/quartetto_ca.pub\n' > "$TMP_CONF"
if [ -f /etc/ssh/sshd_config.d/quartetto.conf ] && cmp -s "$TMP_CONF" /etc/ssh/sshd_config.d/quartetto.conf; then
  echo "   設定済みです"
else
  sudo install -m 644 -o root -g wheel "$TMP_CONF" /etc/ssh/sshd_config.d/quartetto.conf
  echo "   設定しました"
fi
rm -f "$TMP_CONF"
if ! grep -q "sshd_config.d" /etc/ssh/sshd_config 2>/dev/null; then
  echo "   注意: /etc/ssh/sshd_config に sshd_config.d の Include が無いため、上記が効かない可能性があります" >&2
fi

echo "== (4) エージェントのトークンをキーチェーンへ"
if [ -z "$TOKEN" ]; then
  if security find-generic-password -s "$KEYCHAIN_SERVICE" >/dev/null 2>&1; then
    echo "   登録済みです"
  else
    read -r -s -p "   エージェントのトークンを入力してください: " TOKEN
    echo
  fi
fi
if [ -n "$TOKEN" ]; then
  # -U: 既にあれば更新する (冪等)
  security add-generic-password -a "$USER" -s "$KEYCHAIN_SERVICE" -w "$TOKEN" -U >/dev/null
  echo "   登録しました"
fi

echo "== (5) relay-agent のビルドと launchd への読み込み"
if [ ! -f "$REPO_ROOT/tools/relay-agent/dist/cli.js" ]; then
  (cd "$REPO_ROOT" && pnpm --filter @quartetto/relay-agent build)
  echo "   ビルドしました"
fi
if [ -x "$HOME/.local/node24/bin/node" ]; then
  NODE_BIN="$HOME/.local/node24/bin/node"
else
  NODE_BIN="$(command -v node)"
fi
mkdir -p "$HOME/Library/LaunchAgents"
sed \
  -e "s|/Users/REPLACE_ME/.local/node24/bin/node|$NODE_BIN|g" \
  -e "s|/Users/REPLACE_ME/Documents/GitHub/quartetto|$REPO_ROOT|g" \
  -e "s|https://REPLACE_ME|$HUB_URL|g" \
  "$REPO_ROOT/tools/relay-agent/launchd/$PLIST_LABEL.plist" \
  | sed -e "/<key>QT_RELAY_HOST<\/key>/{n;s|<string>REPLACE_ME</string>|<string>$HOST_NAME</string>|;}" \
  > "$PLIST_PATH"
echo "   plist を $PLIST_PATH に置きました"
launchctl bootout "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
launchctl kickstart -k "gui/$(id -u)/$PLIST_LABEL" 2>/dev/null || true
echo "   読み込みました"

echo "完了: host=$HOST_NAME hub=$HUB_URL"
