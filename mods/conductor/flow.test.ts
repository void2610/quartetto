// フロー試験: 実物のエンジンに対して register を読み込み、$ の呼び出しをモックで受ける。
// 実行は `claude plugin test <生成先>`。単体試験 (vitest) とは別に、フックの結線そのものを確かめる。
import { expect, test } from "claude-code/testing";

const SUMMARY = {
  tasks_by_status: {},
  active_leases: [],
  prs_needing_attention: [],
  agenda: { open_questions: 0, due: [] },
  pools: [],
};

type On = (name: string, fn: (dollar: unknown, e: never) => unknown) => void;

function setup(on: On) {
  const registeredTools: string[] = [];
  const registeredCommands: string[] = [];
  const world = {
    toolList: [] as { name: string; description: string }[],
  };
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
    value: { exitCode: 0, stdout: `${e.argv[e.argv.length - 1] ?? ""}\n`, stderr: "" },
  }));
  // tool.list は引数なしの呼び出しで、道具の一覧はエンジン側 (モック) が持つ
  on("tool.list", () => ({ value: world.toolList }));
  // チェーンの底 (エンジン本体) の答え
  on("session.start", (_$, e: { cwd: string }) => ({ cwd: e.cwd }));
  return { registeredTools, registeredCommands, world };
}

test("session.start でツールとコマンドを登録し、think ではリポジトリ内 Write を拒む", async ($, on) => {
  const { registeredTools, registeredCommands } = setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  expect(registeredTools).toContain("qt_summary");
  expect(registeredTools).toContain("qt_exec_start");
  expect(registeredCommands).toEqual(["qt-mode", "qt-allow", "qt-grants", "qt-revoke"]);

  const denied = await $.tool.check({
    tool: "Write",
    input: { file_path: "/repo/.claude/skills/x/SKILL.md", content: "x" },
  });
  expect(denied.decision).toBe("deny");

  const mode = await $.command.run({
    command: "qt-mode",
    args: "build",
    origin: { kind: "composer" },
  });
  expect(mode.text).toContain("build");

  const allowed = await $.tool.check({
    tool: "Write",
    input: { file_path: "/repo/.claude/skills/x/SKILL.md", content: "x" },
  });
  expect(allowed.decision).not.toBe("deny");
});

test("tool.list からリモートのフォルダ要求ツールを外す (G-01)", async ($, on) => {
  const { world } = setup(on as On);
  world.toolList = [
    { name: "mcp__claude-code-remote__request_computer_folder", description: "x" },
    { name: "Read", description: "y" },
  ];
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  const tools = await $.tool.list();
  expect(tools.map((t: { name: string }) => t.name)).toEqual(["Read"]);
});
