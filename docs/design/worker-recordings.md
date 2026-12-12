# Worker の録画・画像

人間は Worker の録画を、Conductor の手を通らずに Console のタスクから再生し、画像も同じ口で開く。受け渡しに Conductor の呼び出しは使わないが、届いた録画は Conductor が自分でコマを抜いて見て、画像は手元に落として見る（Worker が選んだコマだけでは崩れが抜け落ちる）。

## 置き場

- Hub の Durable Object `MediaStore`（SQLite）1 インスタンスに置く。D1 は 1 つあたり 500MB が上限で Hub の本体のデータと取り合うため、録画・画像は D1 に置かない。
- 録画・画像は 1MB ずつの塊（`media_chunks`）と、形式・大きさ・題・task_id の行（`media`）で持つ。塊を置き終えてから行を置くので、途中で落ちたものは見えない。
- 受ける形式は録画が mp4・webm・mov、画像が png・jpg・webp で、1 本 64MB まで。14 日たったものは DO の alarm が 1 日 1 回消す。

## 口

| 口 | 中身 |
| --- | --- |
| `POST /v1/media?task_id=&name=` | 本体は録画・画像のバイト列。`Content-Type` に形式。`med_` の id と大きさを返す |
| `GET /v1/media/:id` | `Range` に応えて 206 と `Content-Range` を返す。Safari は `bytes=0-1` から少しずつ読むので、要る塊だけを読む |

認証は Hub のほかの口と同じ。Muse の鍵では使えない（Muse は録画・画像を実行先に置き、mod が上げる）。

## 流れ

1. Worker は録画を実行先に mp4 で置き、qt-report の `artifacts` に `{"kind": "video", "ref": "<実行先の絶対パス>"}` を書く。画像は png・jpg・webp で置き、`{"kind": "image", "ref": "<実行先の絶対パス>"}` を書く。
2. mod は済みの報告を受けたとき、`video`・`image` の成果物を実行先から取り、`POST /v1/media` で上げ、タスクの成果物（種類は報告のまま、ref は Hub の `/v1/media/:id`、`data.host_path` に元のパス、`data.report_key` に報告の鍵）にする。同じ報告の同じ種類・同じ元のパスは上げ直さない。Worker は撮り直した録画・画像を同じパスに置くので、次の報告では同じパスでも上げ直し、Hub は同じタスクの同じ種類・同じ元のパスを最新の 1 件だけ残す。
3. Console の成果物の行は `kind: video` にフィルムの印を付け、押すと Console の `/api/media/:id` を新しいタブで開く。`kind: image` も同じ口で開く。Console の Worker は `Range` を付けたまま Hub の RPC（`media`）へ渡すので、ブラウザの再生画面が少しずつ読んで再生する。Hub の URL を直に開くと認証で断られる。
4. Conductor は `qt_video_frames`（media の id か URL、`from_frame`・`to_frame`、`crop`）で録画からコマを抜く。mod は録画を `~/.cache/quartetto/video-frames` に取り、選んだコマ（16 コマを超えると等間隔に間引く）を全体のまま 4 列に並べた一覧画像を作ってパスを返す。画像の media を渡したら、コマを抜かずにその画像を同じ置き場に落としてパスを返す。
5. Conductor がその一覧画像・落とした画像を Read で開くと、mod は録画・画像の成果物の `data.conductor_viewed_at` に時刻を書く。Hub に置くので、起動し直しても見直しを求めない。
6. mod は `qt_exec_send`・`qt_exec_close`・`qt_exec_assign`・`qt_task_accept` の前に、そのタスクの録画で `conductor_viewed_at` の無いものを数え、あれば題と id を挙げて断る。承認のボタンを押すだけの送りは止めない。関門を入れる前に届いた録画は数えない。
