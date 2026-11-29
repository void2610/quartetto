# qt-muse

Muse の Web 画面 (muse.ai) を mac01 の Chrome で操作する CLI (9.4)。
Conductor と同じ Mac にあり、muse アダプターが ssh を使わずローカルで呼び出す (MU-01)。
既定は headless で動き、ウィンドウは開かない (FIX-31)。

## 使い方

```
qt-muse submit --goal-file <path>   # 指示書を新しいタスクとして送る → {task_url, state}
qt-muse submit --goal <text>        # ファイルの代わりに文面を直接渡す (アダプター用)
qt-muse status --task <url>         # → {state, last_messages, approval_request?, report?}
qt-muse reply --task <url> --text <text>
qt-muse cancel --task <url>
```

出力は標準出力に JSON 1行。終了コードは 0=成功、1=操作の失敗、2=引数の誤り、
3=画面の要素が見つからない (driver_error)。

## mac01 での準備

- Node 24 で `pnpm --filter @quartetto/qt-muse build` し、`dist/cli.js` を
  `qt-muse` として PATH に置く (例: `~/.local/bin/qt-muse` へのシンボリックリンク)。
- 初回だけ人間が手動で muse.ai にログインする。そのときだけ画面ありで起動する:
  `QT_MUSE_HEADFUL=1 qt-muse status --task https://muse.ai/` を実行し、開いた
  ウィンドウでログインする。以後の通常実行は headless でウィンドウは開かない。
  プロファイルは `~/.local/share/qt-muse/profile` に保持され、リポジトリには
  入れない (MU-01)。Playwright が `--use-mock-keychain` で起動するため、ログイン済みの
  プロファイルを別の Mac から写せば、ログインし直さずに使える。
- 画面の要素の指定は `src/selectors.ts` に集約してある (MU-06)。Muse の画面が
  変わったら、まずここを実物に合わせて直す。失敗時はスクリーンショットと HTML が
  `~/.local/share/qt-muse/diagnostics` に保存され、パスが出力に入る。
