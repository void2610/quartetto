# 接続先と鍵

タスクを実行する端末は Console の「リソース」→「端末を追加」から[参加コードで登録](runner-install.md)できる。参加コードは端末名に対応し、端末上で作る中継と実行用の鍵を同時に登録する。個別の鍵の移行や失効にはこのページの管理コマンドを使う。

接続先は `~/.config/quartetto/connection.json` で共有する。`XDG_CONFIG_HOME` を指定した場合はその下の `quartetto/connection.json` を使う。任意の場所を指定するには `QT_CONNECTION_FILE` を使う。

```json
{
  "hub_url": "https://hub.example.org",
  "host": "mac-a",
  "token_files": {
    "hub": "keys/hub",
    "relay": "keys/relay",
    "runner": "keys/runner",
    "request": "keys/request"
  }
}
```

使う用途だけ設定する。相対パスは設定ファイルの場所を基準に解決する。`~/` は自分のホームを指す。Hub とホスト ID が同じ場合でも、依頼専用 CLI に管理用の鍵は渡さない。別の利用者に依頼権限だけを渡す場合は、その利用者がほかの用途の鍵を読めない環境を使う。

## 運用するリポジトリ

Conductor と Runner は `connection.json` の `operations` を参照する。移行先で Runner を使う場合は起動前に `./quartetto init --repo owner/name` で運用リポジトリを指定する。リポジトリは GitHub の `owner/name` で指定する。`runner_owners` は自己ホスト型の GitHub Actions ランナーを監視する組織や個人、`organizer_environment_id` はクラウドで記憶の整理をする場合の環境 ID。どちらも省略できる。

```json
{
  "hub_url": "https://hub.example.org",
  "host": "desk",
  "operations": {
    "repository": "example/quartetto"
  }
}
```

GitHub CLI のログインは各ホストで行う。`operations.github_auth_hosts` を指定した場合だけ、配列にある SSH ホスト名同士で認証切れを検知すると、有効な端末からトークンを渡してログインする。受信側の `hosts.yml` にトークンが平文で残るため、同じ人が管理する信頼済みホストに限定する。Hub の登録情報から許可は推測しない。

クラウド上では `QT_REPOSITORY` を使う。記憶の整理役の担当は [Console で指定する](memory-review.md)。別のリポジトリを指定したときは元の環境 ID や監視先を引き継がない。`qt-connection export` に運用設定は含めない。

## 手元で設定する

```sh
pnpm -s qt:connection init https://hub.example.org mac-a
pnpm -s qt:connection link hub /run/secrets/quartetto
pnpm -s qt:connection put request < /path/to/request-token
```

`link` は sops などで管理するファイルを直接参照する。`put` は標準入力の鍵を設定ディレクトリ下の `keys/<用途>` に本人だけが読める権限で保存する。`put request --replace` はその用途の保存済みファイルを一度に差し替える。外部管理のファイルは元の管理先で更新する。鍵をコマンド引数に含めない。

## 別の端末へ移す

```sh
pnpm -s qt:connection export > connection.json
```

`export` が書き出すのは Hub の URL だけ。移行先では `pnpm -s qt:connection import mac-b < connection.json` で取り込み、移行先の鍵を登録する。ホスト ID とファイルの場所は端末ごとに異なるため持ち込まない。依頼用 CLI だけを使う端末はホスト ID を省略できる。

Runner や Conductor を使う移行先では、取り込んだ後に作業コピーで `./quartetto init --existing` を実行する。Git の `origin` から `operations.repository` を設定する。自動判定できない場合は `--repo owner/name` を指定する。旧端末の信頼設定や管理鍵は持ち込まない。同じ端末内で開発用 Hub に別のプロファイルから参加する場合も手順は同じで、HTTP を使えるのは `http://127.0.0.1:ポート番号` のみ。

### 稼働中の端末を入れ替える

1. 新端末は別のホスト ID で参加させる。鍵と作業フォルダは新端末に用意し、旧端末からコピーしない。
2. 新端末で用途ごとの接続を確認する。Runner は検証用の依頼を1件完了させ、Relay は旧端末とは別の接続が維持されることを確認する。
3. 交換対象の Runner に担当中のジョブがある場合、終了と Hub への報告を待つ。端末の追加で別の端末上の作業は止まらないが、進行中の会話や lease を新端末へ引き継ぐわけではない。
4. 旧端末の鍵 ID だけを失効させる。失効後に旧鍵が拒否され、新端末と他の端末が使い続けられることを確認する。

## 優先順位

Conductor は接続先を必ず明示する。クラウド上でも `hub_url` か `QT_HUB_URL` を設定する。許可したホストへの接続に必要な Muse の道具と整理用トークンの引き換えには、作業を開始した Hub のオリジンを使う。

`QT_HUB_URL`、`QT_RELAY_HOST`、`QT_HUB_TOKEN_FILE`、`QT_RELAY_TOKEN_FILE`、`QT_RUNNER_TOKEN_FILE`、`QT_REQUEST_TOKEN_FILE` の明示指定を優先する。別の接続先やホストを指定した場合は、設定ファイルの鍵を流用しない。明示した設定ファイルや鍵を読み取れなければエラーにする。

## 接続するツール

| 用途 | 利用箇所 | 鍵を読み直すタイミング |
| --- | --- | --- |
| `hub` | ローカルの Claude Conductor、`qt-relay` | Hub リクエスト、接続開始時 |
| `relay` | `quartetto-relay-agent` | WebSocket への再接続時 |
| `runner` | `qt-runner` | Hub リクエストごと |
| `request` | `qt-request` | 依頼の登録・照会時 |

ファイルの内容を差し替えれば、各ツールで設定を変更する必要はない。端末鍵は用途の異なるツールで共有しない。共通設定がないクラウドの Conductor は既定 URL とプロキシからの認証を使う。

Nix の flake は `qt-connection`、`qt-relay`、`relay-agent`、`qt-request`、`qt-runner` を配布する。`nix build --no-link .#qt-connection .#qt-relay .#relay-agent .#qt-request .#qt-runner` でまとめてビルドできる。リポジトリのルートでは `pnpm -s qt:connection` のように呼べる。

## 端末ごとの権限

Hub は `0055_connection_keys.sql` の `connection_keys` に、端末名と用途、鍵 ID、招待と鍵のハッシュ、各操作の時刻を保存する。端末名だけでは認証しない。同じ端末でも用途別に発行する。鍵を更新する間は同じ用途の新旧の鍵を並行して使える。

| 用途 | 端末鍵で使える範囲 |
| --- | --- |
| `request` | 起動依頼の登録と依頼 ID による照会 |
| `runner` | `START_RUNNER_HOST` に含まれる自身の登録ホストでの取得と報告。担当中の作業の照会・成果物の登録、配置や CI の確認に必要な情報の読み取り |
| `relay` | 登録したホストの Relay Agent の接続とホスト情報の報告 |
| `hub` | Conductor の通常操作と中継の利用。接続用の鍵や Muse の鍵の管理、Runner の取得・報告は不可 |

`GET /v1/connections/self` は接続した鍵の用途を返す。Hub の管理 API での招待の発行、鍵の一覧と失効、Muse の鍵の発行・一覧・取り消しには管理用の `HUB_TOKEN` が必要。旧方式の共通の Relay トークンでもこれらは呼べない。Console は Access の認証後、サービスバインディングから端末名・用途・鍵 ID・発行と有効期限・登録と失効の時刻だけを読み取る。鍵、招待コード、ハッシュは返さない。接続用の鍵の一覧は `GET /api/connections` で取得し、通常のスナップショットやブラウザのキャッシュに含めない。`POST /v1/connections/redeem` は招待を Bearer で受け、15 分以内に一度だけ端末鍵を返す。応答をキャッシュしない。失効時は招待と鍵のハッシュを消し、Relay の接続には鍵 ID をタグとして付けて対象の接続だけを閉じる。旧方式の環境変数で渡した共通の鍵はそれぞれの管理先で失効させる。

Console の「リソース」で「接続用の鍵」を開くと、端末別の鍵の用途と状態を読み込む。右端のコピー操作で取得できるのは管理用の鍵 ID だけ。既存の共通トークンは端末別の一覧に含めない。

## デプロイ時の招待

Hub の運用者は、管理用トークンを配布せずに端末を登録できる。`CONNECTION_INVITES` はデプロイ時に限り設定するシークレットで、Hub の配信元、発行時刻と最大 12 件の招待のハッシュ・鍵 ID・端末名・用途を含む。招待の平文や端末の鍵は含めない。発行から 15 分だけ同じ Hub の `/v1/connections/redeem` へ引き換えを申請できる。用途や登録ホストの照合と引き換えは通常の招待と共通で、使用済み・失効済みの ID は再利用できない。

`qt-connection prepare` は新しい非公開フォルダに `端末名-用途.invite` と `hashes.json` を分けて保存する。管理者は配信先の Worker を確認し、`apps/hub` で以下のように設定する。

```sh
qt-connection prepare https://hub.example.org ~/quartetto-invites mac-a/relay mac-a/hub mac-b/runner
./quartetto wrangler hub secret put CONNECTION_INVITES < ~/quartetto-invites/hashes.json
```

端末には対応する `.invite` だけを安全な経路で渡して `qt-connection join` と `check` を行う。引き換えが終わったら `./quartetto wrangler hub secret delete CONNECTION_INVITES` で取り下げ、招待を保存したフォルダを破棄する。配信用のファイルや招待はソース管理に入れない。

一覧には引き換え時に登録される。未使用の招待はシークレットを削除すると無効になる。発行済みの端末鍵の失効は管理 API で行う。

## 管理端末から招待する

管理端末の `hub` 用の鍵には `HUB_TOKEN` を指定する。新端末に渡すのは招待ファイル 1 つだけでよい。接続先を含むファイルなので、発行元を確認できる経路で本人だけに渡す。招待の有効期限は 15 分で、引き換えは 1 回限り。招待中の鍵も `revoke` で取り消せる。招待の有効期限は引き換え前にだけ適用する。引き換えた鍵は失効させるまで有効。

```sh
qt-connection invite request laptop ./request.invite
qt-connection list
```

新端末では次のコマンドを実行する。`join` は接続先が未設定なら招待から設定し、`runner` と `relay` ではホスト ID も設定する。一致しない接続先、ホスト、既存の外部管理の鍵がある場合は引き換える前に止まる。招待ファイルと保存した鍵の権限は `0600`。引き換えた後の招待ファイルは破棄できる。

```sh
qt-connection join ./request.invite
qt-connection check request
```

`link` で設定した外部管理の鍵から端末鍵へ移行する場合は `qt-connection join ./next.invite --migrate` を使う。外部ファイルを変更せず、`keys/<用途>` に新しい鍵を保存してその用途の参照だけを切り替える。保存先が存在する場合は引き換える前に止まる。旧鍵を失効させる前に `check` で用途とホストを確認し、その鍵を使う常駐プロセスを再起動する。

更新時は管理端末で同じ用途の招待をもう一度発行する。新しい招待を `qt-connection join ./next.invite --replace` で登録し、`check` が返す鍵 ID を確かめてから管理端末で `qt-connection revoke <旧鍵ID>` を実行する。`list` は鍵 ID、端末名、用途、状態、発行時刻を表示する。引き換え中の通信断などで鍵の保存を確認できなければ、管理端末からその ID を失効させて招待を作り直す。

管理対象の Runner は新しい招待を引き換えると実行用の鍵が切り替わる。実行のオン・オフは維持し、作業フォルダを再確認する。旧鍵は正式な失効操作を行う前でも新しい仕事を受け取れない。鍵が失効した場合は管理端末から再発行する。中継の鍵では実行許可を復元できない。

`./quartetto doctor` は鍵の値を表示せずに診断する。鍵を直接渡す旧来の環境変数（`HUB_TOKEN` など）が残っていれば変数名だけを挙げて `--migrate` での移行を案内し、認証に失敗した用途には失効・権限・接続の別を理由として添える。通った用途には鍵 ID を出す。鍵ファイルを絶対パスで指している用途は、別の端末へ移すときに書き直しが要るので注意として挙げる。

`check` は Hub が認証した用途とホスト設定を照合する。CLI のインストール状態や接続先の Worker の稼働状況は検査しない。`export` は招待の情報も含めない。Nix でビルドした実行ファイルを使わない場合は `qt-connection` を `pnpm -s qt:connection` に読み替える。

Hub が `Idempotency-Key` で保存する POST の応答は、認証の種類・鍵 ID（共通の Relay トークンはホスト）・リクエストのパスごとに分ける。同じキーで再試行できる範囲は同じ認証元と同じ操作に限る。鍵の平文を返す API はこのキャッシュを使わない。

### 提供元の鍵と接続先の分離

ファイル名で指定した API 鍵は、実行先で使う `connection.json` と同じディレクトリの `providers/`、次に `keys/` から読む。接続先ごとに別のディレクトリを使う。Relay が通知するのは鍵の名前だけで、既定の `~/.config/quartetto` を使うときに限り Claude SDK Chat の設定も確認する。絶対パスや `~/` で始まる明示的な参照は、接続先の切り替えにかかわらず指定されたファイルを使う。

### 管理端末からの招待

`./quartetto connection invite`、`list`、`revoke` は、管理端末の `instance.json` と `connection.json` が一致するときだけ保存済みの管理鍵を自動で選ぶ。新規の Worker には初回配信の確認も必要。`check` や日常の運用コマンドは用途別の端末鍵を使う。管理鍵を別の端末へ移す必要はない。

## ローカルの実行記録

標準の `~/.config/quartetto/connection.json` では、実行記録を `~/.local/share/quartetto` に保存する。
別の環境を使うときは専用のディレクトリを作り、その中の `connection.json` を `QT_CONNECTION_FILE` に指定する。
Conductor の通知待ち、通知のログ、記憶整理の進捗、会話の添付ファイル、デプロイ済みの版は、設定ファイルと同じディレクトリの `runtime/` に置く。
