# mac01 での運用の手順

常駐の Conductor (mac01) が、Hub と Console を出し、道具を保つための手順です。
状態 (タスク・lease・判断待ち) は Hub が正本なので、ここには書きません。

## デプロイ

Node 24 を PATH に足してから行います (mac01 の既定の node は v22)。

```sh
export PATH="$(nix build --no-link --print-out-paths nixpkgs#nodejs_24)/bin:$PATH"
export CLOUDFLARE_API_TOKEN="$(cat /run/secrets/cloudflare_api_token)"
pnpm verify
pnpm run deploy:hub      # D1 のマイグレーションがあれば先に当てる
pnpm run deploy:console
```

終わったら `qt_event_add` で `hub.deployed` を記録します。

## Hub を直接呼ぶ

`qt_*` に無い読み取りは、mac01 の中継のトークンで Hub を呼びます。

```sh
curl -s -H "Authorization: Bearer $(cat /run/secrets/quartetto_relay_token_mac01)" \
  https://quartetto-hub.example.workers.dev/v1/console/conversation
```

## qt-muse を作り直す

`~/.local/bin/qt-muse` は `tools/qt-muse/dist/cli.js` を指します。
`tools/qt-muse` に変更が入ったら、作り直すまで Muse の判定は古いままです。

```sh
cd tools/qt-muse && pnpm run build
```

## Console をログイン後の画面で撮る

本番の Hub のデータで、ログイン後の Console をスマホとデスクトップの幅で撮ります。
Access は試験用の鍵で通し、撮り終えると一時の設定と鍵を消します。

```sh
tools/console-shot/run.sh <画像を置くフォルダ>
```

## Conductor を起動し直す

起動し直しても、起動スクリプトが同じセッションにつなぎ直します (R-37)。

```sh
launchctl kickstart -k gui/501/org.nixos.quartetto-conductor
```

mod の版を上げるときは、nix-config を darwin-rebuild で当てます。
起動スクリプトは、入っている版と marketplace の HEAD が違えば入れ直してから起動します。

## Claude の使用量

- mod が見回りで5分ごとに、Claude Code の /usage と同じ API (`https://api.anthropic.com/api/oauth/usage`) からアカウント全体の 5時間・1週間の使用率を取り、Hub の pool `claude-subscription` の `usage` に書く。トークンは mac01 のキーチェーン (`Claude Code-credentials`) から読み、curl の標準入力で渡す。読めなければ `$.session.usage()` の値で代える。
- 境目は `packages/core/src/pure/usage.ts` の `USAGE_THRESHOLDS`。節約 (5時間 80% / 1週間 85%) では G-15 が Claude の executor への `qt_exec_start` を止め、新しい作業は Muse に渡す。上限の手前 (95% / 97%) では pool の `paused_until` を窓が戻る時刻にして Hub が新しい Claude の lease を断り、Conductor が動いている Claude の Worker を止める。
- 水準が変わったときだけ Conductor を起こす。前回の水準は Hub の `usage.level` に残るので、起動し直しても二度起こさない。Console はリソースの画面の「Claude の契約枠」のカードに出す。
