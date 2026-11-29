# Quartetto

人間が Conductor (Claude Code の mod) だけを見て、複数の Worker に作業を委ねるための仕組み。
設計の正本は設計正典 (15節まで) で、この README は構成と手順の案内だけを書く。

## 構成

- `packages/core` (`@quartetto/core`): Hub と mod と Console で共有する型と検証。
  `src/pure/` は外部依存なしで、mod へコピーされる (MR-02)。
- `apps/hub` (`@quartetto/hub`): Cloudflare Worker `quartetto-hub`。状態と記憶の正本 (D1)。
  マイグレーションは `apps/hub/migrations/` の追加だけ (0001〜0003)。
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
