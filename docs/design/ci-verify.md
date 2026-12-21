# CI の確認

Quartetto 自身の開発では [ローカルの検証](../../README.md#開発と配布) に `pnpm verify` を使う。ここでは、Runner が [運用リポジトリ](connections.md#運用するリポジトリ) のコミットを検査するときに使う GitHub Actions と Hub の連携を扱う。

## 実行の流れ

1. `apps/runner/src/verify-ci.ts` が対象コミットの SHA を確定し、Hub の `GET /v1/ci/verify` にリポジトリと SHA を指定して結果を照会する。
2. 未実行なら `verify/<40 桁の SHA>` を一時ブランチとして push する。同じコミットについて結果を待っている間は開始を繰り返さない。
3. [verify ワークフロー](../../.github/workflows/verify.yml) が `verify/**` への push で動く。インストール、型検査、lint、テスト、生成物と公開前の検査を順に行う。GitHub の webhook を通して Hub に記録が届く。
4. 次の照会で同じ SHA の結果を確認する。push や配信時の検査では、`passed` なら通過し、未確定または失敗なら理由を返す。結果が確定した一時ブランチは片付ける。

## Worker の報告

`apps/runner/src/report-ci.ts` は、運用リポジトリのコミットを含む終了報告で CI を確認する。報告したコミットが作業ブランチの先頭に含まれていればその先頭を、確認できなければ報告のコミットを対象にする。別のリポジトリの結果とは混ぜない。

- 実行中は確認を継続する。起動した作業の進捗は `get_worker_run` で確認する。
- 失敗時は `needs_input` として、失敗した job とログ末尾を示す。実行ホストの `gh` で詳細を取得できない場合は Hub の記録を使う。
- 通過時はほかの [終了条件](worker-lifecycle.md) も確認して報告する。

未確定のままなら、GitHub Actions の対象ブランチと SHA、ワークフローの実行状況、GitHub App の webhook 配信、Hub の記録を順に照合する。手元の試験結果を Hub の結果に置き換える処理はない。

テストは `apps/runner/test/verify-ci.test.ts`、`apps/runner/test/report-ci.test.ts` と `apps/hub/test/github.test.ts` にある。
