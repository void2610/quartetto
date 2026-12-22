# Console

Console は、マシンの今の状態、AI の残り、Quartetto 自体が動いているかを見て、設定を変えるための画面。Hub に接続し、Dot・Duet・Muse のどれを使っていても同じ内容を表示する。

作業の依頼、進み具合の確認、質問への返事、結果とレビュー待ちの管理は対話エージェントの仕事で、Console には置かない。依頼は [MCP コネクタ](../../clients.md) から送る。

## 画面の構成

| URL の末尾 | 画面 | 分かること・できること |
| --- | --- | --- |
| `#/` | 概況 | 全マシンのメモリの箱、AI の残り、Quartetto の状態 |
| `#/machines` · `#/machines/:id` | マシン | 1 台ごとの使用状況、動いている重いもの、Quartetto の見込み、作業フォルダ |
| `#/ai` | AI | 枠ごとの残り、使うかどうか、Claude API の提供先 |
| `#/quartetto` | Quartetto | 依頼が届く道筋、無料枠の 7 日分、始められなかった依頼 |
| `#/settings` | 設定 | マシン、AI、プロジェクト、接続用の鍵 |

画面はサイドバーから、スマホでは下のタブから切り替える。知らない URL では概況を開く。「概況」の数字は、次のように手を打った方がよいことの件数で、項目に触れると内容が出る。

- マシンのメモリが足りない、またはディスクの空きが少ない
- マシン・Runner・Muse のブラウザにつながらない
- 今日の無料枠の使用が 70% を超えた
- AI の残りを測る Monitor が止まっている

AI の残りが少ないことは故障ではないので数えない。「作業を受ける」をオフにしたマシンも数えない。

## マシンの読み方

箱の幅が物理メモリで、中の荷物が使われている量を表す。灰色は OS とアプリ、色のついた荷物は Unity などの重い作業。紫は CI、緑は AI、青は手元で開いたもの。斜線は空き。

| 値 | 決め方 |
| --- | --- |
| 使っているメモリ | 物理メモリのうち、使用中・固定・圧縮のページ。スワップに出た分は箱に入れず、別の数字で出す。物理メモリの半分を超えたら黄色にする |
| 重い作業のメモリ | Mac では `footprint` の値。圧縮やスワップに出た分も含むので、`ps` の値より大きい |
| 足りないメモリ | 重い作業と OS の最低限 (2 GB) の合計が、物理メモリを超えた分。箱の下に赤い線で示す |
| CPU | 直近 1 分の負荷をコアの数で割る。100% を超えた分は順番待ち |
| だれが開いたか | `_work/` の下で動いていれば CI、ssh 越しに開かれていれば AI、ほかは手元 |

Runner は 1 分ごとに測り、作業フォルダの確認と一緒に Hub へ送る。送るのは数と作業フォルダの名前だけで、パスは送らない。WSL の Runner は仮想マシンではなく Windows の値を測る。確認が 150 秒以上届かないマシンは、古い値を出さずに最後の応答の時刻を示す。

「Quartetto の見込み」は、新しい Unity を受けるかを決める [見積もり](../agents-hosts.md) で、実際の使用量とは別の値になる。違いが分かるように、動いている Unity の実際の使用量を並べる。

## AI の残り

割合と帯の長さは、使った量ではなく残りで表す。5 時間・7 日・追加の枠の列に、戻る時刻か残量を添える。契約によって枠の種類が違うので、測れた枠だけを出す。測定に失敗したときと、定期報告が 2 回分途絶えたときは、その理由を右端に出す。

Claude API は使った分だけ払う契約で、残りの割合は無い。提供先は上から順に使う。

## Quartetto の状態

「つながり」は、対話エージェントと GitHub から Hub を通ってマシンへ届くまでの道筋と、それぞれの最後の時刻を示す。

棒グラフは、Hub を置いている Cloudflare アカウント全体の 1 日ごとの使用量で、点線が無料枠。Monitor が 15 分ごとに測る。測るには [監視の設定](../self-hosting.md#無料枠の使用量を測る) が要る。

「始められなかった依頼」は、この 7 日に起動まで進まなかった依頼を理由ごとに数える。取り消した依頼は含めない。

## 実装とデータの流れ

ブラウザは Console Worker の同一オリジンの API を呼び出し、Console Worker がサービスバインディングで Hub に接続する。配信時は Cloudflare Access、[ローカル開発](../self-hosting.md#ローカル開発) では起動ごとのログイン情報を使う。対話エージェントから同じ値を読むときは `console_status` と `console_refusals` を使い、[Console 操作の許可](../mcp-events.md) が必要。

- `client.tsx` が `/api/status` を読み、Hub の変更の知らせか 1 分の経過で読み直す。隠れたタブでは読まない。
- `app.tsx` が枠と画面の切り替え、`machines.tsx`・`ai.tsx`・`quartetto.tsx`・`settings.tsx` が各画面を描く。
- 値の読み方は `status-view.ts` と、core の [`machine.ts`](../../../packages/core/src/pure/machine.ts) だけが決める。
- Hub の `console-status.ts` はタスクの表を読まない。最後の依頼や通知の時刻は 1 行だけ読む。
- Worker の [録画と画像](../worker-recordings.md) は、画面には並べず `/api/media/:id` のリンクで開く。

## 表示と操作のテスト

リポジトリのルートから実行する。ブラウザは `CHROMIUM_PATH`、`/usr/bin/chromium`、インストール済みの Chrome の順で探す。

```sh
pnpm --filter @quartetto/console test
pnpm --filter @quartetto/console build
node tools/console-shot/sample.mjs /tmp/quartetto-console-sample
```

`sample.mjs` は合成データで実際のビルドを開き、画面幅・配色・空の状態を変えて表示と操作を検証する。Hub や実行端末には接続しない。[色と余白の規則](design-system.md) も参照。

ローカルの Hub と Console が動いている場合は、`./quartetto dev console` が表示したログイン用 HTML のパスを `LOGIN_HTML` に指定すると、その環境の画面を保存できる。ファイルと画像には認証情報や実データが含まれる可能性がある。公開用の画像には合成データを使う。

```sh
node tools/console-shot/shot.mjs "$LOGIN_HTML" /tmp/quartetto-console-local
```
