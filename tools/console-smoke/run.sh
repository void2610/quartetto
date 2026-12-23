#!/usr/bin/env bash
# デプロイ後のスモーク。本番の Hub のデータで Console が読めるかを確かめる。Access は試験用の鍵で通す (console-shot と同じ仕組み)
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -r /run/secrets/cloudflare_api_token ]; then
  CLOUDFLARE_API_TOKEN=$(cat /run/secrets/cloudflare_api_token)
  export CLOUDFLARE_API_TOKEN
fi
keys=$(mktemp -d)
node "$root/tools/console-shot/mkjwt.mjs" "$keys"
cd "$root/apps/console"
# assets (public) が無ければ作る (deploy:console と同じく vite build が出す)
[ -d public ] || pnpm run build
# Hub は本番のものに remote でつなぐ。名前を変えて本番の Console と混ざらないようにする
# デプロイ直後に mod のスモークと人の手のスモークが重なっても互いを壊さないよう、設定・状態・ポートを実行ごとに分ける
conf="$PWD/wrangler.e2e.$$.toml"
port=$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
"${root}/quartetto" preview-config console > "$conf"
pid=""
cleanup() { [ -n "$pid" ] && kill -- "-$pid" 2>/dev/null; rm -rf "$conf" "$keys"; }
trap cleanup EXIT
# pnpm は Linux で SIGTERM を子へ渡さないので、別のプロセスグループで動かしてグループごと止める
set -m
pnpm exec wrangler dev -c "$conf" --port "$port" --persist-to "$keys/state" \
  --var "ACCESS_JWKS_JSON:$(cat "$keys/jwks.json")" \
  --var ACCESS_AUD:e2e-aud --var ACCESS_TEAM_DOMAIN:https://e2e.cloudflareaccess.com \
  </dev/null >"$keys/dev.log" 2>&1 &
pid=$!
set +m
for _ in $(seq 60); do curl -s -o /dev/null "http://localhost:$port/" && break; sleep 1; done
cd "$root"
set +e
pnpm exec tsx tools/console-smoke/smoke.ts "http://localhost:$port" "$keys/jwt.txt"
rc=$?
set -e
if [ "$rc" -ne 0 ]; then tail -20 "$keys/dev.log" >&2 || true; fi
exit "$rc"
