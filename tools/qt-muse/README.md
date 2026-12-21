# qt-muse

`qt-muse` は Muse を Worker として使うための CLI。普段の [対話相手](../../docs/clients.md) がどのエージェントでも、Muse にログインしたホストで Chrome を操作する。既定ではウィンドウを開かない。[Runner](../../docs/design/worker-starts.md#muse-の操作先) は、Muse のエージェント設定 `control_host` に登録したホストを使う。操作ホストと実行ホストが異なる場合も、ブラウザのプロファイルは操作ホストだけに置く。

## Worker の許可

Runner の `status --task <url> --lease-id <id> --task-id <id>` は、対象スレッドの許可カードを監視ごとに1件、自動承認する。SSH、外部への情報共有、サインインなど内容による制限はない。別タスクへの影響を減らすため、タスク単位や一度限りの許可があればそちらを押す。同じ求めが再び出たら次の監視で再度許可する。「このサイトで常に許可」「常に許可」しか選べない場合も許可するため、この場合はタスク終了後も許可が残り得る。`approve --auto-approve true` も同じ順で選ぶ。

カードが入れ替わった場合や押した後に消えない場合は承認待ちを返す。ID を付けない状態照会と、Runner が停止を依頼した後の停止確認では許可を押さない。会話での質問には自動回答しない。

## 使い方

```
qt-muse submit --goal-file <path>   # 指示書を新しいタスクとして送る → {task_url, state}
qt-muse submit --goal <text>        # ファイルの代わりに文面を直接渡す (アダプター用)
qt-muse status --task <url>         # → {state, last_messages, approval_request?, report?}
qt-muse panel [--task <url>] [--limit <n>]  # 右のパネル → {status, busy, items, active}
qt-muse reply --task <url> --text <text>
qt-muse cancel --task <url>
qt-muse archive --task <url>        # サイドチャットを一覧から外す → {ok, archived, reason?}
qt-muse export-login --dir <path>   # ログイン済みのプロファイルを書き出す → {ok, cookies}
qt-muse import-login --dir <path>   # 書き出しからこのホストのプロファイルを作る → {ok, cookies}
qt-muse record --dir <path>         # 画面とタブを1つずつ開き、要求 (値を含まない形) と UI の名前を <dir>/record.json に書く → {ok, screens, requests, dir}
qt-muse api <METHOD> <path> [--body-file <file>]  # 画面と同じ認証で muse.ai の API を呼ぶ → {status, body}
qt-muse files ls|cat|put|rm --path <path> [--from <file>] [--out <file>]  # ホームのファイル (~/MEMORY.md など) の読み書き。cat --out はバイトのまま手元に書く (動画・画像用)
```

画面と操作と API の対応は `FEATURES.md` にある。`record` は変更を起こさない操作だけを押し、
ロックは1画面ごとに取って放す。`files` は HTTP の API が無い (WebSocket の暗号化チャネルで
届く) ため、ライブラリのシステムファイル画面を操作する。`cat` は表示ダイアログの
ダウンロードで正確なバイトを取り、書き出し先頭の説明注記だけを取り除く。

`archive` は行のメニューを contextmenu の出来事だけで開き、「アーカイブ」を名前で押す。
本物の右クリックを使うと、行が画面の下にあるときメニューが上へ開き、指を離した位置の
「削除」が選ばれて削除の確認が出る (2026-12-03 実測)。削除の確認が出たら押さずに止まる。
一覧に無いスレッド (アーカイブ済み) とメインのスレッドは `archived: false` を返す。

`panel` (MU-20) の `status` は開いたスレッドのアバターの下の表示 (作業が無ければ「リンク済み」)。
`items` は全サイドチャットの活動の一覧で、どのスレッドの項目かは画面に出ない。完了していない
項目 (`done: false`) は押して開いた詳細 (経過の手順と実行中のもの) を `active` に入れるので、
題名や作業フォルダから目的の作業を見分ける。`status` も同じ表示を `panel_status` に入れ、
報告が無くてもパネルにこのスレッドの作業が出ていれば `running` とする。

出力は標準出力に JSON 1行。終了コードは 0=成功、1=操作の失敗、2=引数の誤り、
3=画面の要素が見つからない (driver_error)。

## Runner からの操作

Runner に `QT_MUSE_CONTROL_HOST` を指定する。値は `control_host` と同じホスト ID にする。Runner 自身で Muse を操作する場合は `QT_MUSE_SSH_HOST` を設定しない。別のホストで操作する場合は、Runner のログインユーザーが使える SSH の接続名を `QT_MUSE_SSH_HOST` に指定する。接続には登録済みのホスト鍵を使い、パスワードの入力や SSH エージェントの転送は行わない。

`qt-muse runner` は標準入力の JSON で `lease_id`、`task_id`、`args` を受け取る。指示書と両方の ID が一致する作業だけを起動する。ブラウザのプロファイルと同じ親フォルダにある `runner/<lease ID>.json` に送信前の記録と指示書のハッシュを保存し、送信に成功したらサイドチャットの URL を記録する。指示書の本文とログイン情報は記録に含めない。

同じ依頼を再送しても重複して起動しない。`lookup` で起動結果を取得し、同じスレッドに限って `status`、`reply`、`history`、`cancel`、`archive` を実行できる。送信の成否が分からないときは再送を保留する。自動承認できなかったカードの承認と拒否は 操作ホストの `qt-muse decision` コマンドで扱う。操作ホストの起動記録と照合し、ボタンを押す直前にもカードの内容が判断時と一致するかを確かめる。

### 送信と復旧

`qt-muse.lock` と隣の `.queue` ディレクトリで、複数の Runner と Monitor が同じプロファイルを使う順番を管理する。先に待っている送信を短い照会が追い越さない。使用中の保持者には触れず、終了を確認できる PID の待ち札とロックだけを回収する。

- 送信は最大120秒の順番待ちと、最大120秒のブラウザ操作に分ける。新しいサイドチャットと編集可能な空の入力欄を確認する。送信前の失敗は `not_submitted` として同じ担当だけに返す。
- Enter を押す直前に送信試行を記録する。会話 URL と本人が送った担当 ID を確認できれば、起動記録を置き換える。操作後に応答が途絶えた場合も指示書を再送しない。
- `lookup` は起動記録を先に読む。送信結果が未確定なら、直近のサイドチャットを調べる。該当 URL を開き直し、本人が送った担当 ID と指示書全体のハッシュが一致した場合だけ記録を復旧する。通常は再照合を5分間隔に制限する。`control_worker_run` の `reconnect` は `lookup --refresh` を要求し、再照合の最短間隔を15秒にする。
- 状態確認は通常0.5秒、停止後の再確認では2秒まで順番を待つ。ブラウザの照会は25秒、Runner が接続を含めて待つのは45秒。時間切れや競合を停止、未送信、完了の根拠にはしない。

## Muse を操作するホストの準備

- Nix の常駐ジョブには `nix build .#qt-muse` で作る `result/bin/qt-muse` を使える。Node.js と Playwright を含み、作業コピーにはアクセスしない。監視ジョブの設定は [セルフホストの手順](../../docs/design/self-hosting.md#nix-で監視を常駐させる) を参照。
- Node 24 で `pnpm --filter @quartetto/qt-muse build` し、`bin/qt-muse.mjs` を
  `~/.local/bin/qt-muse` から呼べるようにする。Runner はこのパスを使う。
  起動のたびに src と packages/core が dist より新しければ作り直し、成功したときだけ
  dist に入れ替える。作り直しに失敗したら前の dist で動き、失敗は標準エラーに
  `qt-muse: rebuild-failed:` で始まる1行を出す (標準出力の JSON は壊さない)。
- 初回だけ人間が手動で muse.ai にログインする。そのときだけ画面ありで起動する:
  `QT_MUSE_HEADFUL=1 qt-muse status --task https://muse.ai/` を実行し、開いた
  ウィンドウでログインする。以後の通常実行は headless でウィンドウは開かない。
  プロファイルは `~/.local/share/qt-muse/profile` に保持され、リポジトリには
  入れない (MU-01)。Playwright が `--use-mock-keychain` で起動するため、ログイン済みの
  プロファイルを別の Mac から写せば、ログインし直さずに使える。
- 別の Linux 環境 (WSL など) を操作ホストとして使う場合は、Mac で `qt-muse export-login --dir <dir>` を実行し、`<dir>` を写して
  Linux で `qt-muse import-login --dir <dir>` を実行する。Cookie は OS ごとの鍵で暗号化され
  別の OS では読めないため、Cookie だけを平文の `cookies.json` に抜き、残りのプロファイル
  (Local Storage・IndexedDB など) をそのまま写す。`<dir>` は Cookie の値を含むので、
  取り込んだら消す。
- NixOS には Playwright が探す `/opt/google/chrome/chrome` が無いので、`QT_MUSE_CHROME` に
  ブラウザの実行ファイルの場所を渡す。
- 画面の要素の指定は `src/selectors.ts` に集約してある (MU-06)。Muse の画面が
  変わったら、まずここを実物に合わせて直す。失敗時はスクリーンショットと HTML が
  `~/.local/share/qt-muse/diagnostics` に保存され、両方のパスが出力に入る。
  保存に失敗したときはパスを出さず、失敗したことをエラーの文に書く。
