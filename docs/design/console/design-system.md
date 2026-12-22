# Console デザインシステム

共通のデザイントークンは `apps/console/src/styles.css` にある。画面の枠と、マシン・AI・Quartetto・設定の部品は `screens.css` に置き、色は共通トークンを参照する。変更後は [実装を使った表示確認](README.md#表示と操作のテスト) でライト・ダーク両方と狭い画面を確認する。

## トークンの層

| 層 | 置き場所 | 内容 |
|---|---|---|
| 色 | `:root`（ライト）と `@media (prefers-color-scheme: dark)` の `:root` | 地・面・文字・線・状態色。スキームで変わる値は両方に置く |
| 尺度 | `:root`（両スキーム共通） | 角丸・文字・行間・太さ・余白（gap）・重なり・動きの時間 |
| 動きの曲線 | `:root` | `--ease-out` / `--ease-in` |

## 色

- 地と面: `--bg` `--card` `--surface` `--sel` `--surface-strong`
- 文字: `--text` `--muted` `--faint`、面に載る文字 `--on-accent`
- 線: `--line` `--line-2`。ダークでは半透明なので、色の付いた面に重ねると下の色が透ける
- 強調: `--accent` `--accent-text` `--blue-bg` `--blue-label`
- 状態: `--green` / `--green-bg`、`--amber` / `--amber-bg` / `--amber-label`、`--red` / `--red-bg` / `--red-text`、`--violet` / `--violet-bg`
- エージェントのロゴ（サービスの実物の色）: `--claude` / `--claude-bg`、`--muse-bg`、`--agy-bg`
- セグメント（マシンの切り替え）: `--segment-track`（帯）と `--segment-active`（選択中のピル）。選択中は帯より一段明るいピルで示す

状態の色は `data-tone` で決める。`ok` は地の色のまま、`warn` は黄、`bad` は赤、`off` は灰。文字・帯・印で同じ意味に使い、色だけに頼らず言葉も添える。マシンの箱の荷物は `data-kind` で、`ci` は紫、`ai` は緑、`local` は青、`os` は灰にする。

プロジェクトの目印の色は `project-mark.tsx` の `PROJECT_COLORS` にあり、ライト側の状態色とそろえる。

## 尺度

- 角丸 `--radius-*`、文字 `--fs-*`、行間 `--lh-*`、太さ `--fw-*`、余白（gap）`--space-*`、重なり `--z-*`、影 `--shadow-*`、動きの時間 `--dur-*`。新しい値は足さず、近い段を使う
- `screens.css` の部品は、寸法を px で直接書いてよい。色はトークンだけを使う
- 動きは短い 120ms・ふつう 200ms・長い 280ms。入りは ease-out、出は ease-in で 7 割にする

## 規則

1. 部品のスタイルに色コード（`#hex` / `rgb()` / `rgba()`）を直書きしない。
   必要になったらトークンを増やしてから参照する
2. 画面の組み替えは、画面の幅でなく中身の表示領域の幅（`page` の container query）で決める
3. 画面の入場で要素を浮かせない（translate / scale を使わない。透明度だけ）。
   動いてよいのは Sheet・メニュー・パネルの開閉など、物の出入りそのもの
4. `prefers-reduced-motion` では位置と大きさの動きを止め、透明度だけを
   `--dur-100` 以内にする
5. テーマの地の色の明暗は `apps/console/test/theme-tokens.test.ts` が確かめる
