// フロー試験: 実物のエンジンに対して register を読み込み、$ の呼び出しをモックで受ける。
// 実行は `claude plugin test <生成先>`。
import { expect, test } from "claude-code/testing";

type On = (name: string, fn: (dollar: unknown, e: never) => unknown) => void;

function setup(on: On) {
  const world = {
    toolList: [] as { name: string; description: string }[],
  };
  // tool.list は引数なしの呼び出しで、道具の一覧はエンジン側 (モック) が持つ
  on("tool.list", () => ({ value: world.toolList }));
  on("process.run", () => ({
    value: { exitCode: 0, stdout: "qt/tsk_0123456789abcdef-work\n", stderr: "" },
  }));
  // チェーンの底 (エンジン本体) の答え
  on("prompt.submit", (_$, e: { text: string }) => ({ text: e.text }));
  return world;
}

test("指示書が無ければ素通りする (W-02)", async ($, on) => {
  const world = setup(on as On);
  world.toolList = [
    { name: "Write", description: "x" },
    { name: "Read", description: "y" },
  ];
  const tools = await $.tool.list();
  expect(tools.map((t: { name: string }) => t.name)).toEqual(["Write", "Read"]);
});

test("指示書を受けたら道具を絞り、報告なしの停止を止める (W-01, W-04)", async ($, on) => {
  const world = setup(on as On);
  world.toolList = [
    { name: "Write", description: "x" },
    { name: "Task", description: "委任" },
    { name: "Read", description: "y" },
  ];
  await $.prompt.submit({
    text: "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\n\n実装してください",
    origin: { kind: "composer" },
  });
  const tools = await $.tool.list();
  expect(tools.map((t: { name: string }) => t.name)).not.toContain("Task");

  const stopped = await $.classic.Stop({
    last_assistant_message: "終わりました（報告なし）",
  });
  expect(stopped.block).toBeTruthy();

  const reported = await $.classic.Stop({
    last_assistant_message: [
      "終わりました。",
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "実装しました",
        pr: null,
        branch: "qt/tsk_0123456789abcdef-work",
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n"),
  });
  expect(reported.block).toBeFalsy();
});
