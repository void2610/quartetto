#!/usr/bin/env bash
# 本番の Hub に入れないときに、試験用の snapshot で作業パネルを撮る
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(mkdir -p "${1:?撮った画像を置くフォルダを渡す}" && cd "$1" && pwd)
port=8798
(cd "$root/apps/console" && pnpm build >/dev/null)
tmp=$(mktemp -d)
echo dummy >"$tmp/jwt.txt"
node "$root/tools/console-shot/fixture.mjs" "$root/apps/console/public" "$port" &
pid=$!
trap 'kill "$pid" 2>/dev/null; rm -rf "$tmp"' EXIT
for _ in $(seq 30); do curl -s -o /dev/null "http://localhost:$port/" && break; sleep 1; done
QT_SHOT_BASE="http://localhost:$port" QT_SHOT_ONLY=panel node "$root/tools/console-shot/shot.mjs" "$tmp/jwt.txt" "$out"
