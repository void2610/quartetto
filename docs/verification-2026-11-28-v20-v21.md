# §14 追加検証 (2026-11-28): V-20 / V-21

現行版正典の 14.2 にある V-20 と V-21 の検証結果です。

## V-21: Workers の Ed25519 で OpenSSH ユーザー証明書へ署名できるか — 確定（可）

実地で確認しました。

- 一時的なテスト Worker（qt-v21-test、検証後に削除済み）で、リクエストごとに一時 CA を `crypto.subtle.generateKey("Ed25519")` で作り、OpenSSH の証明書形式（PROTOCOL.certkeys）に沿って組み立てたブロブへ `crypto.subtle.sign("Ed25519", ...)` で署名し、ユーザー証明書を発行しました。秘密情報は保持していません（CA は使い捨てで、信頼は検証側が ca_pub で確立）。
- 発行された証明書を `ssh-keygen -L` が正しく読みました（種別・署名 CA・Key ID・有効期間・プリンシパル user・拡張のすべてが意図通り）。
- 決定的な確認として、2台目の Mac 上で一時的な sshd を専用の設定（TrustedUserCAKeys にテスト CA、ポート 22299、システムの sshd 設定には触れていない）で起動し、その証明書でのログインが成功しました（`CERT_LOGIN_OK`）。署名の正しさは OpenSSH 自身の検証を通過しています。
- 同じ組み立てと署名は Node の WebCrypto でも再現しました（Workers と同じ subtle API）。

含み: Hub が証明書を発行する実装は、WebCrypto の Ed25519 と証明書ブロブの組み立てだけで足ります。鍵の保管先（Hub の秘密として CA をどう持つか）は §6.13 の設計側の判断事項です。

## V-20: SSH 中継の端から端まで — 一部確定

- 証明書でのログイン部分は V-21 の検証で実証済みです（Worker が発行した証明書で sshd へログインできる）。
- 中継の輸送部分は V-19（確定・可）の実測が前提です（HTTP の待ち時間と 1MiB の POST が Worker 経由で通る）。
- 残るのは qt-relay そのものの実装を通した結合確認です。`qt-relay connect <Mac の名前>` から Hub 発行の証明書で Conductor の Mac と 2台目の Mac へ入り、切断と再接続までを通す確認は、qt-relay の実装後に行います。M7 の受け入れ条件としての V-20 は、この結合確認をもって完了とします。

## 追記 (2026-11-28 02:37 JST): V-20 の結合確認 (ローカル)

FIX-03 の中継の本体の実装後、2台目の Mac 上で wrangler dev のローカル Hub を使い、結合部を実物で確認した。

- Hub (wrangler dev) の POST /v1/ssh/cert が principal user の証明書を発行し、ssh-keygen -L で読めた
- relay-agent 未接続での POST /v1/relay/<Mac の名前>/open は 503 agent_offline
- relay-agent (QT_RELAY_SSH_PORT で検証用 sshd 22299 へ) 接続後、qt-relay を ProxyCommand にした ssh が Hub 発行の証明書でログインし、コマンド実行と scp の往復が通った
- relay-agent を落として張り直した後も再接続して ssh が通った
- 全体イベントに ssh.cert_issued と relay.open / relay.close が記録された

残るのは本番の Hub (デプロイ後) とクラウドの出口プロキシ越しの確認のみで、前提の通信挙動は V-19 で確定済み。V-20 の判定は「一部確定 (ローカル結合まで可)」とする。
