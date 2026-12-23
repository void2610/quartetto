# 開発に参加する

不具合の報告と提案は Issue で受け付けます。脆弱性は [SECURITY.md](SECURITY.md) の手順で知らせてください。

## 準備

Git、Node.js 24、pnpm 10 を用意し、[ローカルで試す](README.md#ローカルで試す) の手順で Hub と Console を起動します。開発用の設定は `QT_CONNECTION_FILE` で普段の環境と分けてください。

## 変更する

- 構成は [ソースの構成](docs/README.md#ソースの構成)、設計の考え方は [CLAUDE.md](CLAUDE.md) の「作りの原則」にあります。
- 触ったパッケージを `pnpm --filter <パッケージ> test` で確かめ、送る前に `pnpm verify` を流します。
- `mods/` か `packages/core/src/pure/` を変えたら `pnpm build:mods` を実行し、生成物も同じコミットに入れます。
- D1 のスキーマの変更は `apps/hub/migrations/` に `0081` から番号を続けて追加します。
- 使い方や設計が変わるときは、同じ変更で文書も直します。

## 送る

フォークから `main` へ Pull Request を出してください。`verify` が自動で走ります。メンテナーは、通った変更を [CI の手順](docs/design/ci-verify.md) で `main` に入れます。

端末の名前、個人のパス、アカウントの ID、鍵を、コード・テスト・コミットの文・Issue に書かないでください。例には `mac-a` や `example.org` を使います。[公開前の確認](docs/design/release.md) で検査できます。
