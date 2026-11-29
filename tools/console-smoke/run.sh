#!/usr/bin/env bash
# デプロイ後のスモーク。本番の Hub のデータで Console が読めるかを確かめる。Access は試験用の鍵で通す (console-shot と同じ仕組み)
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
export CLOUDFLARE_API_TOKEN="${CLOUDFLARE_API_TOKEN:-$(cat /run/secrets/cloudflare_api_token)}"
keys=$(mktemp -d)
node "$root/tools/console-shot/mkjwt.mjs" "$keys"
cd "$root/apps/console"
# assets (public) が無ければ作る (deploy:console と同じく vite build が出す)
[ -d public ] || pnpm run build
# Hub は本番のものに remote でつなぐ。名前を変えて本番の Console と混ざらないようにする
sed -e 's/^name = .*/name = "quartetto-console-e2e"/' -e '/^service = "quartetto-hub"/a\
remote = true' wrangler.toml > wrangler.e2e.toml
pid=""
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf wrangler.e2e.toml .wrangler "$keys"; }
trap cleanup EXIT
pnpm exec wrangler dev -c wrangler.e2e.toml --port 8801 \
  --var "ACCESS_JWKS_JSON:$(cat "$keys/jwks.json")" \
  --var ACCESS_AUD:e2e-aud --var ACCESS_TEAM_DOMAIN:https://e2e.cloudflareaccess.com \
  >"$keys/dev.log" 2>&1 &
pid=$!
for _ in $(seq 60); do curl -s -o /dev/null http://localhost:8801/ && break; sleep 1; done
cd "$root"
set +e
pnpm exec tsx tools/console-smoke/smoke.ts http://localhost:8801 "$keys/jwt.txt"
rc=$?
set -e
if [ "$rc" -ne 0 ]; then tail -20 "$keys/dev.log" >&2 || true; fi
exit "$rc"
