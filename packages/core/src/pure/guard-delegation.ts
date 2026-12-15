import {
  type GuardContext,
  type GuardDecision,
  type ToolCallLike,
  bashCommand,
  deny,
  inputString,
} from "./guard-context.js";
import { SUBAGENT_MODELS as G18_MODELS, DELEGATED_DIRS as G20_DIRS } from "./guard-rules.js";
import { bashWriteTargets } from "./shell-write-targets.js";
import { workerUsagePolicy } from "./usage.js";

export function isWorkerStart(call: ToolCallLike): boolean {
  return /qt_exec_(?:start|assign)$/.test(call.tool);
}

// 自動割り当てでは Hub に共有枠を除外させる。
export function usesSharedPool(call: ToolCallLike, ctx: GuardContext): boolean {
  if (!isWorkerStart(call)) return false;
  const agent = inputString(call.input, "agent_id");
  return !!agent && (ctx.claudeAgentIds ?? []).includes(agent);
}

type UsageContext = Pick<GuardContext, "usageLevel" | "usageGrantedUntil" | "nowMs" | "usageText">;

export function sharedStartRefusal(shared: boolean, reason: string | undefined, ctx: UsageContext) {
  const policy = workerUsagePolicy(
    shared,
    ctx.usageLevel ?? "ok",
    ctx.usageGrantedUntil ?? null,
    ctx.nowMs ?? Date.now(),
  );
  if (policy.restrictStart) {
    const where = ctx.usageLevel === "stop" ? "上限の手前" : "節約の水準";
    const detail = ctx.usageText ? `（${ctx.usageText}）` : "";
    return {
      rule: "G-15",
      message: `Claude の使用量が${where}です${detail}。共有枠を使わない担当を選んでください。人間が Console で「Claude で進めろ」と言った後の1時間と、「使用量は気にするな」と言った後の12時間は通ります (G-15)`,
    } as const;
  }
  if (policy.needsReason && !reason?.trim())
    return {
      rule: "G-17",
      message:
        "Claude の共有枠を使う理由を claude_reason に書いてください。自動割り当てなら agent_id を省きます (G-17)",
    } as const;
  return null;
}

export function checkG15(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  const refusal = sharedStartRefusal(usesSharedPool(call, ctx), undefined, ctx);
  return refusal?.rule === "G-15" ? deny(refusal.message) : null;
}

export function checkG17(call: ToolCallLike, ctx: GuardContext): GuardDecision | null {
  const refusal = sharedStartRefusal(
    usesSharedPool(call, ctx),
    inputString(call.input, "claude_reason"),
    {},
  );
  return refusal ? deny(refusal.message) : null;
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

// --- G-20: Console の画面と道具の直しは Worker に任せる ---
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

const G20_REASON =
  "Console の画面と道具の直しは Conductor が書かない。qt_exec_start で自動割り当てに任せること (G-20)";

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
