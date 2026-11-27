// フロー試験: 実物のエンジンに対して register を読み込み、$ の呼び出しをモックで受ける。
// 実行は `claude plugin test <生成先>`。単体試験 (vitest) とは別に、フックの結線そのものを確かめる。
// 注: tool.list はテスト用 $ から発火できない (実行時に is not a function になる) ため、
// G-01 の道具の絞り込みは単体試験 (guards の純関数) 側で担保する。
import { expect, test } from "claude-code/testing";

const SUMMARY = {
  tasks_by_status: {},
  active_leases: [],
  prs_needing_attention: [],
  agenda: { open_questions: 0, due: [] },
  pools: [],
};

type On = (name: string, fn: (dollar: unknown, e: never) => unknown) => void;

function setup(on: On, remoteUrl = "git@github.com:sample-team/quartetto.git") {
  const registeredTools: string[] = [];
  const registeredCommands: string[] = [];
  on("tool.register", (_$, e: { name: string }) => {
    registeredTools.push(e.name);
    return { value: undefined };
  });
  on("command.register", (_$, e: { name: string }) => {
    registeredCommands.push(e.name);
    return { value: { command: e.name } };
  });
  on("http.fetch", (_$, e: { url: string }) => {
    const body = e.url.includes("/v1/summary")
      ? SUMMARY
      : e.url.includes("/v1/context")
        ? { text: "文脈ダイジェスト" }
        : {};
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } };
  });
  on("session.model", () => ({ value: "haiku" }));
  on("ui.open", () => ({ value: undefined }));
  on("ui.status", () => ({ value: undefined }));
  on("ui.toast", () => ({ value: undefined }));
  on("ui.log", () => ({ value: undefined }));
  on("clock.every", () => ({ value: { cancel: () => undefined } }));
  on("process.run", (_$, e: { argv: string[] }) => ({
    value: {
      exitCode: 0,
      // CM-04 の判定用に git remote は quartetto を返し、それ以外 (realpath) は引数そのものを返す
      stdout: e.argv[0] === "git" ? `${remoteUrl}\n` : `${e.argv[e.argv.length - 1] ?? ""}\n`,
      stderr: "",
    },
  }));
  // チェーンの底 (エンジン本体) の答え
  on("session.start", (_$, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("tool.call", () => ({ result: "ok" }));
  return { registeredTools, registeredCommands };
}

test("session.start で登録し、think の Write は tool.call で拒み、build で通す (G-04)", async ($, on) => {
  const { registeredTools, registeredCommands } = setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  expect(registeredTools).toContain("qt_summary");
  expect(registeredTools).toContain("qt_exec_start");
  expect(registeredCommands).toEqual(["qt-mode", "qt-allow", "qt-grants", "qt-revoke"]);

  // G-04 は tool.check ではなく tool.call の段階で効く (パス解決が要るため)
  const denied = await $.tool.call({
    tool: "Write",
    file_path: "/repo/.claude/skills/x/SKILL.md",
    content: "x",
  });
  expect((denied as { deny?: string }).deny).toBeTruthy();

  const mode = await $.command.run({
    command: "qt-mode",
    args: "build",
    origin: { kind: "composer" },
  });
  expect(mode.text).toContain("build");

  const allowed = await $.tool.call({
    tool: "Write",
    file_path: "/repo/.claude/skills/x/SKILL.md",
    content: "x",
  });
  expect((allowed as { deny?: string }).deny).toBeFalsy();
});

test("quartetto 以外のリポジトリでは何も登録しない (CM-04)", async ($, on) => {
  const { registeredTools, registeredCommands } = setup(
    on as On,
    "git@github.com:sample-team/other.git",
  );
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  expect(registeredTools).toEqual([]);
  expect(registeredCommands).toEqual([]);
});
