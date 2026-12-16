# Quartetto

Quartetto は、自分の開発環境で複数の AI に作業を任せるためのツールです。
普段話す相手は **Conductor** です。
依頼をタスクに分けて **Worker** に渡し、途中で条件が変わったら同じ作業に追加の指示を送ります。
ブラウザの **Console** では、会話、進捗、成果物、[記憶の整理](docs/design/memory-review.md)、確認事項をまとめて見られます。

利用者ごとに **Hub** を立てて、タスクと会話を自分の D1 に保存します。
Mac と Claude Code があれば、Hub と Console をローカルで試せます。
別の端末からもアクセスしたい場合は、自分の Cloudflare アカウントに配信できます。

## Mac で試す

Git、Node.js 24、pnpm 10、Claude Code を用意します。
Conductor は Claude Code の Mod として動きます。
Worker として Claude Code を使うときは Remote Control にログインできる環境が必要です。
常駐する Conductor には tmux を使います。
Nix は任意です。

> Worker は、ログイン中のユーザーの権限でファイルを書き換え、コマンドを実行します。
> Claude Code で `bypassPermissions` を使う起動経路もあります。
> 管理者を自分に限定し、最初は専用の作業コピーとテスト用のプロジェクトで試してください。

### 1. ローカルの Hub を起動する

GitHub から Quartetto または自分のフォークをクローンし、そのルートで実行します。
Mac の常駐ジョブが読み取れる `~/src` などに配置してください。
`init` は Git の `origin` から運用リポジトリを判定します。

```sh
pnpm install --frozen-lockfile
./quartetto init --host desk
./quartetto dev
```

初期設定は `~/.config/quartetto/` に保存されます。
Hub はローカルの D1 を準備し、既定では `http://127.0.0.1:8787` で待ち受けます。
すでに別の環境を使っている場合は、すべてのターミナルで `QT_CONNECTION_FILE` に新しいディレクトリ内の `connection.json` を指定してください。

### 2. ホストと AI を登録する

別のターミナルで、同じ作業コピーのルートから実行します。

```sh
./quartetto setup
./quartetto start relay runner monitor
./quartetto doctor
./quartetto dev console
```

ブラウザで起動時に表示された `file://` のファイルを開きます。
このファイルは 1 時間有効なログイン情報を含むので、ほかの人には渡さないでください。
Conductor が起動するまでは、画面や接続状態を確認できます。

### 3. Conductor を開く

もう一つのターミナルで実行します。

```sh
./quartetto conductor
```

ログインと作業コピーの確認を済ませ、Console から「いま利用できる担当を教えて」と送ってみてください。
Conductor を常駐させたい場合は、手元で開いたセッションを終了してから `./quartetto start conductor` を実行します。
`./quartetto attach` でそのセッションを開けます。

試用を終えたら `./quartetto stop` で常駐ジョブの起動登録を解除し、開いたままの開発サーバーはそれぞれ `Ctrl+C` で終了します。
端末鍵とローカルのデータは残ります。

## 自分の環境に合わせる

| 目的 | 操作 |
| --- | --- |
| 作業するプロジェクトを増やす | `./quartetto setup --project owner/repo`。既定では Quartetto と同じ親ディレクトリに作業コピーを置きます |
| Codex や Antigravity を加える | `./quartetto setup --agents claude,codex,antigravity`。使う CLI だけをインストールしてログインします |
| Muse を加える | [ブラウザの操作先](docs/design/self-hosting.md)と [qt-muse](tools/qt-muse/README.md) を設定します |
| Claude 互換 API を使う | 管理端末の `provider add` と実行端末の `provider put` で[接続先と鍵を別々に登録](docs/design/self-hosting.md)します |
| 優先順位や利用状況を確認する | Console の「リソース」を開きます。ホストの詳細に負荷の判定基準、タスクの詳細に判定結果を表示します |
| ほかの端末を追加する | Console の「リソース」→「端末を追加」で[参加コードを発行](docs/design/runner-install.md)します。追加する端末で表示されたコマンドを実行し、参加コードと作業先を入力します |
| 実行する端末や作業先を選ぶ | 「リソース」でホスト名を開きます。「この端末でタスクを実行」で実行を許可し、親フォルダとプロジェクト別の作業先を指定できます |

`setup` は不足している登録だけを作ります。
登録済みの AI の優先順位や有効状態は維持します。

## Cloudflare に配信する

ローカルとは別の環境を用意します。
Cloudflare アカウント、Workers のサブドメイン、Wrangler の認証が必要です。
Console を使う場合は、自分だけがログインできるように対象のホスト名で Cloudflare Access のアプリケーションと許可ポリシーを設定します。

```sh
export QT_CONNECTION_FILE="$HOME/.config/quartetto-cloud/connection.json"
./quartetto init --host desk --account "$CLOUDFLARE_ACCOUNT_ID" \
  --subdomain "$WORKERS_SUBDOMAIN" --access-team "$ACCESS_TEAM" --access-aud "$ACCESS_AUD"
./quartetto deploy --dry-run
./quartetto deploy
./quartetto setup
./quartetto doctor
```

`deploy` は D1 の作成とマイグレーション、Hub と Console の配信を行います。
Cloudflare のリソースや AI の利用には契約に応じて費用が発生します。
管理鍵の保管、既存の配信先への接続、Linux での常駐は[セルフホストの手順](docs/design/self-hosting.md)を参照してください。

## 依頼が実行されるまで

- Conductor は [Hub の候補](docs/design/agents-hosts.md)から、必要な操作ができる Worker と実行先を選びます。`lease` がタスクと担当を結び付けます。
- Worker は[作業の準備と後片付け](docs/design/worker-lifecycle.md)を行い、進捗と結果を記録します。Conductor は `qt_exec_send` で[同じ会話に追加指示](docs/design/worker-instructions.md)を送れます。途中入力に対応していない場合は、ターンの終了後に同じ会話で作業を再開します。
- **Relay** はホストから Hub に接続して、利用できる CLI や API キーの名前を報告します。
- **Runner** は Conductor または `./quartetto request` からの[起動依頼](docs/design/worker-starts.md)を受け取り、Worker の起動、追加指示、停止、終了報告を担当します。依頼元のセッションを閉じても実行を続けられます。タスクを登録しただけでは起動しません。

[記憶の整理役](docs/design/memory-review.md)を自動で動かすには、Console の「記憶」で担当を選びます。未設定の間は自動整理を保留します。

## Conductor との通信

[監視プロセス](docs/design/conductor-inbox.md)が Console の発言を受け取り、Hub に通知を保存します。「現状確認」と「一時停止」は Conductor の会話が閉じている間も操作できます。通常の発言は、`/v1/conductor/inbox` を通じて会話に届きます。

会話側は `/v1/conductor/session` に入力、返答、ターンの確定、稼働状態を送ります。Hub は `in_reply_to` で元の発言に返答を関連付け、添付を含めて Console に表示します。

別の実行環境から [Conductor の操作を判定](docs/design/conductor-guards.md)するには、運用リポジトリのルートで `./quartetto guard` に操作の JSON を渡します。実行可否と理由を返し、操作自体は実行しません。

## 構成

| 場所 | 役割 |
| --- | --- |
| `packages/core` | Hub、Console、Mod、Runner が共有する型、検証、Worker の定義。`src/pure/` は外部依存を持たない |
| `apps/hub` | Cloudflare Worker `quartetto-hub` と D1。スキーマの変更は `migrations/` に追加する |
| `apps/console` | Cloudflare Worker `quartetto-console` と [Web 画面](docs/design/console/README.md) |
| `mods/conductor`、`mods/worker` | Claude Code の Mod。`mods/conductor/runner` と `mods/conductor/monitor` は Claude Code のセッションを使わずに実行できる |
| `plugins/` | `pnpm build:mods` で生成する配布用ファイル |
| `tools/instance` | 初期設定、配信、常駐、診断を行う `./quartetto` の実装 |
| `tools/` | `qt-connection`、`qt-relay`、`qt-muse`、`qt-gui-run` などの CLI |

## 開発と配布

```sh
pnpm build:mods
pnpm verify
./quartetto audit
```

`pnpm verify` は型検査、静的解析、テスト、生成物の照合を行います。
`QT_PRIVATE_WORDS` または `~/.config/quartetto/private-words` があれば、指定した語も検査します。
履歴を含めた検査と配布ファイルの作成は[公開前の確認](docs/design/release.md)、日々の保守は[運用手順](docs/operations.md)を参照してください。

## ライセンス

[MIT License](LICENSE) © 2026 void2610
