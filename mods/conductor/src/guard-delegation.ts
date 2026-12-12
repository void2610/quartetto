import {
  DELEGATE,
  SUBAGENT_MODELS as G18_MODELS,
  DELEGATED_DIRS as G20_DIRS,
} from "@quartetto/core/pure/guard-rules";
import {
  type GuardContext,
  type GuardDecision,
  type ToolCallLike,
  bashCommand,
  deny,
  inputString,
} from "./guard-context.js";
import { bashWriteTargets } from "./shell-write-targets.js";
import { workerUsagePolicy } from "./usage-policy.js";

export function isWorkerStart(call: ToolCallLike): boolean {
  return /qt_exec_start$/.test(call.tool);
}

// agent を省くと候補順に Claude の Worker が選ばれうる
export function usesSharedPool(call: ToolCallLike, ctx: GuardContext): boolean {
  if (!isWorkerStart(call)) return false;
  const agent = inputString(call.input, "agent_id");
  return !agent || (ctx.claudeAgentIds ?? []).includes(agent);
}

function workerDecision(call: ToolCallLike, ctx: GuardContext) {
  return workerUsagePolicy(
    usesSharedPool(call, ctx),
    ctx.usageLevel ?? "ok",
    ctx.usageGrantedUntil ?? null,
    ctx.nowMs ?? Date.now(),
  );
}

// --- G-15: 使用量が節約の水準なら、新しい Claude の Worker を立てない ---
export function checkG15(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (!workerDecision(call, ctx).restrictStart) return null;
  const where = ctx.usageLevel === "stop" ? "上限の手前" : "節約の水準";
  return deny(
    `Claude の使用量が${where}です（${ctx.usageText ?? ""}）。新しい作業は ${DELEGATE.label}（agent_id: "${DELEGATE.id}"）に渡してください。人間が Console で「Claude で進めろ」と言った後の1時間と、「使用量は気にするな」と言った後の12時間は通ります (G-15)`,
  );
}

// --- G-17: Claude の Worker は Conductor と使用量を取り合うので、Muse にできない作業にだけ使う ---
export function checkG17(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  if (!workerDecision(call, ctx).needsReason) return null;
  if (inputString(call.input, "claude_reason").trim()) return null;
  return deny(
    `まず ${DELEGATE.label}（agent_id: "${DELEGATE.id}"）に渡します。ほかのエージェントは qt_candidates の operations で選び、agent_id を指定してください。Claude の契約枠を使うときは、${DELEGATE.label} で進められない理由を claude_reason に書いてください。agent_id の省略時も契約枠を使う可能性があります (G-17)`,
  );
}

// --- G-18: Conductor の裏のエージェントは、会話を引き継がず軽いモデルで走らせる ---
export function checkG18(call: ToolCallLike): GuardDecision | null {
  if (call.tool !== "Agent") return null;
  if (inputString(call.input, "subagent_type") === "fork") {
    return deny(
      'Conductor の会話をまるごと引き継ぐ fork は、呼び出しのたびにその大きな会話を読み直して使用量を食うので使いません。subagent_type を外し（または general-purpose・Explore にし）、要る文脈だけを prompt に書いて、model: "sonnet"（軽い調べ物は "haiku"）で呼び直してください (G-18)',
    );
  }
  const model = inputString(call.input, "model").toLowerCase();
  if (G18_MODELS.some((m) => model.includes(m))) return null;
  return deny(
    '裏のエージェントは、model を省くと Conductor と同じ重いモデルで走ります。model: "sonnet"（軽い調べ物は "haiku"）を付けて呼び直してください (G-18)',
  );
}

// --- G-20: Console の画面と道具の直しは Conductor が書かず、Muse に渡す ---
// Conductor かどうかは register.ts の reg.active で見分ける (Worker の指示書を受けたセッションでは
// tool.call のガード自体が働かない)。ここでは対象の道具とパスだけを見る
const G20_TOOLS = ["Edit", "Write", "NotebookEdit"];

/** "." と ".." を字面で畳む。根より上へ出たら null */
function normalizePath(path: string): string | null {
  const out: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.join("/");
}

/** repo の根からの相対パス。repo の外・決められないときは null */
function repoRelativePath(path: string, sessionRoot: string | null | undefined): string | null {
  const written = path.replaceAll("\\", "/");
  const absolute = written.startsWith("/") || /^[A-Za-z]:\//.test(written);
  if (!absolute) {
    // 相対パスは repo の根からの相対として読む ("../" で外へ出るものは外)
    return written.startsWith("~/") || written === "~" ? null : normalizePath(written);
  }
  const normalized = normalizePath(written);
  if (normalized === null) return null;
  if (sessionRoot) {
    const root = normalizePath(sessionRoot.replaceAll("\\", "/"));
    if (root === null) return null;
    if (root === "") return normalized;
    if (normalized === root) return "";
    return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : null;
  }
  // root が分からないときは、対象のフォルダを含むパスを対象とみなす (決められないまま通さない)
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length; i++) {
    if (segments[i] === "apps" && segments[i + 1] === "console" && segments[i + 2]) {
      return `apps/console/${segments.slice(i + 2).join("/")}`;
    }
    if (segments[i] === "tools" && segments[i + 1]) {
      return `tools/${segments.slice(i + 1).join("/")}`;
    }
  }
  return null;
}

const G20_REASON = `Console の画面と道具の直しは Conductor が書かない。qt_exec_start（agent ${DELEGATE.id}）で ${DELEGATE.label} に渡すこと (G-20)`;

export function checkG20(call: ToolCallLike, ctx: GuardContext = {}): GuardDecision | null {
  if (G20_TOOLS.includes(call.tool)) {
    const path = inputString(call.input, "file_path") || inputString(call.input, "notebook_path");
    if (!path) return null;
    const relative = repoRelativePath(path, ctx.sessionRoot);
    if (relative === null || !G20_DIRS.some((dir) => relative.startsWith(dir))) return null;
    return deny(G20_REASON);
  }
  const command = bashCommand(call);
  if (!command) return null;
  for (const target of bashWriteTargets(command, ctx.sessionRoot)) {
    const relative = repoRelativePath(target, ctx.sessionRoot);
    if (relative === null) continue;
    // フォルダそのもの (rm -rf tools など) も対象にする
    if (G20_DIRS.some((dir) => relative === dir.slice(0, -1) || relative.startsWith(dir))) {
      return deny(G20_REASON);
    }
  }
  return null;
}
