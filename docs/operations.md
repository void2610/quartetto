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
pnpm smoke:console       # デプロイ後のスモーク (下記)
```

`deploy:hub` と `deploy:console` は、通ると出した版 (作業コピーの HEAD) を `~/.local/share/quartetto/deployed.json` に書きます (`tools/record-deployed`)。Conductor の通知の「未デプロイ」はこの記録と origin/main を比べるので、Conductor 以外が mac01 でデプロイしても記録が残ります。終わったら `qt_event_add` で `hub.deployed` を記録します。

### デプロイ後のスモーク

デプロイしたら、本番の Console が読めるかをその場で確かめます (2026-11-30 に snapshot が D1 の「too many SQL variables」で 400 になり、Console が読めなくなった事故の対策)。

```sh
pnpm smoke:console
```

- `tools/console-shot` と同じ仕組みで、試験用の Access の鍵を作り、Console を `wrangler dev` で立てて Hub は本番に remote でつなぎます。Cloudflare のトークンは `/run/secrets/cloudflare_api_token` から読むため、実行できるのは mac01 だけです。
- 確かめるのは `/api/snapshot` が 200 で返ること、その中身の会話 (conversation) と判断待ち (agenda) が配列で届くこと、タスクの詳細 (1件) が 200 で読めることです。
- 全部 200 なら `SMOKE RESULT: OK` で終わります。落ちたら失敗した URL と応答の先頭200字を `SMOKE FAIL` の行に出して exit 1 になります。
- Conductor の mod は、デプロイのコマンドが通って `deployed.json` を書いた続きで自動でこのスモークを走らせます。落ちたら失敗した URL と応答の先頭200字を載せて Conductor を起こすので、その場合はまずその URL の応答を見てください。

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

- Console の伝言の配達: mod が Conductor の会話に入ったと確かめた時刻を Hub の `console_messages.delivered_at`（migration 0011、POST `/v1/console/messages/:id/delivered`）に記録し、渡し直しを諦めたら `delivery_failed_at` に記録する。Console の吹き出しは「送信済み → 受け取り（Hub）→ Conductor に届いた 時刻」を出し、3分たっても届かなければ「まだ Conductor に届いていません」、失敗が記録されていれば「届けられませんでした」を赤で出す。

## Conductor を起動し直す

起動し直しても、起動スクリプトが同じセッションにつなぎ直します (R-37)。

```sh
launchctl kickstart -k gui/501/org.nixos.quartetto-conductor
```

mod の版を上げるときは、nix-config を darwin-rebuild で当てます。
起動スクリプトは、入っている版と marketplace の HEAD が違えば入れ直してから起動します。

起動し直した後は、動いている作業が無くても mod が必ず Conductor を起こします。起動し直した後に確かめること・続けることは、起動し直す前に `~/.local/share/quartetto/after-restart.md` に書いておきます。mod は起こす知らせにその中身を添え、渡したら消します。起動の直後に作業コピーが読めないとき（claude の本体が入れ替わって書類フォルダの許可が外れたときなど）も、同じ知らせで伝えます。

## 人間の発言への返事を先にさせるガード

Conductor がターンの途中にいるとき、mod は Console の人間の発言をツールの結果の context に載せて渡し、その発言を未返事として控えます。

- 未返事の発言があるあいだ、Conductor のメインのループの `qt_console_reply` 以外のツールの呼び出しは、渡してから1回目は通し、2回目から止めます。渡した時点で並べて出していた呼び出しまで止めないためです。止めた理由の文には「人間の発言に先に返事をすること」と、未返事の発言の id と本文の頭を出します。
- `qt_console_reply` を呼ぶと控えは消えます。ターンが終わったときも、終わりの文が返事として記録されるので控えを消します。
- サブエージェント (`agentId` のある呼び出し) は止めません。
- 新しい発言を渡すと、そこから数え直します。

## Claude の使用量

- mod が見回りで5分ごとに、Claude Code の /usage と同じ API (`https://api.anthropic.com/api/oauth/usage`) からアカウント全体の 5時間・1週間の使用率を取り、Hub の pool `claude-subscription` の `usage` に書く。トークンは mac01 のキーチェーン (`Claude Code-credentials`) から読み、curl の標準入力で渡す。読めなければ `$.session.usage()` の値で代える。
- 境目は `packages/core/src/pure/usage.ts` の `USAGE_THRESHOLDS`。節約 (5時間 80% / 1週間 85%) では G-15 が Claude の executor への `qt_exec_start` を止め、新しい作業は Muse に渡す。上限の手前 (95% / 97%) では pool の `paused_until` を窓が戻る時刻にして Hub が新しい Claude の lease を断り、Conductor が動いている Claude の Worker を止める。
- 水準が変わったときだけ Conductor を起こす。前回の水準は Hub の `usage.level` に残るので、起動し直しても二度起こさない。Console はリソースの画面の「Claude の契約枠」のカードに出す。

## Mac の見回り

mod は 30 分おきに、使える claude-local の Mac (executor の `config.ssh_host`) を見回る。

- 閉じた lease の Worker の常駐 (`io.quartetto.qt-host-<lease>`) が残っていれば、止めて plist と設定を消す。
- `gh auth status` で GitHub の認証を確かめる。切れている Mac があれば、認証の生きている Mac (mac01 を優先) の `gh auth token` を `gh auth login --with-token --insecure-storage` へパイプで渡して入れ直す。ssh の非対話のシェルはキーチェーンを開けないことがあるため、受け側は hosts.yml に書く。トークンは出力に出ない。
- 入れ直せなかった (生きている Mac が無い) ときだけ Conductor を起こす。そのときは mac01 で `gh auth login` をやり直す必要がある。

## Conductor から画像を送る

Conductor は手元の画像 (png・jpg・webp) を Console の返事と判断のカードに付けられます。画像は Hub の `console_attachments` に返事・判断の持ち主付きで保存され、Console ではサムネイルが出て、押すと大きく開きます。1件に4枚まで、1枚は Hub の上限 (1.5MB) までで、大きい画像は mod が大きさだけを縮めてから送ります (中身は加工しません)。

- 返事に付ける: 返事の本文に1行で `[qt-image: /絶対パス/画像.png]` と書くか、Markdown の画像で絶対パスを指します。mod が印を読んで画像を Hub へ上げ、印は本文から除きます。直接送る場合は `qt_console_reply` に `text` と `image_paths` (絶対パスの配列) を渡します。
- 判断のカードに付ける: `qt_agenda_add` に `image_paths` (絶対パスの配列) を一緒に渡します。カードの本文と「このあと」の一覧の両方に画像が出ます。
- 読めないパスや対応外の形式は、その画像だけを落として返事・判断自体は送ります。道具の結果に `image_warnings` が付いたときは、その画像は届いていません。
