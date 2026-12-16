# セルフホスト

利用者ごとに Hub、D1、Console、Cloudflare Access と端末の設定を用意する。Hub の中で複数の所有者を区別する仕組みはない。同じ Hub に接続する端末は一人の利用者が管理する。

## 管理端末の設定

`./quartetto init` は [接続設定](connections.md) と同じディレクトリに `instance.json` を作る。標準の置き場所は `~/.config/quartetto/`。別の環境は `QT_CONNECTION_FILE` でディレクトリごと切り替える。どちらのファイルもリポジトリに含めない。

- `connection.json` は端末の Hub、ホスト名、用途別の鍵への参照、Conductor と Runner の運用設定を持つ。
- `instance.json` は配信先と初期登録に使う値を持つ。`hub_url` と `host` が端末の接続先と違う場合、管理操作は止まる。
- `private/admin` は新規構築時の管理鍵。接続する端末には各用途の鍵を渡す。既存の管理鍵を使う場合は `QT_ADMIN_TOKEN_FILE` に所有者だけが読めるファイルを指定する。

| モード | 初期化の例 | 管理鍵 |
| --- | --- | --- |
| `local` | `./quartetto init` | 新規生成 |
| `create` | `./quartetto init --account <ID> --subdomain <名前>` | 新規生成 |
| `existing` | `./quartetto init --existing --hub https://hub.example.org` | 生成しない |

既存の Workers を配信対象にする場合は `--account` と `--database-id` を指定する。`--name` は Worker 名の接頭辞と D1 の名前に使う。Access は `--access-team` と `--access-aud` の組で設定する。リポジトリは `origin` から求め、`--repo owner/name` で明示できる。`--repo-root` はホストでリポジトリを置く親ディレクトリ。指定がなければこの作業コピーの親を使う。

`init` が中断した場合は同じ引数で再実行できる。初期設定が完了した後は、紛失した管理鍵を自動で再発行しない。

## 環境固有の指示

プロジェクト共通の判断基準は `CLAUDE.md` に置く。
個々の環境で使うライブラリの名前や作業の分担は、作業コピーのルートにある [CLAUDE.local.md](https://code.claude.com/docs/en/memory) に書ける。
このファイルは Git の追跡対象から除外する。
API キーや接続鍵は指示に書かず、端末の鍵ファイルに置く。

## ローカル開発

`pnpm hub:dev` と `pnpm console:dev` はそれぞれ `./quartetto dev` と `./quartetto dev console` を実行する。
`pnpm hub:migrate:local` も同じ接続設定のローカル D1 を使う。

`./quartetto dev` は設定ディレクトリの `dev-state/` に D1 を用意し、マイグレーションを適用してループバックアドレスだけで待ち受ける。`--migrate-only` は D1 の準備だけを行う。ローカルのサービス名は `connection.json` のパスから決まる。別の環境を並行して起動する場合は、プロファイルの保存先と待ち受けポートを両方分ける。開発用の Hub に管理鍵を渡すファイルはプロセスが終了した時点で消す。

`./quartetto dev` を実行中に別のターミナルで `./quartetto setup` を済ませ、`./quartetto dev console` を起動する。
待ち受けポートは `--port 8788` で指定できる。
起動時に表示される `file://` のファイルを同じ端末のブラウザで開く。
このファイルはログイン用の JWT を含むため共有しない。
有効期間は 1 時間で、サーバーの停止時にファイルを削除する。
有効期限が切れたら `./quartetto dev console` を再起動する。

ローカルの Console は開発時専用の入口を使う。
起動ごとに別の `.localhost` ドメインと署名鍵を使い、最初のログイン時と API 呼び出し時に JWT を検証する。
本番の Console はローカル専用の Cookie を認証に使わない。

## 配信の設定

`apps/` 内の `wrangler.toml` はローカル用。`./quartetto wrangler hub …` と `./quartetto wrangler console …` は、配信設定を実行ごとに作り、終了時に消す。D1 の ID と Worker 名は `instance.json` から決める。Console のサービスバインディングは同じインスタンスの Hub だけを指す。Console の配信には Access のチームドメインと AUD が必要。スモークテストはローカルの Console から設定済みの Hub に接続する。

Access の設定があれば `./quartetto deploy console --dry-run` は Hub の配信前にも実行できる。
`./quartetto deploy --dry-run` はバンドルとバインディングを確かめる。D1 の作成、マイグレーション、秘密の送信、配信の記録は行わない。`./quartetto deploy` は Hub と、Access の設定がある場合は Console を配信する。`deploy hub` または `deploy console` で片方だけ配信できる。

新しい環境では同名の Worker や D1 があれば停止する。D1 の ID を記録してからマイグレーションを実行し、初回の Hub 配信にだけ管理鍵と Runner のホスト名を含める。既存の環境と再配信時には Cloudflare の秘密を維持する。配信に使うのは [Wrangler の JSON 形式の秘密ファイル](https://developers.cloudflare.com/workers/configuration/secrets/) で、処理を終えたら削除する。公開先を確認できるまで新しい Hub に管理鍵を使って接続しない。

デプロイした Git コミットは、[環境ごとの実行記録](connections.md)の `deployed.json` に保存する。
Hub と Console を別々に配信した場合も、Conductor は同じ環境の記録を参照する。

## 端末の登録

別の端末でタスクを実行するには、端末から到達できる Hub の Console で「リソース」→「端末を追加」を開く。[端末の登録と実行の許可](runner-install.md)を参照。管理端末だけで待ち受ける `127.0.0.1` の Hub には他の端末から直接接続できない。

運用リポジトリのプロジェクト ID は `quartetto` を使う。
フォークの所有者名やリポジトリ名が異なっても同じ ID で扱う。

管理端末の `./quartetto setup` は初期状態でホスト、Claude の契約、Conductor、Claude、Quartetto プロジェクトを登録する。自己運用リポジトリに対する作業は既定で PR を作る。`--agents claude,codex,antigravity` のようにローカルで使う種類を選べる。`--project owner/name` を指定すると、そのプロジェクトを登録する。作業コピーは `repo_root` の直下にリポジトリ名で置く。

登録は不足分だけ行い、登録済みの優先順位や無効化は維持する。`--agents` の指定から外しても削除しない。`hub` と `relay` の端末鍵を発行し、Hub の `START_RUNNER_HOST` の一覧にホスト ID がある場合は `runner` と `request` も発行する。管理鍵は初期登録のみに使い、通常の起動では端末鍵を使う。登録後に CLI を追加した場合は Relay がホスト情報を報告した時点で割り当て候補に反映する。

## ブラウザを操作する AI の登録

`./quartetto setup --agents muse --control-host desk` は操作先を `desk` に指定する。省略時の操作先は初期設定中のホスト。別のホストを使う場合は先に Hub に登録する。操作先にはログイン済みのブラウザと [qt-muse](../../tools/qt-muse/README.md) が必要になる。実行先にリモートから入る場合は SSH と証明書の設定も必要になる。登録だけではログインや SSH の許可は行わない。

## Claude 互換 API の登録

管理端末では提供先とモデルを登録する。Anthropic 本体の場合は `--base-url` を省略できる。同じ ID の接続先・認証方式・モデルが異なる場合は書き換えない。表示名・並び順・同時実行数はコンソールで調整できる。

```sh
./quartetto provider add example-api --name "Example" \
  --base-url https://api.example.org/anthropic --model example-model \
  --auth-env ANTHROPIC_AUTH_TOKEN
```

実行する端末では同じ ID を指定し、ファイルまたはシークレット管理ツールの出力を標準入力から渡す。値は `connection.json` の隣の `providers/<ID>` に権限 `0600` で保存する。更新時だけ `--replace` を指定する。稼働中の Relay は 20 秒おきに名前の追加・削除を確認し、変更があるときに Hub に報告する。同じ名前での鍵の更新は次の起動時に反映される。コマンドの引数や Hub に API キーは渡さない。

```sh
./quartetto provider put example-api < /path/to/key
```

## 端末側のコマンド

`./quartetto connection --help` で端末鍵の移行・発行・失効を、`./quartetto request` で Runner への起動依頼を扱う。ファイル名の相対パスは呼び出したディレクトリを基準にする。`tools/instance/bin` を PATH に含めれば、同じチェックアウトで `qt-connection`、`qt-request`、`qt-relay`、`qt-gui-run` などを直接呼べる。

## 常駐と対話

起動元のリポジトリが運用設定と一致する場合は、ローカルの既定ブランチに含まれる Worker プラグインを使う。
プラグインの更新は、そのブランチにコミットを取り込んでから起動する Worker に反映する。

`./quartetto start` はログインユーザーの [launchd](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) または [systemd](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) にジョブを登録する。OS の管理者権限や Nix は使わない。Mac では GUI にログインし、たとえば `~/src/quartetto` のように常駐ジョブから読める場所に clone する。Linux では systemd のユーザーセッションが必要。起動時に使った Node.js、PATH、チェックアウトの場所を変更する場合は一度 `stop` して再登録する。

```sh
./quartetto start
./quartetto status
./quartetto attach
```

- `start` は端末鍵がある役割を選び、Conductor は Hub の割り当てと Git の origin も照合する。`start relay runner` のように個別に指定できる。
- `start monitor` は [監視プロセス](conductor-inbox.md)だけを起動する。`start conductor` は監視も一緒に起動する。`stop conductor` は会話を閉じ、監視と Runner を残す。
- `status` は Relay、Runner、監視プロセスが接続できたか、Conductor の端末が開いているかを示す。Claude の認証や初回の信頼確認は `attach` で行う。`Ctrl+b` の後に `d` で会話を残して端末から離れる。
- `./quartetto conductor` は手元の端末で直接 Conductor を開く。常駐させる場合だけ tmux が必要。どちらも [Claude Code の --plugin-dir](https://code.claude.com/docs/en/cli-reference) で作業コピーのプラグインを指定する。
- `./quartetto stop [役割]` は該当する常駐ジョブを停止して自動起動を解除する。Hub の登録や鍵は残る。別の接続設定のジョブと Nix のジョブは操作しない。
- Mac のログは `connection.json` と同じディレクトリの `logs/` にある。Linux では `journalctl --user -u 'io.quartetto.*'` で確認できる。

### Nix で監視を常駐させる

`nix build .#qt-monitor` で、Node.js を含む監視用のコマンドを作れる。`result/bin/qt-monitor` は作業コピーや `node_modules` を開かない。macOS の書類フォルダに作業コピーがあっても、常駐ジョブの作業ディレクトリはホームディレクトリにしておく。

同じホストで Muse を操作する場合は `nix build .#qt-muse -o result-muse` も実行し、`result-muse/bin` の絶対パスを監視ジョブの `PATH` の先頭に置く。作業コピーを参照する CLI が先に見つかると、書類フォルダのアクセス確認で使用量の取得や完了通知の保存が遅れる。Chrome と [ログイン済みのプロファイル](../../tools/qt-muse/README.md) は操作ホストのものを使う。

Conductor を割り当てたホストで、ログインユーザーの `HOME` と `QT_CONNECTION_FILE` を設定する。接続設定にはホスト ID と `hub` の端末鍵が必要になる。継続して監視する場合は引数を付けずに起動する。動作確認だけなら `--once` で一度だけ見回る。`./quartetto start monitor` と併用しない。

## 診断

`./quartetto doctor` は接続設定、端末鍵の権限、Hub で認証した用途とホスト、Conductor の割り当て、実行ファイル、常駐状態を調べる。診断は Hub の設定を書き換えない。`--offline` を指定すると Hub と Claude の認証状態への問い合わせを省く。Mac に SSH 接続しているときに Claude Code のログインを確認できなければ、同じユーザーの macOS ログインセッションで `claude auth status --json` を一度実行する。診断後はその出力を削除する。
複数ホストでは全端末に同じ CLI を置く必要はない。不足した任意の CLI は注意として示し、鍵や必須設定に問題がある場合は終了コード 1 を返す。
