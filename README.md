# Quartetto

人間が Conductor (Claude Code の mod) だけを見て、複数の Worker に作業を委ねるための仕組み。
設計の正本は設計正典 (15節まで) で、この README は構成と手順の案内だけを書く。

## 構成

- `packages/core` (`@quartetto/core`): Hub と mod と Console で共有する型と検証。
  `src/pure/` は外部依存なしで、mod へコピーされる (MR-02)。
- `apps/hub` (`@quartetto/hub`): Cloudflare Worker `quartetto-hub`。状態と記憶の正本 (D1)。
  マイグレーションは `apps/hub/migrations/` の追加だけ (0001〜0004)。
  Console 向けに `ConsoleApi` (WorkerEntrypoint) を export する (CN-03)。
- `apps/console` (`@quartetto/console`): 人間向けの画面 (15節)。
  Hub とは別の Worker `quartetto-console` で、入口は Cloudflare Access で守り、
  JWT を検証して合わなければ 403 を返す (CN-02)。
  Hub へはサービスバインディングの RPC だけを使い、HUB_TOKEN は持たない (CN-03)。
  書き込みは Conductor への伝言 (`console_messages`) だけ (CN-06)。
- `mods/conductor`, `mods/worker`: Claude Code の mod のソース。
  `plugins/` は生成物で、手で編集しない (MR-01)。`pnpm build:mods` で作り直す。
- `tools/`: `qt-muse` (headless 実行) と `qt-gui-run`。

## Console (15節)

- 画面はスマホ縦の1列で、上から帯 (判断待ち・稼働中・止まっているの数)、判断待ち、
  進行中 (プロジェクトごと、30分以上変化が無いものは「止まっている」)、最近の出来事 (CN-04)。
- 読み取りは RPC の summary / agenda (open) / tasks / leases (最新の worker.status つき) /
  prs (needs_attention) / events (直近30件) (CN-05)。画面は30秒ごとと画面に戻ったときに読み直す。
- Conductor は起床ループで未読の伝言を pick し、`[qt-wake]` で人間の発言として受け取る (CN-08)。
  Conductor 用の受け口は `GET /v1/console/messages?pending=1` と
  `POST /v1/console/messages/:id/pick` (HUB_TOKEN 認証、pick は1回だけ効く) (CN-07)。
- Console だけで Conductor とやり取りできる (FIX-39, CN-12〜CN-18)。
  帯のすぐ下に「Conductor との会話」があり、`console_messages` と `console_replies` を
  時刻順に混ぜた直近50件と、その下に入力欄を出す (CN-14)。人間の伝言には
  「未読」か「受け取り済み hh:mm」を付け、`source` が chat のものには「アプリから」を付ける。
  Conductor の返事は全文を出し、20行を超えるものは先頭20行と「全文を見る」で畳む。
  帯には Conductor の様子 (`conductor_state`) も出し、`heartbeat_at` が5分より古ければ
  「Conductor が止まっている」と目立たせる (CN-15)。
- 伝言はポーリングではなく届いた時点で渡す (CN-12)。Hub の Durable Object
  `ConsoleInbox` (1インスタンス) が待ちを解き、Conductor は
  `GET /v1/console/messages/wait?timeout_s=<1〜55>` (HUB_TOKEN) で待ち受ける。
  mod は session.start から待ち受けを途切れなく続け、返った伝言を pick して
  `[qt-wake]` で起こす。起床ループでの確認 (CN-08) は取りこぼしの保険として残る。
- Conductor の返事は mod が turn.complete のたびに `POST /v1/console/replies` へ
  原文のまま記録し、Console の伝言で起きたターンなら `in_reply_to` を付ける (CN-13)。
  様子は turn.start / turn.complete / 起床ループの各回に `PUT /v1/console/conductor`
  で更新する (CN-15)。人間が Claude のアプリや端末から送った発言も mod が
  `POST /v1/console/messages` (`source: "chat"`、`picked_at` は同じ時刻) で足し、
  会話は1つにまとまる (CN-16)。セッションが変わったら、mod は最初のターンに
  会話の直近20件と前のセッションの id を差し込む (CN-17)。
  Hub 側の追加はマイグレーション 0004 (`console_messages.source`、`console_replies`、
  `conductor_state`) と snapshot の `conversation` / `conductor` だけ (CN-18)。
  RPC のメソッドは増やしていない。
- `qt_agenda_add` は `options` (question_to_human の選択肢) を受け付ける (CN-07)。
- Access の検証に使うチームドメインと aud は Worker の vars
  (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) から読み、公開鍵は
  `<team domain>/cdn-cgi/access/certs` から取る (CN-02)。値の設定と Access の設定は Conductor が行う。

## 手順

```sh
pnpm install --frozen-lockfile
pnpm verify        # typecheck → lint → test → check:generated
pnpm build:mods    # plugins/ を作り直す
pnpm deploy:hub    # Hub のデプロイ (Conductor が行う)
pnpm deploy:console # Console のデプロイ (Conductor が行う。CN-09)
```

デプロイ、wrangler secret、Cloudflare の設定変更は Conductor が行う。
