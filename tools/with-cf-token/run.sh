#!/bin/sh
# Conductor は端末の無いシェルで動き鍵が環境に入らないので、渡されていなければ nix の秘密から読む
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -r /run/secrets/cloudflare_api_token ]; then
  CLOUDFLARE_API_TOKEN="$(cat /run/secrets/cloudflare_api_token)"
  export CLOUDFLARE_API_TOKEN
fi
exec "$@"
