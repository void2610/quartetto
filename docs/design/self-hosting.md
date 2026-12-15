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

## ローカル開発

`./quartetto dev` は設定ディレクトリの `dev-state/` に D1 を用意し、マイグレーションを適用してループバックアドレスだけで待ち受ける。`--migrate-only` は D1 の準備だけを行う。開発用の Hub に管理鍵を渡すファイルはプロセスが終了した時点で消す。

## 配信の設定

`apps/` 内の `wrangler.toml` はローカル用。`./quartetto wrangler hub …` と `./quartetto wrangler console …` は、配信設定を実行ごとに作り、終了時に消す。D1 の ID と Worker 名は `instance.json` から決める。Console のサービスバインディングは同じインスタンスの Hub だけを指す。Console の配信には Access のチームドメインと AUD が必要。スモークテストはローカルの Console から設定済みの Hub に接続する。

`./quartetto deploy --dry-run` はバンドルとバインディングを確かめる。D1 の作成、マイグレーション、秘密の送信、配信の記録は行わない。`./quartetto deploy` は Hub と、Access の設定がある場合は Console を配信する。`deploy hub` または `deploy console` で片方だけ配信できる。

新しい環境では同名の Worker や D1 があれば停止する。D1 の ID を記録してからマイグレーションを実行し、初回の Hub 配信にだけ管理鍵と Runner のホスト名を含める。既存の環境と再配信時には Cloudflare の秘密を維持する。配信に使うのは [Wrangler の JSON 形式の秘密ファイル](https://developers.cloudflare.com/workers/configuration/secrets/) で、処理を終えたら削除する。公開先を確認できるまで新しい Hub に管理鍵を使って接続しない。

## 端末の登録

管理端末の `./quartetto setup` は初期状態でホスト、Claude の契約、Conductor、Claude、Quartetto プロジェクトを登録する。自己運用リポジトリに対する作業は既定で PR を作る。`--agents claude,codex,antigravity` のようにローカルで使う種類を選べる。`--project owner/name` を指定すると、そのプロジェクトを登録する。作業コピーは `repo_root` の直下にリポジトリ名で置く。

登録は不足分だけ行い、登録済みの優先順位や無効化は維持する。`--agents` の指定から外しても削除しない。`hub` と `relay` の端末鍵を発行し、Hub の `START_RUNNER_HOST` とホスト ID が一致する場合は `runner` と `request` も発行する。管理鍵は初期登録のみに使い、通常の起動では端末鍵を使う。登録後に CLI を追加した場合は Relay がホスト情報を報告した時点で割り当て候補に反映する。

## 端末側のコマンド

`./quartetto connection --help` で端末鍵の移行・発行・失効を、`./quartetto request` で Runner への起動依頼を扱う。ファイル名の相対パスは呼び出したディレクトリを基準にする。`tools/instance/bin` を PATH に含めれば、同じチェックアウトで `qt-connection`、`qt-request`、`qt-relay`、`qt-gui-run` などを直接呼べる。
