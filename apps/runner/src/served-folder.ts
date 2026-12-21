// 作業フォルダを共有できないときに lease 専用の複製を作り、終了時に片付ける。
// Runner の ~/Documents/GitHub/quartetto のように、人間の Claude アプリや端末の `claude remote-control` が
// 使っているフォルダでは、Worker の `claude remote-control --spawn session` が「already served」で断られる。
// Remote Control の使用中と、別の作業の変更がある場合のどちらも prepared_workdir で渡す。
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import {
  cloneFolderName,
  projectWorkDirShell,
  runOnLeaseHost,
  workDirArgument,
} from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import { REMOTE_CONTROL_PIDS_SHELL, shellQuote } from "./host-shell.js";
import type { CleanupReason, PrepareResult } from "./lifecycle.js";

/** 別の clone の置き場 ($HOME 基準)。Claude アプリが前の Worker の clone を受け持ちに入れるので、lease ごとに別の clone を作る */
export const SERVED_WORKDIRS_DIR = "$HOME/.local/share/quartetto/workdirs";
/** 消してよい場所かを確かめる形 (この置き場の直下だけを消す) */
const WORKDIR_RE = /\/\.local\/share\/quartetto\/workdirs\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/** lease の控えにある別の clone の絶対パス。無ければ null */
export function preparedWorkdirOf(lease: LeaseWithContext): string | null {
  const dir = lease.lease.external_ref?.prepared_workdir;
  return typeof dir === "string" && dir ? dir : null;
}

/**
 * src (Mac 側のシェルの形) が Remote Control に使われているかを見て、使われていれば dst に clone を用意する。
 * 見分け方:
 * - 端末の `claude remote-control`: 作業フォルダ (cwd) が src のプロセスのうち、Quartetto の Worker
 *   (`--name "qt-lse_…"`) でないもの。cwd は Linux は /proc、Mac は lsof で読む
 * - Claude アプリ (Remote Control の daemon): daemon が ~/.claude/daemon.status.json の
 *   workers[].servedFolder.dir に書く使用中のフォルダ。supervisorPid が生きているときだけ信じる
 * - Claude アプリ (デスクトップの Remote Control): ~/Library/Application Support/Claude/remote-control-state.json
 *   の identities[].folders のうち serve が on のもの。アプリは前の Worker のフォルダも受け持ちに入れる
 */
export function servedFolderPrepareScript(src: string, dst: string): string {
  return [
    "set -e",
    `src="${src}"`,
    `dst="${dst}"`,
    // clone が無ければアダプターの start が理由つきで断る。ここでは何もしない
    'if [ ! -d "$src/.git" ]; then echo QT_SERVED_NONE; exit 0; fi',
    'real=$(cd "$src" && pwd -P)',
    'by=""',
    `for pid in $(${REMOTE_CONTROL_PIDS_SHELL}); do`,
    '  args=$(ps -o args= -p "$pid" 2>/dev/null || true)',
    '  case "$args" in *"qt-lse_"*) continue ;; esac',
    `  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')`,
    '  if [ "$cwd" = "$real" ] || [ "$cwd" = "$src" ]; then by="端末の claude remote-control (pid $pid)"; fi',
    "done",
    'if [ -z "$by" ]; then',
    `  app=$(python3 - "$real" "$src" <<'PYEOF'`,
    "import json, os, sys",
    "wanted = {os.path.realpath(a) for a in sys.argv[1:]}",
    'base = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")',
    "try:",
    '    d = json.load(open(os.path.join(base, "daemon.status.json")))',
    "    os.kill(int(d.get('supervisorPid')), 0)",
    "    for w in (d.get('workers') or {}).values():",
    "        dir = ((w or {}).get('servedFolder') or {}).get('dir')",
    "        if isinstance(dir, str) and os.path.realpath(dir) in wanted:",
    '            print("app")',
    "            sys.exit(0)",
    "except Exception:",
    "    pass",
    "try:",
    '    s = json.load(open(os.path.expanduser("~/Library/Application Support/Claude/remote-control-state.json")))',
    "except Exception:",
    "    sys.exit(0)",
    "for ident in (s.get('identities') or {}).values():",
    "    if (ident or {}).get('serve') != 'on':",
    "        continue",
    "    for key, f in ((ident or {}).get('folders') or {}).items():",
    "        paths = [key] + [p for p in ((f or {}).get('keys') or []) if isinstance(p, str)]",
    "        if any(os.path.realpath(p) in wanted for p in paths):",
    '            print("app")',
    "            sys.exit(0)",
    "PYEOF",
    ")",
    '  if [ "$app" = app ]; then by="Claude アプリの Remote Control"; fi',
    "fi",
    'if [ -z "$by" ]; then echo QT_SERVED_NONE; exit 0; fi',
    'echo "QT_SERVED_BY=$by"',
    // remote の無いリポジトリは、clone で作った変更を戻す先が人間のフォルダしか無いので写さない
    'url=$(git -C "$src" remote get-url origin 2>/dev/null || true)',
    'if [ -z "$url" ]; then echo QT_SERVED_NO_REMOTE; exit 0; fi',
    'mkdir -p "$(dirname "$dst")"',
    // 同じ lease の clone が残っていれば使い回す (書きかけの扱いはアダプターの start が決める)
    "fresh=0",
    'if [ ! -d "$dst/.git" ]; then',
    '  rm -rf "$dst"',
    // 手元の clone から写す (オブジェクトはハードリンクで速い)。remote は本物の origin に向け直す
    '  git clone -q "$src" "$dst"',
    '  git -C "$dst" remote set-url origin "$url"',
    "  fresh=1",
    "fi",
    'git -C "$dst" fetch -q --prune origin',
    // 新しい clone だけ: clone 元の未 push のコミットが origin の reflog に残ると pull --rebase が
    // 分岐点をそこに決めてそのコミットを取り込み済みとみなし落とすので、reflog を空にし、
    // 手元のブランチを GitHub の origin に合わせる。使い回しでは書きかけがあるので触らない
    'if [ "$fresh" = 1 ]; then',
    '  git -C "$dst" reflog expire --expire=now --all',
    '  b=$(git -C "$dst" symbolic-ref --short -q HEAD || true)',
    '  if [ -n "$b" ] && git -C "$dst" rev-parse --verify -q "refs/remotes/origin/$b" >/dev/null; then',
    '    git -C "$dst" reset -q --hard "origin/$b"',
    "  fi",
    "fi",
    'git -C "$dst" submodule --quiet update --init --recursive || true',
    'echo "QT_WORKDIR=$(cd "$dst" && pwd -P)"',
  ].join("\n");
}

/**
 * 別の作業の変更を含まないよう、ローカルのブランチやファイルを引き継がず origin の base から始める。
 * 元フォルダの index にも触れない。接続先や認証情報を含み得る git の出力は Hub に送らない。
 */
export async function prepareCleanFolder(
  caps: Caps,
  lease: LeaseWithContext,
  base: string,
): Promise<PrepareResult | null> {
  const id = lease.lease.id;
  if (!/^[A-Za-z0-9_-]+$/.test(id) || preparedWorkdirOf(lease)) return null;
  const out = await runOnLeaseHost(
    caps,
    lease,
    [
      "set -eu",
      `src=${workDirArgument(lease)}`,
      `base=${shellQuote(base)}`,
      'url=$(git -C "$src" remote get-url origin 2>/dev/null) || exit 0',
      'test -n "$url" || exit 0',
      "export GIT_TERMINAL_PROMPT=0",
      `parent="${SERVED_WORKDIRS_DIR}"`,
      'mkdir -p "$parent"',
      `dst=$(mktemp -d "$parent/clean-${id}-XXXXXX")`,
      'if ! git -C "$src" clone --no-local --quiet --branch "$base" -- "$url" "$dst" 2>/dev/null; then',
      '  rmdir "$dst" 2>/dev/null || true',
      "  exit 0",
      "fi",
      'test "$(git -C "$dst" symbolic-ref HEAD)" = "refs/heads/$base"',
      'git -C "$dst" submodule --quiet update --init --recursive 2>/dev/null',
      'status=$(git -C "$dst" status --porcelain --untracked-files=normal)',
      'test -z "$status"',
      'echo "QT_CLEAN=$(cd "$dst" && pwd -P)"',
    ].join("\n"),
    { timeoutMs: 600_000 },
  );
  const dir = out.match(/^QT_CLEAN=(.+)$/m)?.[1];
  if (!dir || !WORKDIR_RE.test(dir)) return null;
  return {
    external_ref: { prepared_workdir: dir, prepared_workdir_reason: "unrelated_changes" },
    note: "既存の変更を残し、別の作業フォルダを用意しました",
    brief:
      "元の作業フォルダに別の変更があるため、今回は origin の base から複製した作業フォルダを使います。作業はこの複製の中で行ってください。",
  };
}

/** 別の clone を消す。書きかけや未 push のコミットが残っていれば消さずに QT_KEPT を返す */
export function servedFolderCleanupScript(dst: string): string {
  const git = `git -C "${dst}"`;
  return [
    "set -e",
    `if [ ! -d "${dst}" ]; then echo QT_GONE; exit 0; fi`,
    `test ! -L "${dst}" && test -d "${dst}/.git" || exit 1`,
    `changes=$(${git} status --porcelain --untracked-files=normal)`,
    "dirty=0",
    `if [ -n "$changes" ]; then dirty=$(printf '%s\\n' "$changes" | wc -l | tr -d " "); fi`,
    `unpushed=$(${git} rev-list --count HEAD --branches --not --remotes)`,
    'if [ "$dirty" != 0 ] || [ "$unpushed" != 0 ]; then echo "QT_KEPT dirty=$dirty unpushed=$unpushed"; exit 0; fi',
    `rm -rf "${dst}"`,
    "echo QT_REMOVED",
  ].join("\n");
}

/** Remote Control が使っているフォルダなら別の clone を用意して控えに残す。使っていなければ何もしない */
export async function prepareServedFolder(
  caps: Caps,
  lease: LeaseWithContext,
): Promise<string | null | PrepareResult> {
  const src = projectWorkDirShell(lease);
  const name = cloneFolderName(src);
  const out = await runOnLeaseHost(
    caps,
    lease,
    servedFolderPrepareScript(src, `${SERVED_WORKDIRS_DIR}/${name}-${lease.lease.id}`),
    // 初めての clone は大きなリポジトリで時間がかかる
    { timeoutMs: 600_000 },
  );
  // 使っていると読めたときだけ写す。読み違えて写さなくても、アダプターの start が「already served」で断るだけで済む
  const by = out.match(/QT_SERVED_BY=(.*)/)?.[1]?.trim();
  if (!by) return null;
  if (out.includes("QT_SERVED_NO_REMOTE")) {
    return `${src} は ${by} が使っていて、origin が無いため別の作業フォルダへ写せません。Remote Control を止めるか origin を足してから始め直してください`;
  }
  const workdir = out.match(/QT_WORKDIR=(.*)/)?.[1]?.trim();
  if (!workdir || !WORKDIR_RE.test(workdir)) {
    throw new Error(`別の作業フォルダを用意できませんでした: ${out.trim().slice(-300)}`);
  }
  return { external_ref: { prepared_workdir: workdir, prepared_workdir_reason: by } };
}

/** 用意した clone を片付ける。残したときは投げて、exec の結果の cleanup に ok: false で出す */
export async function cleanupServedFolder(
  caps: Caps,
  lease: LeaseWithContext,
  _reason: CleanupReason,
): Promise<string | null> {
  const dir = preparedWorkdirOf(lease);
  if (!dir) return null;
  if (!WORKDIR_RE.test(dir)) throw new Error(`作業フォルダの置き場の外なので消しません: ${dir}`);
  const out = await runOnLeaseHost(caps, lease, servedFolderCleanupScript(dir));
  if (out.includes("QT_GONE")) return `作業フォルダ ${dir} はすでにありません`;
  const kept = out.match(/QT_KEPT dirty=(\d+) unpushed=(\d+)/);
  if (kept) {
    throw new Error(
      `未コミットの変更 ${kept[1]} 件・未 push のコミット ${kept[2]} 件があるため、作業フォルダ ${dir} を残しました`,
    );
  }
  if (!out.includes("QT_REMOVED"))
    throw new Error(`作業フォルダ ${dir} を消せませんでした: ${out}`);
  return `作業フォルダ ${dir} を消しました`;
}
