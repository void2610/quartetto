# Worker の録画・画像

Worker が報告した録画と画像は Console のタスク詳細から開ける。プロジェクトの MCP 接続では `list_task_artifacts` で成果物を確認する。メディアの取得は Console にログインするか、[Hub 全体を管理する権限](mcp-events.md#console-全体の操作) で `console_media` が許可された接続を使う。

## 置き場

- Hub の Durable Object `MediaStore`（SQLite）1 インスタンスに置く。録画・画像の本体は D1 の外に保存する。
- 録画・画像は 1MB ずつの塊（`media_chunks`）と、形式・大きさ・題・task_id の行（`media`）で持つ。塊を置き終えてから行を置くので、途中で落ちたものは見えない。
- 受ける形式は録画が mp4・webm・mov、画像が png・jpg・webp で、1 本 64MB まで。14 日たったものは DO の alarm が 1 日 1 回消す。

## Hub の API

| 口 | 中身 |
| --- | --- |
| `POST /v1/media?task_id=&name=` | 本体は録画・画像のバイト列。`Content-Type` に形式。`med_` の id と大きさを返す |
| `GET /v1/media/:id` | `Range` に応えて 206 と `Content-Range` を返す。Safari は `bytes=0-1` から少しずつ読むので、要る塊だけを読む |

## 流れ

1. Worker は録画をホストに mp4 で置き、qt-report の `artifacts` に `{"kind": "video", "ref": "<ホストの絶対パス>"}` を書く。画像は png・jpg・webp で置き、`{"kind": "image", "ref": "<ホストの絶対パス>"}` を書く。
2. Runner は完了報告を受けたとき、`video`・`image` の成果物をホストから取り、`POST /v1/media` で上げ、タスクの成果物（種類は報告のまま、ref は Hub の `/v1/media/:id`、`data.host_path` に元のパス、`data.report_key` に報告の鍵）にする。同じ報告の同じ種類・同じ元のパスは上げ直さない。Worker は撮り直した録画・画像を同じパスに置くので、次の報告では同じパスでも上げ直し、Hub は同じタスクの同じ種類・同じ元のパスを最新の 1 件だけ残す。
3. Console の成果物の行は `kind: video` にフィルムの印を付け、押すと Console の `/api/media/:id` を新しいタブで開く。`kind: image` も同じ口で開く。Console の Worker は `Range` を付けたまま Hub の RPC（`media`）へ渡すので、ブラウザの再生画面が少しずつ読んで再生する。Hub の URL を直に開くと認証で断られる。

`console_media` は `id`（`med_` で始まる ID）と `offset`（先頭は 0）を受け取り、最大 24 KiB の `data_base64` と `mime`、`range` を返す。続きは `range` の末尾の次のバイトから読む。
