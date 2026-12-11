# Console デザインシステム

Console の見た目の値は、すべて `apps/console/src/styles.css` 冒頭の `:root` にある
**トークン**で定義する。部品のスタイルはトークンを参照し、生の値（色コード・px の
直書き）を書かない。手本の `*.dc.html` と食い違うときは手本が正で、トークンの値を
手本に合わせて直す（部品側を直さない）。

## トークンの層

| 層 | 置き場所 | 内容 |
|---|---|---|
| 色 | `:root`（ライト）と `@media (prefers-color-scheme: dark)` の `:root` | 地・面・文字・線・状態色。スキームで変わる値は両方に置く |
| 尺度 | `:root`（両スキーム共通） | 角丸・文字・行間・太さ・余白（gap）・重なり・動きの時間 |
| 動きの曲線 | CN-28 の `:root` | `--ease-out` / `--ease-in` |

## 色

- 地と面: `--bg` `--card` `--surface` `--sel` `--surface-strong` `--tinted`
- 文字: `--text` `--muted` `--faint`、面に載る文字 `--on-accent`
- 線: `--line` `--line-2` `--line-3`
- 強調: `--accent` `--accent-text` `--accent-dark-text` `--blue-bg` `--bubble`
- 状態: `--green` / `--green-bg`、`--amber` / `--amber-bg` / `--amber-label`、
  `--red` / `--red-bg` / `--red-strong`、`--violet` / `--violet-bg`
- エージェントのロゴ（リソースのアイコン。サービスの実物の色）: `--claude` / `--claude-bg`（Conductor・Claude・Claude API）、
  `--muse-bg`（Muse。ロゴは自前の青のグラデーション）、`--agy-bg`（Antigravity。ロゴは自前の 4 色の塗り）
- セグメント（タブの帯）: `--segment-track`（帯）と `--segment-active`（選択中のピル）。
  選択中は帯より一段明るいピル + 太字 + 濃い文字で示し、未選択同士の間にだけ
  薄い仕切りを置く
- 特殊: `--glass`（メニューの半透明の地）、`--scrim` / `--scrim-soft`（暗幕）、
  `--tint-hover`（hover の薄い塗り）、`--sk` / `--sk-2`（スケルトン）、
  `--code-bg`、`--table-head`、`--grabber`（シートの掴みの棒）、
  `--accent-soft-line`、`--radio-line`、`--decided-divider`（決めた判断の区切り）、
  `--pill-dark`（暗いピル型の知らせ）、`--logo-dot`（ロゴ右下の点。favicon と同値）
- `-fixed`（`--accent-fixed` `--blue-bg-fixed` `--green-fixed`）は**ダークでも同値**の
  ブランド/状態色。プロジェクトの目印の色（`view.ts` の `PROJECT_COLORS`）も同じ組で、
  ライト側トークン `--accent` `--green` `--amber` `--red` `--violet` `--muted` と
  値を一致させる（テストで照合する）。

## 尺度

- 角丸 `--radius-1, 3, 5, 6, 8, 10, 12, 14, 16, 20, 22, 24, 26` と `--radius-full`（丸）。
  新しい値は足さず、近い段を使う
- 文字 `--fs-11 〜 28`、行間 `--lh-14 〜 32`、太さ `--fw-regular/medium/semibold/bold`
- 余白（gap）`--space-2, 4, 5, 6, 8, 10, 12, 14, 16, 18, 20, 22, 28`。
  padding / margin は部品ごとの形の一部として直書きを許すが、同じ形の繰り返しが
  3 か所を超えたらトークン化する
- 重なり `--z-raised (1), --z-raised-2 (2), --z-pop (20), --z-overlay (30),
  --z-sheet (60), --z-dialog (70), --z-ctx-backdrop (79), --z-ctx (80), --z-toast (90)`。
  `z-index: 0` はそのまま書く
- 影 `--shadow`（標準）、`--shadow-card`、`--shadow-chip`、`--shadow-pop`、
  `--shadow-menu`、`--shadow-toast`、`--shadow-sheet-up`、`--shadow-dialog`
- 動きの時間 `--dur-100, 120, 140, 160, 200, 240, 260, 280`。使い分けは CN-28
  （短い 120 / ふつう 200 / 長い 280、入りは ease-out、出は ease-in で 7 割）。
  例外: ずらし（animation-delay の 30/60/90ms）と繰り返しの周期（s の単位）は直書き

## 規則

1. 部品のスタイルに色コード（`#hex` / `rgb()` / `rgba()`）を直書きしない。
   必要になったらトークンを増やしてから参照する
2. `font-size` / `line-height` / `font-weight` / `border-radius` / `gap` /
   `z-index` はトークン参照で書く。例外は 0（`z-index: 0`、`border-radius: 0`）、
   `line-height: 1`、親に対する相対の `font-size: 0.9em`（markdown のコード）だけ
3. 画面の入場で要素を浮かせない（translate / scale を使わない。透明度だけ）。
   動いてよいのは Sheet・メニュー・パネルの開閉など、物の出入りそのもの
4. `prefers-reduced-motion` では位置と大きさの動きを止め、透明度だけを
   `--dur-100` 以内にする
5. 上の規則は `apps/console/test/view.test.tsx` の
   「デザインシステム (トークン)」テストが styles.css を走査して守る
