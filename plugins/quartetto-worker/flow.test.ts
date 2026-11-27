// フロー試験: 実物のエンジンに対して register を読み込み、$ の呼び出しをモックで受ける。
// 実行は `claude plugin test <生成先>`。
// 注: tool.list はテスト用 $ から発火できないため、W-01 の道具の絞り込みは単体試験側で担保する。
import { expect, test } from "claude-code/testing";

type On = (name: string, fn: (dollar: unknown, e: never) => unknown) => void;

function setup(on: On) {
  on("process.run", () => ({
    value: { exitCode: 0, stdout: "qt/tsk_0123456789abcdef-work\n", stderr: "" },
  }));
  // チェーンの底 (エンジン本体) の答え
  on("prompt.submit", (_$, e: { text: string }) => ({ text: e.text }));
  on("classic.Stop", () => ({}));
}

test("指示書が無ければ停止を止めない (W-02)", async ($, on) => {
  setup(on as On);
  await $.prompt.submit({ text: "普通の指示", origin: { kind: "composer" } });
  const stopped = await $.classic.Stop({ last_assistant_message: "終わりました" });
  expect(stopped.block).toBeFalsy();
});

test("指示書を受けたら、報告なしの停止を止める (W-04)", async ($, on) => {
  setup(on as On);
  await $.prompt.submit({
    text: "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\n\n実装してください",
    origin: { kind: "composer" },
  });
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
