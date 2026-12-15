# 接続先と鍵

接続先は `~/.config/quartetto/connection.json` で共有する。`XDG_CONFIG_HOME` を指定した場合はその下の `quartetto/connection.json` を使う。任意の場所を指定するには `QT_CONNECTION_FILE` を使う。

```json
{
  "hub_url": "https://hub.example.org",
  "host": "mac-a",
  "token_files": {
    "hub": "/run/secrets/quartetto",
    "relay": "keys/relay",
    "runner": "keys/runner",
    "request": "keys/request"
  }
}
```

使う用途だけ設定する。相対パスは設定ファイルの場所を基準に解決する。`~/` は自分のホームを指す。Hub とホスト ID が同じ場合でも、依頼専用 CLI に管理用の鍵は渡さない。別の利用者に依頼権限だけを渡す場合は、その利用者がほかの用途の鍵を読めない環境を使う。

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

## 優先順位

`QT_HUB_URL`、`QT_RELAY_HOST`、`QT_HUB_TOKEN_FILE`、`QT_RELAY_TOKEN_FILE`、`QT_RUNNER_TOKEN_FILE`、`QT_REQUEST_TOKEN_FILE` の明示指定を優先する。別の接続先やホストを指定した場合は、設定ファイルの鍵を流用しない。明示した設定ファイルや鍵を読み取れなければエラーにする。

## 接続するツール

| 用途 | 利用箇所 | 鍵を読み直すタイミング |
| --- | --- | --- |
| `hub` | ローカルの Claude Conductor、`qt-relay` | Hub リクエスト、接続開始時 |
| `relay` | `quartetto-relay-agent` | WebSocket への再接続時 |
| `runner` | `qt-runner` | Hub リクエストごと |
| `request` | `qt-request` | 依頼の登録・照会時 |

ファイルの内容を差し替えれば、各ツールで設定を変更する必要はない。既存の relay 用トークンを Runner に使う場合は両方のパスに同じファイルを明示する。共通設定がないクラウドの Conductor は既定 URL とプロキシからの認証を使う。

Nix の flake は `qt-connection`、`qt-relay`、`relay-agent`、`qt-request`、`qt-runner` を配布する。`nix build --no-link .#qt-connection .#qt-relay .#relay-agent .#qt-request .#qt-runner` でまとめてビルドできる。リポジトリのルートでは `pnpm -s qt:connection` のように呼べる。
