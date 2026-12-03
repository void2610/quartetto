# Worker の使い回しと一体プロセス

人間の言葉（2026-12-02）:

- 「ワーカーの起動と停止は、コンダクターに一任する。ユニティーをそんなに頻繁に起動したり、止めたりしていても、効率悪いし、ワーカーのコンテキストも無駄になる。」
- 「Unityとワーカーは完全に一体。そのワーカーをどうするかコンダクタが決めろって言ってんの」
- 「設計思想通り、リソース上､どうしても不可能なところだけをハブの仕組みとして守れ」

## 1. いまの問題

- Conductor は作業1件が終わるたびに `qt_exec_close` で Worker を閉じ、次の作業で `qt_exec_start` が新しい Worker を立て直す。
- claude-local では Worker を閉じるとき、その Worker が開いた Unity も一緒に閉じる（`unity-close.ts`、24bfc5c）。そのため作業のたびに Unity が開き直しになり、起動の時間と、Worker が持っていた文脈（開いているプロジェクト、直前の作業の理解）が毎回失われる。

## 2. 原則

- **閉じるか使い続けるかは Conductor の判断**。mod も Hub も「タスクが終わったら閉じる」を決め打ちしない。`qt_exec_close` は残るが、それは Conductor が閉じると決めたときに使う道具であり、終了時の既定の手順ではない。
- **仕組みが強制するのは、リソースの上でどうしても不可能なことだけ**。具体的には次の2つだけであり、どちらも既存の仕組みがすでに守っている。新しく足す使い回しの経路でも、この2つを迂回しない。
  1. Unity の同時実行数の上限（9ef9deb、`unity-budget.ts`）。Mac のメモリに収まらない数を開かせない。
  2. 同じフォルダに Worker は1つ。Hub の lease 取得が `one_lease_per_project` で強制し、claude-local の起動前処理も同じフォルダの remote-control が空くまで待って弾く。
- **Unity と Worker は完全に一体**。Unity に限らず、Worker と一体のプロセス（開発用サーバー、iOS シミュレーターなど）は Worker を閉じるときに一緒に止まる。逆に Worker を使い続ける間は、一体プロセスも開いたままになる。

## 3. `qt_exec_assign`: 終わった Worker への次のタスクの受け渡し

新しい道具 `qt_exec_assign`（`mods/conductor/src/exec-tools.ts`）を足す。

### 3.1 受け渡しの手順

入力は `from_lease_id`（使い回す Worker の lease）と、`qt_exec_start` と同じタスクの内容（`goal` / `acceptance` / `constraints` / `extra` / `branch` / `work_kind` / `model`、任意の `task_id`）。

1. 旧 lease の文脈（lease・executor・project・task）を Hub から読む。プロジェクトと実行先は旧 lease のものに固定する。入力で別の `project_id` / `executor_id` を指定したら検証エラーにする（使い回しは同じプロジェクトの次のタスク専用）。
2. `task_id` が無ければ `qt_exec_start` と同じく goal からタスクを作る。
3. 旧 lease を理由 `reassigned` で返却する。先に返さないと、同じフォルダに Worker は1つという制約（Hub の `one_lease_per_project` と実行先の同時実行数）に新しい lease が引っかかる。
4. 同じ project・executor で新しい lease を取得する。取得そのものが上の2.の制約の強制点であり、使い回しでも迂回しない。
5. 新しい lease の `external_ref` に、旧 lease の `external_ref`（`session_id`・`workdir`・`host_label` など、生きているセッションへの手がかり）を引き継ぎ、`assigned_from_lease_id` に旧 lease の id、`brief_branch` / `brief_pr` / `model` に新しいタスクのものを書く。
6. 指示書（9.1）を新しい lease id・task id・ブランチで組み立て、アダプターの `assign` で同じセッションへ送る。`assign` が無いアダプターでは `send` で送る（cli 系は終わったセッションへの followup 起動、muse はタスクへの返信がそのまま続きの指示になる）。
7. 失敗したら、新しい lease を理由 `assign_failed: …` で返却してエラーを返す（`qt_exec_start` の起動失敗と同じ扱い）。旧 lease は返却済みなので、その Worker をさらに使うなら `qt_exec_start` からやり直す。

### 3.2 アダプターの `assign`

`ExecutorAdapter` に任意の `assign(lease, brief, options)` を足す（`packages/core/src/pure/executor.ts`）。`lease` は新しい lease の文脈で、`external_ref` には旧セッションの手がかりが入っている。

- **claude-local**: セッションは閉じられていないので生きている。まず作業フォルダの汚れを確認し、未コミットの変更があれば `needs_input` で止める（前のタスクの書きかけを切り替えで巻き込まない。`start` の QT_DIRTY と同じ考え方）。汚れが無ければ base を最新にして新しい QT-BRANCH へ切り替え、`send_message` で同じセッションへ指示書を送る。spawn はしないので LaunchAgent も Unity もそのまま。
- **claude-cloud**: `send_message` で同じセッションへ指示書を送るだけ。
- **それ以外**: `assign` を実装しない。exec-tools が `send` で代替する。

### 3.3 Console の見え方

タスク1件に lease 1つ、という見え方は保つ。使い回しても lease はタスクごとに新しく取り直すので、Console のタスク画面には新しいタスクの担当（同じ executor）と経過がこれまでどおり出る。旧タスクの lease は `reassigned` で返却されたものとして残り、新しい lease の `external_ref.assigned_from_lease_id` でたどれる。

### 3.4 Unity の枠を確認しない理由

`qt_exec_start` は開始前に Unity の枠（2.の1）を確認するが、`qt_exec_assign` では確認しない。使い回しでは新しい Unity は開かず、その Worker の Unity はすでに枠の中で数えられている。ここで枠を確認すると、自分の Unity で枠が埋まっている Mac で使い回しまで弾いてしまう。枠の強制は「新しく開く」操作（start）でのみ行う。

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
| `unity-editor` | 作業フォルダを `-projectPath` に持ち `-launchedByUloop` で開いた Unity のエディター（従来の `unity-close.ts` の条件そのまま。`-adb2` の AssetImportWorker は根にせず子として拾う） | 30秒 |
| `dev-server` | コマンドに作業フォルダを含み、vite / next / webpack serve / nuxt dev / astro dev など開発用サーバーと分かるプロセス | 5秒 |
| `ios-simulator` | コマンドに作業フォルダを含み、Simulator / simctl / xcodebuild と分かるプロセス | 5秒 |

根が決まったら、種類ごとに子プロセスを親の pid で再帰的にたどって一緒に止める（人間のエディターに付いた worker のように、根でないプロセスの子は拾わない）。

種類を増やすときは定義を1件足して `COMPANION_KINDS` に並べるだけにする。実行時に足すための `registerCompanionKind` も用意する（同名は置き換え）。

### 4.2 閉じ方

`closeCompanionProcesses(run, workdir)` が ps を1回読み、種類ごとに該当を集め、種類ごとの猶予で TERM → 猶予 → KILL のスクリプトを流す。止めた `{kind, pids}` を返す。

従来の `unity-close.ts` は、この仕組みの Unity 専用の薄い入口として残す（`uloopUnityPids` / `unityCloseScript` / `closeUloopUnity` は companion 側の実装へ委譲）。`closeCompanionProcesses` は後片付けの段 `companion-processes` が呼ぶ（docs/design/worker-lifecycle.md）。claude-local の lease を閉じても止めても Unity 以外の一体プロセスも止まり、止められなくても close 全体は止めない（失敗は結果の `cleanup` に残る）。

## 5. Conductor の判断指針

CLAUDE.md の Conductor の判断指針に1行足す: Worker を使い続けるか閉じるかは Conductor が決める。仕組み側に「終わったら閉じる」「何件まで使い回す」のような決め打ちは入れない。

## 6. テスト

- `mods/conductor/test/worker-reuse.test.ts`
  - `qt_exec_assign`: 旧 lease の返却、新しい lease の取得と担当（executor）の一致、`external_ref` へセッションの引き継ぎと `assigned_from_lease_id` の記録、同じセッションへ新しい QT-LEASE / QT-TASK の指示書が送られること、別のプロジェクトの指定はエラー、assign の失敗で新しい lease が返却されること。
  - companion: Unity・開発用サーバー・iOS シミュレーターの根と子の検出、人間の Unity を拾わないこと、種類の定義を足すと検出と後片付けに効くこと、TERM → KILL の順序。
- 既存の `unity-close.test.ts` は委譲後もそのまま通ること。
