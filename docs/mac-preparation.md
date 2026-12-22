# Mac を実行端末にする

Mac で Worker を実行するときは、[端末を登録](design/runner-install.md) し、Console の「マシンと AI」で実行を許可する。作業を依頼する Dot・Duet・Muse には [MCP コネクタ](clients.md) を設定する。Runner を動かす Mac の接続用の鍵は渡さない。

## ログインユーザーで準備する

1. 実行する AI の CLI、Git、プロジェクトの依存関係を同じユーザーで準備する。常駐ジョブからアクセスできる作業フォルダを選ぶ。Claude Code は `claude auth status --json` で契約のログイン状態を確認する。
2. 参加コードを使う場合は [インストーラー](design/runner-install.md) の手順に従う。管理端末で作業コピーから動かす場合は [セルフホスト](design/self-hosting.md#端末の登録) の設定を使う。
3. 管理端末の作業コピーでは `./quartetto doctor`、`./quartetto connection check relay`、`./quartetto connection check runner` で接続と鍵の用途を確認する。必要なサービスだけ [常駐させる](design/self-hosting.md#relay-と-runner-を常駐させる)。
4. Console の「ホーム」でマシンと AI を確認する。MCP の [起動例](clients.md#2-何をどこで実行するかを決める) にその Mac の `host_id` を指定し、`get_worker_start` の `host_confirmed` と Worker の報告を照合する。

## SSH 中継を使う場合

別のホストや Muse の VM から SSH で入る場合だけ設定する。自分の Mac にある Runner がローカルで CLI を動かす際には不要。

- Mac の「システム設定」→「一般」→「共有」から「リモートログイン」を有効にし、接続を許すユーザーを指定する。
- SSH サーバーで信頼する CA とユーザーを設定する。サーバーには CA の公開鍵を置く。ホストの `ssh_user`、`ssh_host_key` と中継先を照合する。
- 中継用の鍵は `relay`、接続元で `qt-relay` を使うときの鍵は `hub`。既存の端末で個別に入れ替える場合は [接続先と鍵](design/connections.md) を参照する。Muse の VM から使う場合は [許可先を限定した鍵](operations.md#muse-を-mac-に入れる鍵) を発行する。
- `~/Documents` など保護された場所に SSH 経由でアクセスするには、macOS のプライバシー設定が影響する。作業フォルダを変えるか、必要な場合だけ「リモートログイン」の詳細でリモートユーザーのフルディスクアクセスを設定してから接続し直す。
- Mac の画面操作や署名が必要なビルドはログイン済みの GUI セッションで行う。[qt-gui-run](../tools/qt-gui-run/README.md) と [署名を伴うビルド](operations.md#mac-で署名を伴うビルド) を参照。

## Muse のブラウザを操作する場合

`control_host` はブラウザを開くホストで、作業先の `host_id` と異なる場合がある。[操作ホストの準備](../tools/qt-muse/README.md#muse-を操作するホストの準備) と [Runner の設定](design/worker-starts.md#muse-の操作先) を確認する。
