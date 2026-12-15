import {
  type GuardDecision,
  type ToolCallLike,
  bashCommand,
  commandWords,
  deny,
  deploymentArgs,
  inputString,
  splitCommandSegments,
} from "./guard-context.js";
// --- G-10: 生成物の直接変更は拒否 (MR-01) ---
export function checkG10(call: ToolCallLike): GuardDecision | null {
  if (!["Write", "Edit", "NotebookEdit"].includes(call.tool)) return null;
  const path = inputString(call.input, "file_path") || inputString(call.input, "notebook_path");
  if (
    path.includes("/plugins/quartetto-conductor/") ||
    path.includes("/plugins/quartetto-worker/") ||
    path.includes("/plugins/")
  ) {
    return deny(
      "生成物は直接編集できません。mods/ のソースを直して pnpm build:mods を実行すること (G-10, MR-01)",
    );
  }
  return null;
}

// --- G-12: wrangler secret の書き込み系は常に拒否 ---
export function checkG12(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  if (!command) return null;
  for (const segment of splitCommandSegments(command)) {
    const words = deploymentArgs(segment);
    if (words[0] !== "wrangler") continue;
    if (
      (words[1] === "secret" && ["put", "delete", "bulk"].includes(words[2] ?? "")) ||
      words.some((w) => w === "--secrets-file" || w.startsWith("--secrets-file="))
    )
      return deny("wrangler secret は人間の手で設定すること (G-12)");
  }
  return null;
}

// --- G-16: エージェントを下ろした時点で子ごと殺され当てる途中で止まるので、Conductor の子として走らせない ---
const REBUILD_ACTIONS = ["switch", "activate"];
const UNLOAD_ACTIONS = ["bootout", "unload", "remove", "disable"];
const G16_REASON =
  "Conductor から常駐プロセスを停止すると、作業の途中で監視や Worker の管理が止まります。自分の再起動は qt_conductor_restart_request で予約し、タスクの中断は対象の Worker を指定してください (G-16)";
const G16_KICKSTART_REASON =
  "Conductor のターンの中で自分のジョブ (org.nixos.quartetto-conductor) を launchctl kickstart すると、ターンが途中で殺されて止まったままになります。ssh 越し、ラベルを変数で渡す形、その中身を持つスクリプトを書いて流す形も同じです。起動し直すときは qt_conductor_restart_request で予約し、ターンを終えること。見張りがターンの終わりの後に起動し直します (G-16)";

/** ssh 越しや引用符の中でも launchctl を見つけられるよう、語の前後の引用符などを外す */
function bareWord(word: string): string {
  return word.replace(/^['"`(]+/, "").replace(/['"`);]+$/, "");
}

function launchctlAction(line: string, actions: string[]): string | null {
  const words = line.split(/\s+/).map(bareWord);
  const at = words.findIndex((w) => w.split("/").pop() === "launchctl");
  if (at < 0 || !actions.includes(words[at + 1] ?? "")) return null;
  // gui/$(id -u) や $UID のような利用者の番号は変数でもよい。読めないのはラベルの変数だけ
  return words
    .slice(at + 2)
    .join(" ")
    .replace(/\$\(id -u\)|\$\{?(uid|UID)\}?/g, "");
}

/** launchctl の下ろしが quartetto のエージェントか、どれを下ろすか読めない (変数の) ものか */
function unloadsQuartettoAgent(line: string): boolean {
  const words = line.trim().split(/\s+/).map(bareWord);
  const first = words.find(
    (w) => w !== "sudo" && w !== "env" && !w.includes("=") && !w.startsWith("-"),
  );
  if (first?.split("/").pop() === "quartetto" && words[words.indexOf(first) + 1] === "stop")
    return true;
  const systemctl = words.findIndex((w) => w.split("/").pop() === "systemctl");
  if (systemctl >= 0) {
    const args = words.slice(systemctl + 1);
    const jobs = args.filter((w) =>
      /^(?:org\.nixos\.quartetto-|io\.quartetto\.[\w-]+\.)(?:conductor|runner|monitor|relay(?:-agent)?)(?:\.service)?$/.test(
        w,
      ),
    );
    if (jobs.length && args.some((w) => ["stop", "disable", "mask", "kill"].includes(w)))
      return true;
    if (jobs.some((w) => /conductor(?:\.service)?$/.test(w)) && args.includes("restart"))
      return true;
  }
  const targets = launchctlAction(line, UNLOAD_ACTIONS);
  if (targets === null) return false;
  // 各作業の終了処理で、リースに紐づくジョブだけを下ろす必要がある
  return (
    targets.replace(/\bio\.quartetto\.host-[\w-]+(?=\s|$)/g, "").includes("quartetto") ||
    targets.includes("$")
  );
}

/** kickstart が Conductor 本体を指すか、ラベルが変数で読めないものか。別のラベルは通す */
function kickstartsConductor(line: string): boolean {
  const targets = launchctlAction(line, ["kickstart"]);
  if (targets === null) return false;
  // -watch のような別のラベルまで止めないよう、本体のラベルの直後で区切る
  return (
    /(?:org\.nixos\.quartetto-|io\.quartetto\.[\w-]+\.)conductor(?![-\w])/.test(targets) ||
    targets.includes("$")
  );
}

function writtenText(call: ToolCallLike): string {
  const path = inputString(call.input, "file_path");
  if (path.endsWith(".md")) return "";
  if (call.tool === "Write") return inputString(call.input, "content");
  if (call.tool === "Edit") return inputString(call.input, "new_string");
  return "";
}

export function checkG16(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  for (const segment of command ? splitCommandSegments(command) : []) {
    const words = segment.split(/\s+/);
    const rebuild = words.findIndex((w) => w.split("/").pop() === "darwin-rebuild");
    const rebuilds =
      rebuild >= 0 && words.slice(rebuild + 1).some((w) => REBUILD_ACTIONS.includes(w));
    if (kickstartsConductor(segment)) return deny(G16_KICKSTART_REASON);
    if (rebuilds || unloadsQuartettoAgent(segment)) return deny(G16_REASON);
  }
  const written = writtenText(call).split("\n");
  if (written.some(kickstartsConductor)) return deny(G16_KICKSTART_REASON);
  if (written.some(unloadsQuartettoAgent)) return deny(G16_REASON);
  return null;
}

// --- G-19: ssh のセッションではログインキーチェーンが使えず署名が errSecInternalComponent で落ちるので、qt-gui-run で流す ---
// 署名を伴わない問い合わせ (版・一覧・設定の表示) と、署名を切ったビルドは通す
const XCODEBUILD_UNSIGNED =
  /(^|\s)(-version|-list|-showBuildSettings|-showsdks|-showdestinations|-help)(\s|$)|CODE_SIGNING_ALLOWED=NO/;

export function checkG19(call: ToolCallLike): GuardDecision | null {
  const command = bashCommand(call);
  if (!command || !/\bssh\b/.test(command) || !/\bxcodebuild\b/.test(command)) return null;
  if (/\bqt-gui-run\b/.test(command)) return null;
  const invocations = command.split(/\bxcodebuild\b/).slice(1);
  const signs = invocations.some(
    (rest) => !XCODEBUILD_UNSIGNED.test(rest.split(/[;&|\n'"]/)[0] ?? ""),
  );
  if (!signs) return null;
  return deny(
    "ssh のセッションではログインキーチェーンが使えず、xcodebuild の署名が errSecInternalComponent で落ちます。署名を伴う xcodebuild（archive・-exportArchive・署名を切らない build や test）は、その Mac の GUI セッションで qt-gui-run -- xcodebuild … の形で流してください (G-19)",
  );
}
