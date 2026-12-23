# Quartetto

**Quartetto は、対話エージェントの手脚になる実行基盤です。** マシンと AI リソースの管理・抽象化を担います。端末や AI ごとに異なる起動方法や利用枠をまとめて扱い、共通の手順で作業を依頼し、進捗を追い、結果を受け取れます。

たとえば、普段話している Dot・Duet・Muse に「Mac でこのプロジェクトのテストを走らせて」と頼みます。依頼を具体的な作業に分け、結果を評価して人に説明するのは、その対話エージェントです。Quartetto は実行条件に合うマシンと AI を割り当て、テストが終わるまで作業を追跡します。

**誰と話すか** と **どのマシンでどの AI に作業を任せるか** は別々に選べます。対話相手を替えても、登録したマシンや AI、タスクの記録は同じ Hub に残ります。会話履歴や他の接続の操作権限は自動で引き継がれません。

[対話エージェントをつなぐ](docs/clients.md) · [マシンを追加する](docs/design/runner-install.md) · [ドキュメント一覧](docs/README.md)

## 仕組み

```mermaid
flowchart LR
    U["人間"] <--> A["対話エージェント<br/>Dot・Duet・Muse"]
    A <-->|MCP| H["Hub<br/>依頼・割り当て・結果"]
    C["Console<br/>確認・管理"] <--> H
    H <--> R["Runner<br/>起動・監視・復旧"]
    R <--> W["Worker<br/>実際に作業する AI"]
    L["Relay<br/>マシンの状態"] --> H
```

- **Hub** はタスクと実行履歴を D1 に保存します。必要な能力、ホストの環境や空き、AI の利用枠、プロジェクトの制約を照合し、一つの割り当てを `lease` として記録します。
- **Runner** は端末で起動依頼を引き受け、Worker を起動し、追加指示や停止を処理して結果を返します。受理された依頼は、依頼元の会話を閉じた後も処理が続きます。
- **Worker** には Codex、Claude Code、Claude 互換 API、Antigravity、Muse を使えます。途中入力や会話の再利用など、[対応する操作](docs/design/agents-hosts.md)は種類によって異なります。
- **Relay** は端末の機能や利用できる CLI などを報告し、必要な接続を中継します。**Console** はマシンの状態、AI の利用枠、Quartetto の稼働状況を確認し、設定を変更する Web 画面です。

依頼の入口は **Dot・Duet・Muse の MCP コネクタ**です。Console を閉じても、実行中の Worker と Hub の記録は残ります。**Monitor** は対応する AI の使用量を定期的に測り、Hub に報告します。

## 自分の環境で使う

| やりたいこと | 最初に読むもの |
| --- | --- |
| Dot・Duet・Muse から依頼する、対話相手を替える | [接続方法と最初の依頼](docs/clients.md) |
| 自分の Cloudflare に Hub を配信する | [セルフホスト](docs/design/self-hosting.md) |
| マシンと AI の組み合わせや優先順位を決める | [エージェントとホスト](docs/design/agents-hosts.md) |
| Muse を Worker として使う | [ブラウザの操作先と許可の扱い](tools/qt-muse/README.md) |
| 完了・停滞や一定間隔の通知を受ける | [MCP の通知](docs/design/mcp-events.md#通知) |
| 動いている作業と結果を見て、質問に答える | [Console の使い方](docs/design/console/README.md) |

## ローカルで試す

macOS または Linux で Git、Node.js 24、pnpm 10 を用意します。まず Hub と Console だけを動かします。AI の CLI やアカウントは、実際に Worker を動かす段階で用意できます。

### 1. Hub を起動する

Quartetto または自分のフォークを `~/src` などの常駐ジョブが読める場所にクローンし、リポジトリのルートで実行します。`init` は Git の `origin` から運用リポジトリを判定します。以下では `QT_CONNECTION_FILE` を指定して、試す環境を普段の設定と分けます。

```sh
export QT_CONNECTION_FILE="$HOME/.config/quartetto-demo/connection.json"
pnpm install --frozen-lockfile
./quartetto init --host desk
./quartetto dev --mcp-project quartetto
```

ローカル D1 の準備が終わり、Hub が `http://127.0.0.1:8787` で待ち受けるまで待ちます。`--mcp-project quartetto` は運用リポジトリのプロジェクトに限って、1時間有効な MCP 接続用の鍵を発行します。鍵のファイル名が表示されます。画面だけ試す場合は引数なしの `./quartetto dev` でも起動できます。

### 2. ホストと AI を登録して Console で確認する

別のターミナルで同じリポジトリのルートに移動します。ここでは `desk` に Codex を登録します。

```sh
export QT_CONNECTION_FILE="$HOME/.config/quartetto-demo/connection.json"
./quartetto setup --agents codex
./quartetto doctor
./quartetto connection check runner
./quartetto dev console
```

Console の起動後に表示された `file://` のファイルを同じ端末のブラウザで開き、「設定」で登録を確認します。ファイルには 1 時間有効なログイン情報が含まれます。共有しないでください。

Relay の起動前は `doctor` に未接続の注意が出ます。ここまでで Console の「概況」と「設定」を確認できます。

### 3. ローカルの MCP を確かめる

Hub と同じ端末で、表示されたファイルのパスを環境変数に指定します。次の例は `list_projects` を読み取ります。ファイルの内容はチャットやリポジトリに貼らないでください。

```sh
export QT_MCP_TOKEN_FILE="/path/to/mcp-xxx.token"
node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
const key = readFileSync(process.env.QT_MCP_TOKEN_FILE, "utf8").trim();
const res = await fetch("http://127.0.0.1:8787/mcp", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "list_projects", arguments: {} }
  })
});
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const { result, error } = await res.json();
if (error) throw new Error(error.message);
console.log(result.structuredContent.projects);
JS
```

`project_id` が `quartetto` の行が表示されます。ローカルのアドレスは同じ端末からのみ使えます。クラウド上の Dot・Duet・Muse には、[自分の Hub を配信](docs/design/self-hosting.md)してから [MCP コネクタを設定](docs/clients.md)します。

### 4. Worker に依頼する

> Worker はログインユーザーの権限でファイルの変更やコマンドの実行ができます。Claude Code の `bypassPermissions` や Muse の許可カードの自動承認を使う経路があります。最初は自分だけが管理する専用の作業コピーとテスト用プロジェクトで試してください。

この例では実行端末で Codex CLI を使えるようにし、Git の作業コピーと認証を用意します。別のターミナルで次を実行します。Mac ではログイン中のユーザーの launchd、Linux では systemd のユーザーサービスを使います。

```sh
export QT_CONNECTION_FILE="$HOME/.config/quartetto-demo/connection.json"
./quartetto start relay runner
./quartetto status relay runner
```

Console の「マシン」で実行許可と作業先を、「AI」で利用枠を確認し、[最初の依頼](docs/clients.md#mcp-から最初の依頼を送る)を試します。CLI は初期設定、サービス管理、診断に使います。Worker の起動は MCP が受け付けます。

試用後は実行中の作業がないことを確認し、同じ設定で `./quartetto stop relay runner` を実行します。Hub と Console はそれぞれ `Ctrl+C` で終了します。端末鍵とローカルデータは残ります。

## 開発と配布

```sh
pnpm build:mods
pnpm verify
./quartetto audit
```

`pnpm verify` は型検査、静的解析、テスト、生成物の照合を行います。`QT_PRIVATE_WORDS` または `~/.config/quartetto/private-words` があれば、指定した語も検査します。

[開発に参加する](CONTRIBUTING.md) · [脆弱性の報告](SECURITY.md) · [ソースの構成](docs/README.md#ソースの構成) · [公開前の検査](docs/design/release.md) · [運用手順](docs/operations.md)

## ライセンス

[MIT License](LICENSE) © 2026 void2610
