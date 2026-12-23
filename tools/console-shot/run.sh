#!/usr/bin/env bash
# 本番の Hub のデータで、ログイン後の Console を撮る。Access は試験用の鍵で通す
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
out=$(mkdir -p "${1:?撮った画像を置くフォルダを渡す}" && cd "$1" && pwd)
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -r /run/secrets/cloudflare_api_token ]; then
  CLOUDFLARE_API_TOKEN=$(cat /run/secrets/cloudflare_api_token)
  export CLOUDFLARE_API_TOKEN
fi
keys=$(mktemp -d)
node "$root/tools/console-shot/mkjwt.mjs" "$keys"
cd "$root/apps/console"
# public は前回のビルドの残りなので、撮る前にいまのソースで組み立て直す
pnpm build >/dev/null
# Hub は本番のものに remote でつなぐ。名前を変えて本番の Console と混ざらないようにする
"${root}/quartetto" preview-config console > "wrangler.e2e.$$.toml"
pid=""
cleanup() { [ -n "$pid" ] && kill -- "-$pid" 2>/dev/null; rm -rf "wrangler.e2e.$$.toml" "$keys"; }
trap cleanup EXIT
# pnpm は Linux で SIGTERM を子へ渡さないので、別のプロセスグループで動かしてグループごと止める
set -m
pnpm exec wrangler dev -c "wrangler.e2e.$$.toml" --port 8799 --persist-to "$keys/state" \
  --var "ACCESS_JWKS_JSON:$(cat "$keys/jwks.json")" \
  --var ACCESS_AUD:e2e-aud --var ACCESS_TEAM_DOMAIN:https://e2e.cloudflareaccess.com \
  </dev/null >"$keys/dev.log" 2>&1 &
pid=$!
set +m
for _ in $(seq 60); do curl -s -o /dev/null http://localhost:8799/ && break; sleep 1; done
node "$root/tools/console-shot/shot.mjs" "$keys/jwt.txt" "$out"
