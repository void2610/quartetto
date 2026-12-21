#!/bin/sh
# 非対話シェルからのデプロイにも使えるよう、指定されたファイルから鍵を読み込む。
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -r /run/secrets/cloudflare_api_token ]; then
  CLOUDFLARE_API_TOKEN="$(cat /run/secrets/cloudflare_api_token)"
  export CLOUDFLARE_API_TOKEN
fi
exec "$@"
