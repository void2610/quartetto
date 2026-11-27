# Mac (mac01 / mac02) の準備手順

quartetto の SSH 中継 (6.13) を各 Mac で使うための、人間が行う準備の手順です。
設定そのものは nix-config の `nix-darwin/modules/quartetto-relay.nix` が宣言的に
管理します (RL-08)。ここに書くのは、そのモジュールだけでは賄えない人間の作業です。

## 1. モジュールを有効にする

nix-config で `darwin-rebuild switch --flake .#server` (mac01) または `.#game` (mac02)
を実行します。モジュールは次を行います。

- リモートログイン (sshd) を launchctl で有効にし、22番ポートが開いたことを確かめる
- CA の公開鍵 `/etc/ssh/quartetto_ca.pub` と sshd のドロップイン
  `/etc/ssh/sshd_config.d/200-quartetto.conf` (TrustedUserCAKeys) を置く
- sops のトークンを `/run/secrets/quartetto_relay_token_<ホスト>` に置く
- 中継エージェントを launchd のユーザーエージェントとして常駐させる

## 2. sops にトークンを追加する

`secrets/common.yaml` に `quartetto_relay_token_mac01` と `quartetto_relay_token_mac02`
を追加します。値は Hub のシークレット RELAY_AGENT_TOKENS に登録した JSON の
Mac ごとの値と一致させます。追加したら darwin-rebuild switch をもう一度実行します。

## 3. CA の公開鍵を差し替える

`nix-darwin/files/quartetto_ca.pub` は仮の鍵 (placeholder) です。CA を作ったら
(12.1: 自分の Mac で `ssh-keygen -t ed25519` で作り、秘密鍵は Workers の
シークレット SSH_CA_PRIVATE_KEY に登録して手元のファイルは消す)、その公開鍵で
このファイルを差し替えて darwin-rebuild switch を実行します。

## 4. SSH のセッションにフルディスクアクセスを与える (FIX-19)

SSH で入ったセッションは、macOS のプライバシー保護 (TCC) により
`~/Documents` などの保護されたフォルダを読めません。quartetto のリポジトリは
`~/Documents/GitHub` にあるため、この権限が無いと SSH 越しの作業が失敗します。
GUI の設定が要るため、darwin-rebuild では自動化できません。各 Mac で一度だけ行います。

1. システム設定を開き、「プライバシーとセキュリティ」→「フルディスクアクセス」を開く
2. 「+」を押し、`Cmd + Shift + G` で `/usr/libexec/sshd-keygen-wrapper` を指定して追加する
   (これが sshd の実体で、SSH セッションはこのプログラムの権限で動く)
3. 追加した項目のスイッチを入れる
4. SSH で入り直し、`~/Documents/GitHub/quartetto` が読めることを確かめる

## 5. 確認

- `ssh mac01` / `ssh mac02` が証明書で入れること (Conductor 側の RL-07 が証明書を用意する)
- 中継エージェントのログ `~/Library/Logs/quartetto-relay-agent.log` に接続の記録があること
