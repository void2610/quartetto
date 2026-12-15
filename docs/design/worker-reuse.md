# Worker の会話と作業環境

## 1. 会話を引き継ぐ条件

`qt_exec_assign` は Runner の終了済みの会話を同じプロジェクトの別タスクで使う。候補の `operations.reuse` を確認し、`from_lease_id` に正常終了して返却済みの lease、残りに `qt_exec_start` と同じ指示を指定する。元のタスクに条件を足すときは、稼働中に `qt_exec_send` で渡す。

## 2. Hub での予約

Hub はプロジェクト、担当、ホスト、API の提供先、元の実行結果を照合する。[起動](worker-starts.md)と同じ方法でタスクの依頼元、同時実行数、作業場所の排他を判定し、新しい lease と起動依頼をまとめて登録する。`previous_lease_id` の一意制約で一つの会話から複数のタスクを同時に始めることを防ぐ。起動前に取り消した予約は会話を消費しない。

## 3. Runner での再開

Runner は前回の実行記録の依頼 ID、lease、タスク、種別、提供先、作業場所、終了コードを確認する。CLI は前回の実行記録から会話 ID を読み、新しい実行用ディレクトリで新しい指示書を渡す。以前のログと結果は元のタスクに残る。確認が取れない場合は新規の会話を勝手に開始しない。

作業環境の準備、重い作業の容量確認、終了後の片付けはタスクごとに行う。続きの依頼が来るまでホストを占有しない。

## 4. 一体プロセス（companion processes）

`mods/conductor/src/companion-processes.ts` に、Worker と一体のプロセスの種類の定義を集める。

### 4.1 種類の定義

種類は1件の定義（`CompanionKindDef`）で表す。

- `kind`: 種類の名前
- `graceSeconds`: TERM を送ってから KILL するまでの猶予
- `roots(procs, workdir)`: ps の一覧と作業フォルダから、その種類の根の pid を返す

組み込みの種類:

| kind | 根の条件 | 猶予 |
|---|---|---|
| `unity-editor` | 作業フォルダを `-projectPath` に持ち `-launchedByUloop` で開いた Unity のエディター（`-adb2` の AssetImportWorker は根にせず子として拾う） | 30秒 |
| `dev-server` | コマンドに作業フォルダを含み、vite / next / webpack serve / nuxt dev / astro dev など開発用サーバーと分かるプロセス | 5秒 |
| `ios-simulator` | コマンドに作業フォルダを含み、Simulator / simctl / xcodebuild と分かるプロセス | 5秒 |

根が決まったら、種類ごとに子プロセスを親の pid で再帰的にたどって一緒に止める（人間のエディターに付いた worker のように、根でないプロセスの子は拾わない）。

種類を増やすときは定義を1件足して `COMPANION_KINDS` に並べるだけにする。実行時に足すための `registerCompanionKind` も用意する（同名は置き換え）。

### 4.2 閉じ方

`closeCompanionProcesses(run, workdir)` が ps を1回読み、種類ごとに該当を集め、種類ごとの猶予で TERM → 猶予 → KILL のスクリプトを流す。止めた `{kind, pids}` を返す。

`unity-close.ts` は Unity 専用の入口（`uloopUnityPids` / `unityCloseScript` / `closeUloopUnity` は companion 側の実装へ委譲）。`closeCompanionProcesses` は後片付けの段 `companion-processes` が呼ぶ（docs/design/worker-lifecycle.md）。claude-local の lease を閉じても止めても Unity 以外の一体プロセスも止まり、止められなくても close 全体は止めない（失敗は結果の `cleanup` に残る）。
