# Mac (Conductor の Mac / 2台目の Mac) の準備手順

quartetto の SSH 中継 (6.13) を各 Mac で使うための、人間が行う準備の手順です。
設定そのものは nix-config の `nix-darwin/modules/quartetto-relay.nix` が宣言的に
管理します (RL-08)。ここに書くのは、そのモジュールだけでは賄えない人間の作業です。

## 1. モジュールを有効にする

nix-config で `darwin-rebuild switch --flake .#server` (Conductor の Mac) または `.#game` (2台目の Mac)
を実行します。モジュールは次を行います。

- リモートログイン (sshd) を launchctl で有効にし、22番ポートが開いたことを確かめる
- CA の公開鍵 `/etc/ssh/quartetto_ca.pub` と sshd のドロップイン
  `/etc/ssh/sshd_config.d/200-quartetto.conf` (TrustedUserCAKeys) を置く
- sops のトークンを `/run/secrets/quartetto_relay_token_<ホスト>` に置く
- 中継エージェントを launchd のユーザーエージェントとして常駐させる

## 2. sops にトークンを追加する

`secrets/common.yaml` に `quartetto_relay_token_<Mac の名前>`（Conductor の Mac と 2台目の Mac の分）
を追加します。値は Hub のシークレット RELAY_AGENT_TOKENS に登録した JSON の
Mac ごとの値と一致させます。追加したら darwin-rebuild switch をもう一度実行します。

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

- `ssh <Mac の名前>`（Conductor の Mac・2台目の Mac のどちらも）が証明書で入れること (Conductor 側の RL-07 が証明書を用意する)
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
