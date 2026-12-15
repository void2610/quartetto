# Mac で SSH 中継と Runner を使う準備

## 1. モジュールを有効にする

nix-config で `darwin-rebuild switch --flake .#server` (Conductor の Mac) または `.#game` (Runner の Mac) を実行します。`nix-darwin/modules/quartetto-relay.nix` が SSH 中継を設定します。

- リモートログイン (sshd) を有効にし、22 番ポートの接続を確かめる
- CA の公開鍵 `/etc/ssh/quartetto_ca.pub` と sshd の設定 `/etc/ssh/sshd_config.d/200-quartetto.conf` (TrustedUserCAKeys) を置く
- 中継エージェントをログインユーザーの LaunchAgent として常駐させる

## 2. 接続先と用途別の鍵を登録する

[接続先と鍵](design/connections.md) の手順でホストごとに招待を発行し、該当する Mac で引き換えます。中継には `relay`、Conductor や `qt-relay` には `hub` を使います。

```sh
qt-connection join ./relay.invite
qt-connection join ./hub.invite
qt-connection check relay
qt-connection check hub
```

Runner の Mac は同じ手順で `runner` の招待を引き換え、`qt-connection check runner` で確認します。`qt-request` を使う端末には別途 `request` を発行します。共通設定が外部の鍵を参照している場合は `join <招待ファイル> --migrate` を使います。接続を確認したら、招待ファイルを削除します。

## 3. CA の公開鍵を差し替える

`nix-darwin/files/quartetto_ca.pub` は仮の鍵 (placeholder) です。CA を作ったら
(12.1: 自分の Mac で `ssh-keygen -t ed25519` で作り、秘密鍵は Workers の
シークレット SSH_CA_PRIVATE_KEY に登録して手元のファイルは消す)、その公開鍵で
このファイルを差し替えて darwin-rebuild switch を実行します。

## 4. リモートユーザにフルディスクアクセスを許可する (FIX-19)

SSH で入ったセッションは、macOS のプライバシー保護 (TCC) により
`~/Documents` などの保護されたフォルダを読めません。quartetto のリポジトリは
`~/Documents/GitHub` にあるため、この許可が無いと SSH 越しの作業が失敗します。
GUI の設定が要るため、darwin-rebuild では自動化できません。各 Mac で一度だけ行います。

1. システム設定を開き、「一般」→「共有」を開く
2. 「リモートログイン」の右にある ⓘ を押す
3. 「リモートユーザにフルディスクアクセスを許可」をオンにする
4. SSH で入り直し、`ls ~/Documents` が通ることを確かめる

## 5. 確認

- `ssh <Mac の名前>`（Conductor と Runner の各 Mac）が証明書で入れること (Conductor 側の RL-07 が証明書を用意する)
- 中継エージェントのログ `~/Library/Logs/quartetto-relay-agent.log` に接続の記録があること

## 6. claude-local (M7) の前提

Conductor の claude-local アダプター (9.3) が Worker を起動できるよう、各 Mac で
次を用意します。Worker は普段のフォルダ `~/Documents/GitHub/<repo>` でそのまま
作業します (R-38。worktree は作りません)。起動そのもの (作業ブランチの用意、LaunchAgent
の登録と解除、作業フォルダの信頼の事前承認) はアダプターが SSH 越しに行うため、
人間の作業はこの前提だけです。

- claude CLI にログインしておくこと。認証は GUI セッションのキーチェーンにあり、
  SSH セッションでは `claude auth status` が未ログインになるため、ターミナルで
  `claude auth login` を済ませておく
- 4 節のリモートユーザへのフルディスクアクセス許可 (SSH 越しに `~/Documents/GitHub`
  のリポジトリを操作するため)
- 対象リポジトリが `~/Documents/GitHub/<repo>` にチェックアウトされていること
