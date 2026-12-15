# qt-gui-run

Mac の GUI セッションでコマンドを1回だけ動かす補助スクリプト (FIX-27)。
SSH のセッションではログインキーチェーンが使えず、xcodebuild の署名
(「User interaction is not allowed」) と claude CLI の認証が失敗する。
`launchctl bootstrap gui/<uid>` で一度だけ動く LaunchAgent として
動かすことで、GUI セッションのキーチェーンが使える。

## 使い方

```
qt-gui-run [--label <label>] [--workdir <dir>] [--stdout <path>]
           [--stderr <path>] [--env KEY=VALUE ...] [--timeout <秒>]
           [--keep] -- <コマンド...>
```

- 終わるまで待ち、終了コードはコマンドのものをそのまま返す
- 終了コードと出力は `~/.local/share/qt-gui-run/<label>/` に残る
  (`exit`、`out.log`、`err.log`)。`--stdout` / `--stderr` で変更できる
- 終わったら LaunchAgent を外し (bootout)、plist を消す。結果のファイルは残す
- 同じラベルの plist が残っている場合は二重に起動しない
- `--keep` は登録と起動だけを行う (待ちも後片付けもしない)。
  claude-local の常駐ホストのように、起動した側が終了まで責任を持つ場合に使う

例:

```
qt-gui-run -- xcodebuild -version
```

診断などで出力を保存しない場合は `@quartetto/qt-gui-run/system` の `captureGuiCommand` を使う。
一時ディレクトリで起動し、終了コードが 0 の場合だけ標準出力を返す。
失敗した場合も一時ファイルを削除する。

## 配布

作業コピーでは `pnpm install --frozen-lockfile` を実行した後、`tools/instance/bin/qt-gui-run` を使う。
Nix を使う場合は `packages.aarch64-darwin.qt-gui-run` を実行先の Mac にインストールする。
