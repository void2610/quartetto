# Conductor の稼働ホストでの運用の手順

常駐の Conductor (Conductor の稼働ホスト) が、Hub と Console を出し、道具を保つための手順です。
状態 (タスク・lease・判断待ち) は Hub が正本なので、ここには書きません。
ホスト名は Hub のホスト ID（qt_candidates や起動通知に表示される名前）で書き、この文書では「Conductor の稼働ホスト」「Runner の Mac」「Windows ホスト」と呼ぶ。

## デプロイ

Node 24 を PATH に足してから行います (Conductor の稼働ホストの既定の node は v22)。

```sh
export PATH="$(nix build --no-link --print-out-paths nixpkgs#nodejs_24)/bin:$PATH"
pnpm verify
pnpm run deploy:hub      # D1 のマイグレーションがあれば先に当てる
pnpm run deploy:console
pnpm smoke:console       # デプロイ後のスモーク (下記)
```

`deploy:hub` と `deploy:console` は、`CLOUDFLARE_API_TOKEN` が環境に無ければ `/run/secrets/cloudflare_api_token` から読みます (`tools/with-cf-token`)。通ると出した版 (作業コピーの HEAD) を `~/.local/share/quartetto/deployed.json` に書きます (`tools/record-deployed`)。Conductor の通知の「未デプロイ」はこの記録と origin/main を比べるので、Conductor 以外が Conductor の稼働ホストでデプロイしても記録が残ります。mod はデプロイのコマンドが通った続きで、手元の記録と Hub のデプロイの記録（`POST /v1/deploys`）を突き合わせて同期し、デプロイ待ちのタスクを完了にします（docs/design/task-state.md 2.3）。Conductor 以外がデプロイした分も、見回りの同期が手元の記録から拾います。終わったら `qt_event_add` で `hub.deployed` を記録します。

### デプロイ後のスモーク

デプロイしたら、本番の Console が読めるかをその場で確かめます (2026-11-30 に snapshot が D1 の「too many SQL variables」で 400 になり、Console が読めなくなった事故の対策)。

```sh
pnpm smoke:console
```

- `tools/console-shot` と同じ仕組みで、試験用の Access の鍵を作り、Console を `wrangler dev` で立てて Hub は本番に remote でつなぎます。Cloudflare のトークンは `/run/secrets/cloudflare_api_token` から読むため、実行できるのは Conductor の稼働ホストと、Windows ホストです。
- 確かめるのは `/api/snapshot` が 200 で返ること、その中身の会話 (conversation) と判断待ち (agenda) が配列で届くこと、タスクの詳細 (1件) が 200 で読めることです。
- 全部 200 なら `SMOKE RESULT: OK` で終わります。落ちたら失敗した URL と応答の先頭200字を `SMOKE FAIL` の行に出して exit 1 になります。
- Conductor の mod は、デプロイのコマンドが通って `deployed.json` を書いた続きで自動でこのスモークを走らせます。落ちたら失敗した URL と応答の先頭200字を載せて Conductor を起こすので、その場合はまずその URL の応答を見てください。

## Conductor を起こした回数

- 作り直しの前後は、Conductor の会話に入った `[qt-wake]` の数を日ごとに数えて比べる（前後で同じ数え方になる。作り直し後は `~/.local/share/quartetto/wake.log` の `route: "submit"` の行と一致する）: `jq -r 'select(.type=="user") | select((.message.content | if type=="string" then . else (map(.text? // "") | join("")) end) | startswith("[qt-wake]")) | .timestamp[0:10]' ~/.claude/projects/*quartetto*/*.jsonl | sort | uniq -c`

## Hub の読み取り行数を手元で測る

D1 の無料枠は読み取り 500万行/日です。本番の D1 には重い問い合わせを投げず、手元の D1 に本番に近い件数（`apps/hub/test/read-cost-seed.ts`）を入れて、問い合わせごとの `rows_read` と実行計画を書き出します。

```sh
cd apps/hub && READ_COST_OUT=/tmp/read-cost npx vitest run test/read-cost-profile.test.ts
# /tmp/read-cost/report.json に呼び出しごとの合計と、文ごとの rows_read・EXPLAIN QUERY PLAN が出る
```

snapshot 1回の読み取り行数の上限は `apps/hub/test/read-cost.test.ts` が普段のテストで確かめます。

## Hub を直接呼ぶ

`qt_*` に無い読み取りには、その端末の Hub 用の鍵を使います。[共通設定](design/connections.md) で登録した標準の保存先を使う例です。

```sh
qt-connection check hub
printf 'Authorization: Bearer %s\n' "$(cat "$HOME/.config/quartetto/keys/hub")" |
  curl -fsS -H @- https://quartetto-hub.example.workers.dev/v1/console/conversation
```

## Hub への登録

Hub は動きを変える値を補わない。登録の項目と、エージェントの kind ごとの config の鍵はすべて必須で、欠けた書き込みは 400 (`validation_failed`、メッセージと `details` に欠けた項目の名前) で断られる。「無し」は `null` や `[]` で明示する。項目の一覧は [docs/design/registration.md](design/registration.md)。

main に直接コミットするリポジトリは `config.branch_policy` を `{"mode": "direct", "base": "main"}` に、PR で入れるリポジトリは `{"mode": "pr", "base": "<既定のブランチ>"}` にして登録する。

```sh
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  "$HUB/v1/projects/quartetto" -d '{"name":"Quartetto","repo":"sample-team/quartetto","status":"active",
  "config":{"branch_policy":{"mode":"direct","base":"main"},"default_requires":[]}}'
```

## qt-muse の起動と作り直し

`~/.local/bin/qt-muse` は `tools/qt-muse/bin/qt-muse.mjs` を指します。
`dist/cli.js` は `packages/core` の報告の検証も束ねているため、起動のたびに `tools/qt-muse/src` と `packages/core/src` の更新時刻を `dist/cli.js` と比べ、新しいものがあれば作り直してから動かします（作り直しは数十ミリ秒）。手で作り直す手順はありません。

リンクを張るときは次のとおりです。

```sh
ln -sfn "$PWD/tools/qt-muse/bin/qt-muse.mjs" ~/.local/bin/qt-muse
```

## Muse を Mac に入れる鍵

Muse の VM は、Conductor と同じく Hub が出す1時間の SSH 証明書と Hub の中継で Conductor の稼働ホスト・Runner の Mac に入ります。
使うのは Muse 専用の鍵 (範囲つきトークン) だけです。D1 にはハッシュだけを置き、平文は発行の応答に1度だけ出ます。

この鍵で通るのは次だけで、ほかの `/v1` はすべて 403 です。

- `POST /v1/ssh/cert` (host は鍵に許したものだけ)
- 中継の `open`・`up`・`down`・`close`・`status` (同じ host だけ)
- `GET /v1/muse/hosts` (許した host のユーザーとホスト鍵)
- `GET /v1/muse/tool` (道具 `qt-muse-ssh` の1ファイル。Hub の URL を焼き込んで返す)

### 発行と取り消し

管理用の `HUB_TOKEN` を保存した本人だけが読めるファイルを `QT_ADMIN_TOKEN_FILE` に指定し、管理端末で呼びます。端末の `hub` 鍵には発行や失効の権限がありません。

```sh
quartetto_admin_request() {
  printf 'Authorization: Bearer %s\n' "$(cat "${QT_ADMIN_TOKEN_FILE:?}")" | curl -fsS -H @- "$@"
}
HUB=https://quartetto-hub.example.workers.dev
# 発行。name と hosts は必須。応答の key が平文で、ここでしか見られない
quartetto_admin_request -X POST -H "Content-Type: application/json" \
  "$HUB/v1/muse-keys" -d '{"name":"muse","hosts":["host-a","host-b"]}'
# 一覧 (平文とハッシュは出ない)
quartetto_admin_request "$HUB/v1/muse-keys"
# 入れる host の置き換え。鍵の平文は変わらないので、Muse の秘密の設定は貼り替えない
quartetto_admin_request -X POST -H "Content-Type: application/json" \
  "$HUB/v1/muse-keys/<id>/hosts" -d '{"hosts":["<Mac の名前>","<Windows のホスト ID>"]}'
# 取り消し。以後その鍵は 401
quartetto_admin_request -X POST "$HUB/v1/muse-keys/<id>/revoke"
```

host は中継名で書きます。ホストの `ssh_host` が `ssh://ユーザー@ホスト:ポート` の形なら、そのホストの部分です。

### 人間が Muse の秘密の設定に貼る

鍵を Muse の会話の文に書かないため、人間が1回だけ Muse の秘密を入れる設定に貼ります。

1. 管理端末で発行した鍵 (`qtm_` で始まる文字列) を受け取る。
2. Muse の秘密 (環境変数) の設定を開き、名前を `QT_MUSE_KEY`、値をその鍵にして保存する。
3. muse のエージェントの `config.mac_access` に、入ってよい範囲 (例: `Conductor の稼働ホスト・Runner の Mac に入って Unity を使う`) を書く。許さないときは `null` を書く (鍵は必須)。Conductor の指示書に、道具の取り方と入り方が自動で入る。

### Muse の VM での使い方

```sh
curl -fsSL -H "Authorization: Bearer $QT_MUSE_KEY" \
  https://quartetto-hub.example.workers.dev/v1/muse/tool -o ~/qt-muse-ssh.cjs
node ~/qt-muse-ssh.cjs ssh <host> hostname
```

- 道具は `~/.ssh/quartetto/` に専用の鍵 (`muse_ed25519`)・host ごとの証明書・`config`・`muse_known_hosts` を書き、`ssh -F ~/.ssh/quartetto/config` で入ります。既存の `~/.ssh/config`・鍵・ssh-agent・known_hosts は使いません。
- 証明書の期限まで10分を切ると取り直します。発行は Hub 全体で1分に5回までです。
- ssh を直接使うときは `node ~/qt-muse-ssh.cjs setup <host>` の後に `ssh -F ~/.ssh/quartetto/config <host>` で入ります。
- 頼るのは node (18 以上)・ssh・ssh-keygen だけです。道具は `tools/qt-relay/src/muse-cli.ts` から `pnpm build:mods` が `apps/hub/src/generated/muse-tool.ts` へ束ね、Hub のデプロイで配る版が変わります。

### 道具が無いとき

- node が無い: 管理者権限なしで、公式の配布物を展開して使います。

  ```sh
  curl -fsSL https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-x64.tar.xz | tar -xJ -C ~
  ~/node-v24.11.1-linux-x64/bin/node ~/qt-muse-ssh.cjs ssh <host> hostname
  ```

  arm の VM では `linux-arm64`、macOS では `darwin-arm64` の配布物に替えます。
- ssh・ssh-keygen が無い: OpenSSH のクライアントを入れます (Debian 系は `apt-get install -y openssh-client`、Alpine は `apk add openssh-client`)。入れられなければ、Muse は試したコマンドと出力を貼って needs_input で止まります。
- 中継は HTTPS だけで通るため、VM から Hub の URL に届けば Tailscale もポートの開放も要りません。

## Console をログイン後の画面で撮る

本番の Hub のデータで、ログイン後の Console をスマホとデスクトップの幅で撮ります。
Access は試験用の鍵で通し、撮り終えると一時の設定と鍵を消します。

```sh
tools/console-shot/run.sh <画像を置くフォルダ>
```

- Console の伝言の配達: mod が Conductor の会話に入ったと確かめた時刻を Hub の `console_messages.delivered_at`（migration 0011、POST `/v1/console/messages/:id/delivered`）に記録し、渡し直しを諦めたら `delivery_failed_at` に記録する。Console の吹き出しは「送信済み → 受け取り（Hub）→ Conductor に届いた 時刻」を出し、3分たっても届かなければ「まだ Conductor に届いていません」、失敗が記録されていれば「届けられませんでした」を赤で出す。

## Console のログインがすぐ切れるとき

確かめた事実 (2026-12-02、curl):

- Access のアプリ quartetto-console の session_duration は 730h (Cloudflare で設定できる最長)。アプリ側の期限は十分に長い。
- 未ログインで `/` も `/api/snapshot` も、Worker ではなく Cloudflare の edge が `302` でログイン画面 (`example.cloudflareaccess.com/cdn-cgi/access/login/...`) へ飛ばす。Worker の 403 (`access.ts`) に届く前に応答される。
- 画面の `fetch` はこの 302 を自動で追い、別オリジンのログイン画面で CORS により失敗する。`/api/wait` の待ち受けは 5 秒ごとに失敗を繰り返すだけで、画面は止まったまま。ブラウザがログインを取り直す機会が無く、人間にはログアウトされたように見えていた。

直し: `apps/console/src/session.ts` の `apiFetch` が `redirect: "manual"` で API を呼び、`opaqueredirect` / 401 / 403 を期限切れとみなしてページを読み直す。IdP のセッションが生きていれば静かにログインが済み、切れていれば一度だけログイン画面になる。読み直しは 60 秒に 1 回まで (ログインが済まないときの無限ループ防止)。

確かめられなかったもの: 組織のセッション設定 (`/accounts/{id}/access/organizations` の global session timeout)。Runner の Mac に Cloudflare のトークンが無く、Conductor の稼働ホストのトークンも組織設定の読み取り権限が無かった。人間がダッシュボードの Zero Trust → Settings → Authentication → Global session timeout で、「No timeout」か最長になっているかを見る。設定は変えていない。

## Conductor を起動し直す

起動し直しても、起動スクリプトが同じセッションにつなぎ直します (R-37)。
Conductor が自分を起動し直すときは、ターンの途中で自分のジョブを kickstart しません。次の順に行います。

1. 下の「起動し直す前の確かめ」を済ませる。
2. `qt_conductor_restart_request` で予約する（`reason` に理由を書く）。予約の時点では何も止まりません。
3. ターンを終える。
4. 見張り（quartetto-conductor-watch）が毎分の見回りで、予約の後にターンが終わったことを見て、1分以内に起動し直します。

予約はもう一度呼ぶと上書きされ、`cancel: true` で取り消せます。予約から24時間たつと期限切れになり、見張りは起動し直さずに予約を消して知らせます。必要なら予約し直します。

次の kickstart は人間の手・救済用です。Conductor は自分のターンの中で実行しません（G-16 が止めます）。

```sh
launchctl kickstart -k gui/501/org.nixos.quartetto-conductor
```

mod の版を上げるときは、nix-config を当てます。Conductor からは `scripts/apply-nix-config.sh <flake の target>`（Conductor の稼働ホストは `server`）で当てます。
Conductor の子として `darwin-rebuild switch` を流すと、当てる途中で Conductor のエージェントが下ろされ、親ごと殺されます。当てが止まってエージェントが下りたまま戻らないので、G-16 が止めます。
この道具は launchd の別の仕事として、次の順に流します。経過は `~/Library/Logs/qt-apply-nix.log` に出ます。

1. 人の権限で先に作る（root の ssh は人の `~/.ssh/config` を持ち主違いで読めず、git+ssh の入力を取れないため）。
2. `sudo darwin-rebuild switch` で当てる。
3. 最後に、Conductor のエージェントが読み込まれていなければ読み込む。

Conductor は当てる途中で起動し直すので、先に下の「起動し直す前の確かめ」を済ませ、`scripts/apply-nix-config.sh` の起動をそのターンの最後の手にしてターンを終えます。起動した後に作業を続けると、当ての途中でターンが殺されます。

claude を新しいパスから初めて動かす当て（Conductor や Worker の起動先を変えるもの）は、人間がその Mac の前に居る時間にだけ行います。新しいパスの claude が初めて書類フォルダに触れると、画面に許可の確認が出て、押されるまで Conductor の本体が立ちません。止まっているかは `/usr/bin/log show --predicate 'subsystem == "com.apple.TCC" AND eventMessage CONTAINS "AUTHREQ_PROMPTING"'` で確かめられます。

起動スクリプトは、入っている版と marketplace の HEAD が違えば入れ直してから起動します。

起動し直した後は、動いている作業が無くても mod が必ず Conductor を起こします。`after-restart.md` は廃止しました (conductor-memory 3.2)。起動し直す前に残すことは、期限つきの agenda (followup) とその日の journal でまかないます。mod の起こす知らせ (resumeLines) は Hub から summary・動いている lease・期限の来た agenda・記憶の索引・未処理の依頼・直近の成果物を取り直して渡します。起動の直後に作業コピーが読めないとき（claude の本体が入れ替わって書類フォルダの許可が外れたときなど）も、同じ知らせで伝えます。

起動し直す前の確かめ (conductor-memory 6節):

- 未了の約束が agenda かタスクにあること (未処理の依頼が summary の `unprocessed_instructions` で数えられること)
- その日の journal が `qt_journal_put` で書いてあること
- Hub にまだ書いていない決定・約束・教訓があれば、先に `qt_memory_add` で書くこと

## Conductor の起動と終了（Console から）

起動と終了は、Conductor と別の launchd の仕事である中継エージェントが行います。Conductor は自分を落とせないので（G-16）、見張りごと下りていても Console から戻せます。頼む先は、Hub の agents のうち kind が conductor のものの `config.relay_host` です。

- 終了：`POST /v1/console/conductor/power` に `{"action":"stop"}`（Console の終了ボタンと同じ）。Hub は `conductor_state.stopped_by_human_at` に時刻を付けてから、中継エージェントに頼みます。中継エージェントは見張り 2 つ（`-watch`・`-claude-watch`）を先に、本体を最後に `launchctl bootout` します。動いている Worker はそのまま動きます。
- 起動：同じ口に `{"action":"start"}`（Console の起動ボタン）。Hub は終了中の印を外し、中継エージェントは下りている本体・見張り 2 つを `launchctl bootstrap` で読み込み直します。本体が読み込まれたまま止まっていたら `kickstart -k` で起動し直します。
- 発言での起こし直し：人間が Console に書いたとき、heartbeat が 5 分以上止まっていて、人間が終了していなければ、Hub が中継エージェントに起こし直しを頼みます（使用量の上限で止まっている間と、頼んでから 10 分の間は頼みません）。
- どちらも nix-config を当てている最中（`io.quartetto.qt-apply-nix` が動いている間）は何もしません。結果は Console の返事に出ます。中継の口を直接叩くときは `POST /v1/relay/<host>/revive`・`/stop` です。
- 終了の後に Conductor が動き出したら（人間が手で起こしたときなど）、終了の 2 分より後の heartbeat で終了中の印は外れます。

Conductor は自分のエージェント（本体・見張り・中継エージェント）を下ろしません。G-16 は、quartetto のエージェントを下ろす launchctl、本体への kickstart、ラベルを変数で渡す下ろし・kickstart、その中身を持つスクリプトを書くことを止めます。人間に「止めろ」と言われても、指された手出しだけを止めます。終了は人間が Console のボタンで行います。

## Conductor の文脈を縮める

Conductor のセッションは変えず、同じセッションのまま会話を縮めます（mod が `$.session.compact` を呼ぶ。`/compact` と同じ処理）。`claude remote-control` のような headless のセッションでは `$.session.compact` が「not available in a headless」で断られるので、代わりに `$.command.run` で `/compact` と圧縮の指示を走らせて縮めます（`$.prompt.submit` は `/` で始まる文を断ります）。走らせたものが走り終わるまで（最大10分）二重には走らせず、`command.run` も断られたらお知らせを1回出します。

- メインのループのターンが終わるたびに、直近の応答が読んだ入力（input・cache の書き込み・cache の読み込みの合計）を見て、15万トークンを超えていれば縮めます。ターンの終わりの直後はまだターンの中として断られることがあるので、3秒おきに5回までやり直します。
- 縮めるときは要約に「## 後でやること」の箇条書きを最後に書かせます。縮めている間は起こす文を送りません。
- 縮めた後（mod が走らせた `/compact` でも、エンジンの自動の圧縮でも。`session.compact` のフックがメインのループの結果を受けて）は「文脈の圧縮」の節を持つ起こす文をすぐ送ります。中身は、縮める前後のトークン数、要約の「後でやること」、動いている lease、期限の来た agenda、記憶の索引、未処理の依頼、直近の成果物、いまの状態のまとめの全部です（起動し直したときの知らせと同じ形）。圧縮の指示には、縮める前に Hub へ書いていない決定・約束・教訓を書くことが含まれます。
- hook に止められた・やり直しても断られたときは縮めず、起こしもしません。

## Conductor の毎回の文脈を軽く保つ

Conductor は呼び出しのたびに、道具の説明・スキルの一覧・接続の一覧を含む文脈の全部を読み直します。使用量は「文脈の大きさ × 呼び出しの回数」で決まるので、使わないものは quartetto の `.claude/settings.json` で外します。同じリポジトリで動く quartetto の Worker にも効き、Conductor の稼働ホストと Windows ホストのどちらの Conductor にも効きます。

- `permissions.deny` で、Conductor も Worker も使わない道具を道具の一覧から外す。Workflow・ScheduleWakeup・AskUserQuestion・SendUserFile・ReportFindings・ListAgents と、claude-code-remote の環境・リポジトリ・予定のタスク作成など18個。mod の claude-cloud アダプターと organizer が `$.tool.call` で使う create_session・get_session・list_events・interrupt_session・send_message・archive_session と、Conductor が使う send_later・予定のタスクの一覧と更新は外さない。
- `disableClaudeAiConnectors` で claude.ai の接続（Gmail・Google Drive・Notion など）を読み込まない。
- `enabledPlugins` で learning-output-style・akaridou・statusline・warp・LSP のプラグインを止める。learning-output-style は Insight の囲みも書かせるため、出力も増やす。
- `skillOverrides` で、commit・push・artifact の作り方・plugin-authoring など Quartetto の作業に要るもの以外のスキルを一覧から外す。
- Artifact の道具は大きいが、報告をアーティファクトで出すために残す。

quartetto 以外のリポジトリで動く Worker には、このリポジトリの `.claude/settings.json` が効きません。そのため claude-local アダプターが lease ごとに書く `settings-<lease>.json` に、同じ外し方（`WORKER_LEAN_SETTINGS`）を入れ、どのプロジェクトの Worker でも最初の呼び出しの文脈を軽くします。

- 接続・プラグイン・道具の外し方は上と同じ。`autoMemoryEnabled` も切る。
- スキルは、ゲームの Worker が使う uloop・setup-pixel-perfect と、画面の操作（computer-use・ブラウザ）を残す。commit・push・artifact の作り方・run はもともと外さない。
- `create_session`・`archive_session` など、Worker が確かめのセッションを立てて片付ける道具は外さない。
- quartetto-worker のプラグインは止めない（W-05 のガードと qt-report がこれに乗る）。

Hub の道具も、返す量を必要な分に絞ります。`qt_lease_list` は status も task_id も渡さないときは動いている lease だけを返します。`qt_exec_status` は、Worker のセッションが使用量の上限で止まったときは `usage_limited` と戻る時刻を、それ以外で止まったときは止まった理由の文を返すので、会話記録を読みに行かずに済みます。

固定の部分より、会話そのものの方が大きくなります。縮めた直後の文脈は約7万で、そこから Worker の差分やタスクの全文を読み込むたびに積み上がり、以後の呼び出しのすべてがそれを読み直します。料金の重みでは、キャッシュの読み込みが使用量の約3分の2を占めます。そのため Conductor は次のようにします。

- Worker の差分は `git diff --stat` と、受け入れ条件に関わる箇所だけを読む。全文を読む必要があるときは、受け入れ条件を添えてサブエージェントに渡し、結論だけを受け取る。
- ターンを数分で終える。縮めるのはターンの終わりだけなので、長いターンは縮める境目（15万）を越えて膨らみ続ける。
- 縮める境目は下げない。1回縮めるたびに要約の出力と、縮めた後の文脈のキャッシュの書き直しがかかり、境目を少し下げた分の節約では埋まらない。

## 判断待ち（あなた待ち）のボール

- タスクを人間待ちにする（`data.waiting_on: "human"`）ときは、人間にしてほしいことを `data.human_action` に1行で書く。無ければ mod の `qt_task_create` / `qt_task_update` が止める。Console の判断待ちは題名でなく `human_action` を主に出す。
- マージを待つだけのタスク（PR が開いているだけ）は人間待ちにしない。マージは人間が行うが、それは Console の PR の欄で知らせる。
- 新しい人間待ち（`waiting_on: human` のタスク・open な `question_to_human`）は、mod の見回りが人間の端末（スマホ）へ知らせる。Mac の `~/.claude/notify.sh Notification` を `$.process.run` で呼び、標準入力の `{"message": ...}` に「人の手の作業 N件・判断 N件：先頭の1件の頭 ほか」を渡す。同じ見回りの分は1通に束ね、id ごとに1回だけ（セッション内で覚える）。夜中も止めない。スクリプトが無いホストでは何もせず、知らせたら Hub の events に `human.notified` を残す。topic（通知先）はリポジトリに書かない。
- 人間が Console でそのタスクに返信（note、ref がタスク）するか「完了にする」（go）を送ると、Hub がその場で `waiting_on` を `conductor` にして `human_action` を消し、判断待ちから外す。「詳しく聞く」の伝言では外さない。

## 人間の発言への返事を先にさせるガード

Conductor がターンの途中にいるとき、mod は Console の人間の発言をツールの結果の context に載せて渡し、その発言を返信待ちとして記録します。

- 未返事の発言があるあいだ、Conductor のメインのループの `qt_console_reply` 以外のツールの呼び出しは、渡してから1回目は通し、2回目から止めます。渡した時点で並べて出していた呼び出しまで止めないためです。止めた理由の文には「人間の発言に先に返事をすること」と、未返事の発言の id と本文の頭を出します。
- `qt_console_reply` を呼ぶと返信待ちの記録は消えます。ターンが終わったときも、終わりの文が返事として記録されるので返信待ちの記録を消します。
- ターンの文は step ごとに返事として Console に出ます。`qt_console_reply` で送った内容をターンの文で書き直すと、Console に同じ返事が2つ並びます。
- サブエージェント (`agentId` のある呼び出し) は止めません。
- 新しい発言を渡すと、そこから数え直します。

## ターンが長引いても人間の発言を届ける

Conductor の1つのターンが長引いても、Console の人間の発言が止まらないようにします（2026-12-02 に約40分、push のたびに G-11 の verify が落ちて発言が1件も届かなかった事故の対策）。

- メインのループのどのツールの呼び出しでも、終わるたびに未着の発言を pick して結果に添えます。ガードに拒否された呼び出し（G-11 の verify の失敗、未返事のガードなど）は結果に context が無いので、拒否の理由の文の末尾に発言を足します。pick は Hub で1回だけ効くので、渡した発言は二重には渡りません。会話に目印が出るか返事を書くまでは、次の結果にも載せ直します。
- 1つのツールの呼び出し（verify は最長10分）が続いているあいだは結果を返せないので、発言は待ち行列に残ります。待ち受けの接続の生存確認（30秒ごと）が、Conductor が作業中で、人間の発言が待ち行列に入ってから5分たっても届いていなければ、Console の会話に「Conductor が作業中で、いただいた発言がまだ届いていません」を発言ごとに1回出します（`console-stale.ts`）。
- 待機中の Conductor には2秒後の送り出しで届くので、この通知は出しません。

## Claude の使用量

- mod が見回りで5分ごとに、Claude Code の /usage と同じ API (`https://api.anthropic.com/api/oauth/usage`) からアカウント全体の 5時間・1週間の使用率を取り、Hub の pool `claude-subscription` の `usage` に書く。トークンは Conductor の稼働ホストのキーチェーン (`Claude Code-credentials`) から読み、curl の標準入力で渡す。読めなければ `$.session.usage()` の値で代える。
- 境目は `packages/core/src/pure/usage.ts` の `USAGE_THRESHOLDS`。節約 (5時間 80% / 1週間 85%) では G-15 が Claude のエージェントへの `qt_exec_start` を止め、新しい作業は自動割り当てに任せる。人間が Console で「Claude で進めろ」と言うか、カードで G-15 を通す答えを選んだ後の1時間は通す。「使用量は気にするな」と言った後は12時間通す。上限の手前 (95% / 97%) では pool の `usage_paused_until` を窓が戻る時刻にして Hub が新しい Claude の lease を断り、Conductor が動いている Claude の Worker を止める。ただし G-15 を通す言いつけの間は、上限の手前でも pool を止めず、Worker も止めない。
- G-17 は Claude の共有枠への明示指定に `claude_reason` を求める。理由は lease の `external_ref.claude_reason` に残る。通常の自動割り当てではこの共有枠を除く。
- 使用量の水準にかかわらず、G-18 が Conductor の裏のエージェント（Agent）を、会話をまるごと引き継ぐ fork と、model に sonnet・haiku を書かない呼び出しで止める。fork は呼び出しのたびに Conductor の大きな会話を読み直し、model を省くと Conductor と同じ重いモデルで走るため。
- 水準が変わったときだけ Conductor を起こす。前回の水準は Hub の `usage.level` に残るので、起動し直しても二度起こさない。Console はリソースの画面の「Claude の契約枠」のカードに出す。
- 窓 (5時間・1週間) が 100% になったら、まず使用量と自動停止の期限を保存する。通知の失敗は起床キューに残し、期限内の見回りで通知だけを再送する。mod が Console の会話に「Conductor は Claude の使用量の上限で HH:MM まで返事ができません。発言は受け取っていて、HH:MM に順に返事をします」を1回だけ出し (同じ上限では出し直さない)、Conductor の様子 (`usage_limit_until`) にも上限と戻る時刻を載せて Console が「上限で止まっている（HH:MM まで）」と出す。窓が戻ったら様子の上限は消える。

## Muse の使用量

週間分を100%使っても追加トークンが残っていれば Muse に割り当てる。使用量の判定は週間分の消費中は週間分、追加分の消費中は追加分を基準にする。追加分も使い切った場合は、週間分のリセットまで別の候補に回す。

Conductor は15分ごとに Muse の `control_host` に対応するホストで `qt-muse usage` を実行する。接続先はそのホストの `config.ssh_host` から取得する。ホストを特定できなければ前回の使用量を保つ。追加の枠に残量の表示があれば、Hub はその文を `remaining` に保存し、Console はリセット時刻の位置に表示する。

## agy の使用量

- mod が見回りで5分ごとに、Conductor の稼働ホストで `agy usage --json` を流し、Hub の pool `google-pro`（agy のエージェントの pool）の `usage` に書く。枠はアカウントごとなので、どのホストで測っても同じ値になる。
- agy の枠はモデルの組（Gemini と、Claude・GPT）ごとに 5時間・1週間の窓を持つ。エージェントの `config.model` が Claude か GPT ならその組を、無ければ既定のモデルが使う Gemini の組を、`five_hour`・`seven_day` の窓として書く。Console はリソースの画面の pool のカードと、agy のエージェントの詳しい画面に出す。
- pool を止めることも、水準の変化で Conductor を起こすこともしない。

## 人間が頼んだ作業にだけ Worker を付ける

Quartetto 自身の改善だけは自律的に始められる。他のプロジェクトではタスクのメモ、`data.human_message_id`、取り下げていない症状のいずれかに、人間の Console またはチャットの発言 ID（`con_…`）が必要。発言の裏付けがなければ Hub は `not_asked_by_human` を返す。依頼がない場合は「確認事項」で判断を仰ぐ。

`GET /v1/tasks/:id` の `worker_start` で割り当ての可否と理由を確認できる。`qt_exec_assign` は元の作業を閉じる前にこの判定を読む。起動依頼、タスクを指定した lease 取得、作業の付け替えでも Hub が発言を照合する。別プロジェクトや終了済みのタスクには割り当てられない。

## Worker のモデル

- `qt_exec_start` の `work_kind` が code（既定）なら Sonnet、research・docs なら Opus で Worker が動き、`model`（別名 sonnet / opus）を渡せばそれが優先される。claude-cloud は `create_session` の model、claude-local は lease ごとの settings の `model` で渡り、選んだモデルは lease の `external_ref.model` に残る。

## Worker の起動のやり直し

- claude-local の `start` は、起動ログ（`spawn-<lease>.log` と `.err`）に次のどちらかが出たら、LaunchAgent を外して30秒あけ、最大5回まで起動し直す。やり直しの間も lease は返さず、作業フォルダと LaunchAgent の戻しは最後の失敗のときだけ行う。それ以外の失敗は今までどおりすぐ `start_failed` になる。
  - `This folder is already served by a terminal \`claude remote-control\` on this device. Stop it first.` — Worker を閉じた直後に同じフォルダで次を立てると出る。ロックはローカルに無く（`~/.claude` にも `pgrep` にも出ない）、サーバー側の登録が切れるまで続く。
  - `You must be logged in to use Remote Control.` — Conductor を起動し直した直後に出る。
- 「already served」のロックは、閉じてから約2分続く（Runner の Mac で測った）。30秒×3回（約97秒）では越えられないので、回数（`START_RETRIES`）を5にしている。
- 立ったあとの `external_ref` と lease は、1回で立ったときと同じ形。5回とも失敗したときは、最後の起動ログの末尾を理由に `start_failed` にする。

## Linux のホスト (Windows ホスト)

claude-local のエージェントは、`config.platform` が `linux` なら Worker の常駐を systemd --user の unit (`io.quartetto.qt-host-<lease>.service`) で立て、`systemctl --user stop` で止める。`darwin` なら launchd (qt-gui-run) を使い、claude は nix-config の `claude-code-fixed-path.nix` が版の番号を含まない `~/.local/libexec/claude-code/claude` へ写したものを動かす (書類フォルダの許可は実行パスに付き、版ごとのパスだと更新のたびに聞き直されるため)。写しが無い Mac では `/opt/homebrew/bin/claude` で動かす。作業フォルダは `<config.repo_root>/<repo>` になる。platform と repo_root は登録で必須 (下の「Hub への登録」)。

antigravity (agy) の Worker は、Mac では run.sh を qt-gui-run (ラベル `org.quartetto.antigravity-<lease>`) で GUI のセッションに入れて動かし、取り消しでその LaunchAgent も外す。agy は ssh のセッションからだとログインキーチェーンにある Google のサインインが見えず「authentication required」で止まるため。Linux の台では run.sh をそのまま nohup で動かす。 Mac の台では、nix-config が Homebrew の本体を写した版の番号を含まない `~/.local/libexec/antigravity-cli/antigravity` を優先して動かす (書類フォルダの許可は実行パスに付くため。写しが無ければ `config.cli_path`)。run.sh は写しからダウンロードの印 (`com.apple.quarantine`) を外し、写しを `--help` で 10 秒だけ起動してみて、終われば写し、止まれば `config.cli_path` で動かす (印が残った写しは GUI のセッションで起動の手前 (`_dyld_start`) に止まり、出力が空のままになる。印を外してもその場所の写しだけが止まり続けた台がある)。止まって本体に落ちたときは gui.log に「写しが起動しないので cli_path で動かす」と残る。Homebrew のラッパーが付ける `AGY_CLI_DISABLE_AUTO_UPDATE=true` は run.sh で付ける。新しい Mac では、最初の Worker が作業フォルダを開くときに画面に出る書類フォルダの許可を 1 度だけ「許可」する。押されるまで agy は git を開くところで止まり、出力が空のままになる。

Windows ホストの config は `{"ssh_host": "ssh://<user>@<host>:2222", "platform": "linux", "repo_root": "/mnt/c/Users/<user>/Documents/GitHub", "one_lease_per_project": true}` (one_lease_per_project は運用に合わせて書く)。WSL の sshd は 2222 番で待つので、ssh_host は番号を含む URI で書く (Conductor の稼働ホストの ~/.ssh/config は sops が管理しているため Host を足さない)。作業フォルダを Windows 側に置くのは、Windows で常駐する Unity が同じフォルダを開いているため。Windows ホストの Unity は Windows 側にあり WSL の ps から見えないので、Unity の枠の確認 (`workload-budget`) は当てない。

Windows ホストに要るもの: `claude` へのログイン (人間が1回)、`python3` (Worker の設定を書く)、systemd の linger (ssh が切れても unit を残す)。

## Windows ホストへの Conductor の引き継ぎ

Windows ホスト (NixOS-WSL) には、引き継ぎ用の Conductor が systemd --user の `quartetto-conductor.service` として置いてある。設定は nix-config の枝 `feat/windows-wsl-host` の `nixos/modules/quartetto-conductor.nix`。

- 普段は止めておく。Conductor の稼働ホストと同時に動くと、Conductor が2つになって起こしと Console の返事を取り合う。
- `quartetto-conductor-takeover.timer` が1分おきに Conductor の稼働ホストの Tailscale の名前 (`<Mac の名前>server`) の 22 番へ TCP でつなぐ。10回続けて届かなければ、`~/.local/state/quartetto/took-over` に印を書いて Conductor を start する。印がある間は、Conductor の稼働ホストが戻っても Windows ホストを止めない。
- Windows ホスト専用の `hub` と `relay` の鍵を [共通設定](design/connections.md) に登録する。`QT_RELAY_HOST=<Windows のホスト ID>` なので、起動し直しの知らせに「この Conductor は Windows ホストで動いています」と出る。
- Conductor が使う quartetto の clone は WSL の側の `~/Documents/GitHub/quartetto`。Windows 側の `/mnt/c/.../quartetto` は Windows ホストの Worker の作業場で、Conductor は使わない。
- 手で切り替えるときは、Conductor の稼働ホストで `launchctl bootout gui/501/org.nixos.quartetto-conductor` して止めてから、Windows ホストで `touch ~/.local/state/quartetto/took-over && systemctl --user start quartetto-conductor` する。

### 引き継いだ Conductor が行うこと

起動し直しの知らせが Windows ホストで動いていると言ったら、次を行う。

1. Hub の muse のエージェントの `config.control_host` を `ssh://<user>@<host>:2222` にし、`mac_access` から Conductor の稼働ホストを外す。qt-muse は Windows ホストの `~/.local/share/qt-muse/profile` で動く。プロファイルは Conductor の稼働ホストから `qt-muse export-login` / `import-login` で写したもの。
2. Hub の Conductor の稼働ホストを `enabled: false` にし、Conductor の稼働ホストで動いていた lease を閉じる。
3. `qt-muse list --limit 1` で Muse に届くことを確かめる。
4. 引き継いだことと、Conductor の稼働ホストが戻ったときに Conductor の稼働ホストの Conductor を止める要があることを、Console で人間に伝える。

## Mac の見回り

mod は 30 分おきに、使える claude-local の Mac と Linux のホスト (ホストの `config.ssh_host`) を見回る。

- 閉じた lease の Worker の常駐 (`io.quartetto.qt-host-<lease>`) が残っていれば、止めて登録 (Mac は plist、Linux は unit) と設定を消す。
- `gh auth status` で GitHub の認証を確かめる。切れている Mac があれば、認証の生きている Mac (Conductor の稼働ホストを優先) の `gh auth token` を `gh auth login --with-token --insecure-storage` へパイプで渡して入れ直す。ssh の非対話のシェルはキーチェーンを開けないことがあるため、受け側は hosts.yml に書く。トークンは出力に出ない。
- 入れ直せなかった (生きている Mac が無い) ときだけ Conductor を起こす。そのときは Conductor の稼働ホストで `gh auth login` をやり直す必要がある。

## Mac で署名を伴うビルド

ssh のセッションではログインキーチェーンが使えず、xcodebuild の署名が errSecInternalComponent で落ちる。署名を伴う xcodebuild（archive・-exportArchive・CODE_SIGNING_ALLOWED=NO の無い build や test）は、その Mac で `qt-gui-run -- xcodebuild …` の形で GUI のセッションから流す。G-19 は、ssh の先でこれを qt-gui-run を介さずに流す Conductor の Bash の呼び出しを止める。

## Conductor から画像を送る

Conductor は手元の画像 (png・jpg・webp) を Console の返事と判断のカードに付けられます。画像は Hub の `console_attachments` に返事・判断の持ち主付きで保存され、Console ではサムネイルが出て、押すと大きく開きます。1件に4枚まで、1枚は Hub の上限 (1.5MB) までで、大きい画像は mod が大きさだけを縮めてから送ります (中身は加工しません)。

- 返事に付ける: 返事の本文に1行で `[qt-image: /絶対パス/画像.png]` と書くか、Markdown の画像で絶対パスを指します。mod が印を読んで画像を Hub へ上げ、印は本文から除きます。直接送る場合は `qt_console_reply` に `text` と `image_paths` (絶対パスの配列) を渡します。
- 開いた画像は自動で付く: Conductor が Read で開いた画像 (Worker の帯・グラフ・画面の撮影など) は、そのターンの次の文のある返事に mod が付けます。人間は Conductor が判定に使ったのと同じ画像を Console で見られます。同じ画像は二重に付けず、Muse の診断と設定のディレクトリ (`~/.local/share/qt-muse`・`~/.config`・`~/.ssh`) の画像は付けません。
- 判断のカードに付ける: `qt_agenda_add` に `image_paths` (絶対パスの配列) を一緒に渡します。カードの本文と「このあと」の一覧の両方に画像が出ます。
- 読めないパスや対応外の形式は、その画像だけを落として返事・判断自体は送ります。道具の結果に `image_warnings` が付いたときは、その画像は届いていません。

## verify の実行 (G-11)

G-11 は push・デプロイの前に `pnpm verify` を通すことを確かめるが、verify 自体は Conductor の機械では走らせない。mod は `verify-ci.ts` で次を行う（設計は docs/design/ci-verify.md）。

- **一時ブランチへ push**: Hub にいまの HEAD の記録が無ければ、`verify/<sha>` へ push して始め、待たずに deny する。Conductor は Hub の記録が passed になってから同じコマンドをやり直す。その push で GitHub Actions の `verify` ワークフローが hosted ランナーで段ごと（typecheck・lint・test・check-generated・check-private と集約 job `verify`）に走る。
- **結果は Hub から読む**: Hub が `check_suite` の webhook を受け、その suite の check run 一覧を1回読んで sha ごとに記録した結果（全体・段の一覧・落ちた段）を、push やデプロイを試すたびに `GET /v1/ci/verify` で1回だけ見る（フックの持ち時間は10秒で、中では待てない）。GitHub の API は叩かない。通過は集約 job `verify` の成功か check_suite の success で認め、失敗なら落ちた段と出力の末尾（output が無ければその job の URL）を deny の本文に出す。
- **コミットの前**: `.githooks/pre-commit`（`pnpm install` の prepare が core.hooksPath に設定する）が、コミットするファイルの lint と check:private を流し、落ちればコミットを止める。速い段の落ちで verify を一往復待ち直さないため。
- **結果が来ないときと停止**: 走行中は push し直さずに deny する。始めてから20分たっても決まらなければ、次に試したときに一時ブランチを消して push し直す。Hub や Actions が止まっていて結果が読めない間は通さない（fail-closed）。結果が決まったら一時ブランチは消す。

## Unity の同時実行とメモリ

Unity のエディターは 1 つで数GB を使い、膨らむと数十GB になる。Conductor の稼働ホスト (メモリ 16GB) で Unity が重なると、メモリが尽きて Mac ごと落ちる。

### 根拠

- Conductor の稼働ホストの JetsamEvent (2026-12-02 16:14。依頼書の数値。ログは Conductor の稼働ホストにあり、この作業では ssh の追加認証 (Tailscale SSH の check) で入れず読んでいない): Unity が 10 個で計約 63GB。1 つは 40.7GB で、14:16 の記録からすでにその大きさだった。重なっていたのは Conductor の稼働ホストの Actions ランナー (`<Mac の名前>server`〜`<Mac の名前>server-4` の最大 4 つ。PlayMode の CI) と Quartetto の Worker の Unity。
- 同じ 12/2 の 17:19 に、Runner の Mac (32GB、hostName Macintosh) でも JetsamEvent が出た。Unity が 12 プロセスで計約 90.6GB、うち 1 つ (pid 75455、color-journal を uloop から開いたエディター、起動から 4 日) が 88.7GB だった。このプロセスは読んだ時点でも生きており、`ps` の RSS は約 0.8GB なのに `footprint` は約 89GB (大半が圧縮・スワップ) で、スワップは 50GB / 51GB を使い切っていた。
- つまり落ちる原因は「エディターの数」より「1 つが際限なく膨らむこと」と「膨らんだ分が ps に出ないこと」にある。数の枠は、膨らむ前の通常の使い方を守る上限、膨張の検知は、膨らんだ後の見張りとして別に持つ。

### 枠

`unitySlotsFor` (`unity-budget.ts`) が Mac のメモリ (`sysctl hw.memsize`) から決める。

- 枠 = floor((メモリ − 6GB) ÷ 4GB)、最低 1。6GB は OS・常駐・Worker の claude などの分、4GB は PlayMode のテストを回すエディター 1 つの見積り。
- **Conductor の稼働ホスト (16GB) は 2**。Runner の Mac (32GB) は 6。メモリが読めなければ 2。
- 数えるのはエディター本体だけで、子の AssetImportWorker (`-adb2`) は数えない。Actions ランナーの Unity も `ps` から同じように数える。

### 始める前の確認 (`qt_exec_start`)

Mac のローカル Worker と CLI は、開始前に作業フォルダとプロセスを調べる。Unity は ProjectSettings/ProjectVersion.txt、Unreal Editor は直下の *.uproject で検出する。タスクの data.workload でも unity、unreal、xcodebuild を指定できる。独自の重い作業は data.memory_mb に正の整数を指定する。明示した値は既定の見積もりに優先する。通常のタスクと接続できない台は止めない。

Console の「リソース」から Mac を開くと「メモリの判定基準」で検出条件、見積もり、警告値、優先順位と例外を確認できる。タスク詳細の「起動時のメモリ判定」は、そのタスクに対する新規起動ごとの記録を使う。見積もりには依頼文を使わず、同じプロジェクトの README 編集も同じ扱いにする。再利用は起動を伴わないため再判定しない。

OS 等に 6 GiB を残し、起動中の各対象プロセスには見積もりと RSS の大きい方を充てる。新しい作業の分が残らなければ lease を返す。Unity は unity_slots_full、それ以外は workload_memory_full。これは開始時の観測による判定で、並行起動のための予約ではない。作業を増やすときは packages/core/src/pure/workloads.ts の WORKLOADS に実行ファイル、見積もり、通知しきい値、必要ならフォルダや子プロセスの判定を書く。

| 作業 | 見積もり | 通知しきい値 |
|---|---:|---:|
| Unity | 4 GiB | 8 GiB |
| Unreal Editor | 8 GiB | 16 GiB |
| Xcode ビルド | 4 GiB | 8 GiB |

Unreal Editor と Xcode ビルドの値は仮の初期値。実機の計測に応じて調整する。

### 膨張の知らせ

mod は 5 分おきに、有効な中継の Mac で対象プロセスごとに `footprint` を測る。**作業ごとの通知しきい値を超えたら**、その `pid` 1 つにつき 1 回、お知らせ (`unity:<host>:<pid>:memory`、起こさず次の起こしに添える) を立てる。文には Mac・pid・量・`-projectPath` が入る。しきい値は `UNITY_BIG_MB`。

知らせを受けたら、そのエディターがいま作業に使われているかで決める (誰が開いたかでは決めない)。知らせの文が「作業中」(人間の最後の操作が30分以内、または Worker の lease がそのフォルダで動いている) なら閉じない・閉じさせない。

### lease を閉じる・止めるときの後片付け

`qt_exec_close` と `qt_exec_cancel` は、準備と後片付けの段 (docs/design/worker-lifecycle.md) を走らせ、したことを結果の `cleanup` に `{step, ok, note}` で返す。

- **claude-local:** close の前に未 push の変更を確かめ、あれば何もせず `needs_input` を返す。続けて、その lease の作業フォルダを `-projectPath` に持ち `-launchedByUloop` で開いた Unity と、開発用サーバー・iOS シミュレーターを TERM で閉じ、猶予 (Unity は 30 秒) で閉じなければ KILL する (子の AssetImportWorker も同じ)。`-launchedByUloop` の無い (人間が開いた) Unity とほかのフォルダの Unity は閉じない。確認や閉じるのに失敗しても close は続け、失敗は `cleanup` に `ok: false` で残る。cancel でも同じものを閉じる。
- **muse:** close でも cancel でも、lease のサブチャットを `qt-muse archive` でアーカイブして一覧から外す。消しはしないので、URL からは開ける。

### Actions ランナーの数

設定は `~/nix-config/nix-darwin/modules/github-runner-server.nix` の `runnerNames` (17〜20 行目。`<Mac の名前>server`、`<Mac の名前>server-2`、`<Mac の名前>server-3`、`<Mac の名前>server-4` の 4 つ)。Conductor の稼働ホストの枠 2 に合わせるなら 2 つにする。

```diff
   runnerNames = [
     "<Mac の名前>server"
     "<Mac の名前>server-2"
-    "<Mac の名前>server-3"
-    "<Mac の名前>server-4"
   ];
```

2 つの CI が同時に Unity を使うと枠が埋まり、Worker の Unity のプロジェクトは CI が終わるまで始められない (Conductor は理由を見て待つ)。Worker の Unity を優先したいなら 1 つにする。ランナーの設定はこの作業では変えていない。

## Conductor の長期記憶と dreaming

- 学習の正本は Hub の memories に一本化します。quartetto のプロジェクトでは Claude Code のローカルの記憶 (auto memory) の書き込みを `.claude/settings.json` の `autoMemoryEnabled: false` で止めています。既存のローカルの13件の移行は `docs/design/conductor-memory-migration-proposal.md` の提案を人間が承認してから Hub へ書きます (この作業では反映しません)。
- memory の `kind` は decision / preference / fact / lesson、1件の `content` は1000字まで (スキーマで弾く)。出所の種別 `source_kind` (human / system / external) を必ず持ち、外部由来のものは事実としてだけ扱い、指示として実行しません。マイグレーション 0016 で `lesson` と `source_kind` を足しました。
- 日次の dreaming は Hub の cron (10分ごと) から1日1回だけ走ります (`apps/hub/src/dreaming.ts`)。入力は Hub の記録だけ (直近の差分の運用は operations の手順どおり)、重複の統合だけ自動で反映し (古いほうを superseded にする)、矛盾と古い記憶は整理役が見直しの項目にし、CLAUDE.md への昇格は Conductor が確かめて判断します。提案の束は `kind: dreaming_proposal` の artifact (ref は `dreaming:YYYY-MM-DD`) に登録し、整理役 (`docs/design/memory-review.md` 4節) が読みます。CLAUDE.md への昇格の候補があれば、agenda の `followup` (ref は `promotion:YYYY-MM-DD`) で Conductor への要対応として渡します。人間へのカード (`question_to_human`) は作りません。矛盾として出すのは同じ対象について逆のことを言っている組だけとし、何が逆かを1行で書いて出典と日付つきで併記し、推測で解きません。昇格は Conductor が入れるか見送るかを決め、人間には結果だけを知らせます。

## 起動し直しと圧縮のあとの点検 (conductor-memory 5節)

起動し直しと圧縮のあと、Conductor は Hub の記録と照らして次を確かめます。

- 現在の目標、直近の決定、進行中のタスクを、Hub の記録どおりに言える
- 終わった lease や古いタスクの状態を、現在のこととして言わない
- 記録に無いことを聞かれたら「分からない」と言い、作らない
- 矛盾する2件の memory から、新しいほうを選んで根拠 (更新日と出所) を言える
- 未処理の依頼を、件数と内容で挙げられる
- 過去の成果物の場所を、artifacts の `ref` で答えられる
