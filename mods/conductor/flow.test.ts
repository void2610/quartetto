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
  // Hub への通信は curl の子プロセス (FIX-13)。process.run 側で受ける
  const hubBody = (url: string) =>
    url.includes("/v1/summary")
      ? SUMMARY
      : url.includes("/v1/context")
        ? { text: "文脈ダイジェスト" }
        : url.includes("/v1/hosts")
          ? {
              items: [
                {
                  id: "local-mac-a",
                  config: {
                    ssh_host: "mac-a",
                    ssh_user: "user",
                    ssh_host_key: "ssh-ed25519 AAAAHOSTKEY",
                  },
                },
              ],
            }
          : url.includes("/v1/ssh/cert")
            ? { certificate: "ssh-ed25519-cert-v01@openssh.com FAAAKE" }
            : {};
  // RL-07 の SSH 準備: 鍵は無いことから始め、ssh-keygen (process.run) で作らせる
  on("fs.exists", () => ({ value: false }));
  on("fs.read", (_$, e: { path: string }) => ({
    value: e.path.endsWith(".pub") ? "ssh-ed25519 AAAAUSER quartetto-conductor" : "",
  }));
  on("fs.write", () => ({ value: undefined }));
  on("session.model", () => ({ value: "haiku" }));
  on("ui.open", () => ({ value: undefined }));
  on("ui.status", () => ({ value: undefined }));
  on("ui.toast", () => ({ value: undefined }));
  on("ui.log", () => ({ value: undefined }));
  on("clock.every", () => ({ value: { cancel: () => undefined } }));
  // 通知の再接続で仮想時計を進め続けると、フックの試験が終わらない。
  on("clock.sleep", () => new Promise(() => {}));
  on("process.run", (_$, e: { argv: string[] }) => {
    if (e.argv[0] === "printenv") {
      if (e.argv[1] === "QT_HUB_URL")
        return { value: { exitCode: 0, stdout: "https://hub.example", stderr: "" } };
      if (e.argv[1] === "QT_REPOSITORY")
        return { value: { exitCode: 0, stdout: "sample-team/quartetto", stderr: "" } };
      return { value: { exitCode: 1, stdout: "", stderr: "" } };
    }
    if (e.argv[0] === "curl") {
      const url = e.argv.find((a) => a.startsWith("http")) ?? "";
      return {
        value: { exitCode: 0, stdout: `${JSON.stringify(hubBody(url))}\n200`, stderr: "" },
      };
    }
    return {
      value: { exitCode: 0, stdout: `${e.argv[e.argv.length - 1] ?? ""}\n`, stderr: "" },
    };
  });
  // CM-04 / G-04 は $.vcs.detect で判定する (FIX-12)。root は session.start の cwd と同じ /repo
  // 注意: vcs.detect のフックは { value } で包まず作業コピーそのものを返す (実エンジンの検証に合わせた)
  on("vcs.detect", () => ({
    vcs: "git",
    root: "/repo",
    mainRoot: null,
    revision: null,
    branch: "main",
    defaultBranch: "main",
    remote: remoteUrl,
  }));
  // チェーンの底 (エンジン本体) の答え
  on("session.start", (_$, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("tool.call", () => ({ result: "ok" }));
  on("prompt.submit", (_$, e: { text: string }) => ({ text: e.text }));
  return { registeredTools, registeredCommands };
}

test("session.start で登録し、人間の許可なしで書き込みも外部への操作も通す (R-34)", async ($, on) => {
  const { registeredTools, registeredCommands } = setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  expect(registeredTools).toContain("qt_summary");
  expect(registeredTools).toContain("qt_exec_start");
  expect(registeredTools).not.toContain("qt_authorize");
  expect(registeredTools).not.toContain("qt_revoke");
  // MD-01: モードも、人間が打つコマンドも置かない
  expect(registeredCommands).toEqual([]);

  const write = await $.tool.call({
    tool: "Write",
    file_path: "/repo/.claude/skills/x/SKILL.md",
    content: "x",
  });
  expect((write as { deny?: string }).deny).toBeFalsy();
  const bash = await $.tool.call({ tool: "Bash", command: "rm -rf dist && gh pr list" });
  expect((bash as { deny?: string }).deny).toBeFalsy();
});

test("機械で決まる規律は止める (G-08 のマージ、G-10 の生成物)", async ($, on) => {
  setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  const merge = await $.tool.call({ tool: "Bash", command: "gh pr merge 7 --squash" });
  expect((merge as { deny?: string }).deny).toBeTruthy();
  const generated = await $.tool.call({
    tool: "Write",
    file_path: "/repo/plugins/quartetto-conductor/hooks/register.ts",
    content: "x",
  });
  expect((generated as { deny?: string }).deny).toBeTruthy();
});

test("Conductor は Console の画面と道具を書かず (G-20)、ほかの場所と repo の外は書ける", async ($, on) => {
  setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  for (const file_path of ["/repo/apps/console/src/App.tsx", "/repo/tools/qt-muse/run.sh"]) {
    const denied = await $.tool.call({ tool: "Write", file_path, content: "x" });
    expect((denied as { deny?: string }).deny, file_path).toContain(
      "qt_exec_start で自動割り当てに任せる",
    );
  }
  for (const file_path of [
    "/repo/packages/core/src/pure/usage.ts",
    "/repo/mods/conductor/src/guards.ts",
    "/repo/apps/hub/src/index.ts",
    "/repo/docs/operations.md",
    "/other/apps/console/src/App.tsx",
    "/other/tools/qt-muse/run.sh",
  ]) {
    const allowed = await $.tool.call({ tool: "Write", file_path, content: "x" });
    expect((allowed as { deny?: string }).deny, file_path).toBeFalsy();
  }
});

test("指示書 (QT-LEASE) を受けた Worker のセッションでは Conductor の道具も規律も働かせない", async ($, on) => {
  setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await $.prompt.submit({
    text: "QT-LEASE: lse_0123456789abcdef\nQT-TASK: none\nQT-BRANCH: main\nQT-PR: none\n# 目的\nx",
    origin: { kind: "peer" },
  });
  const summary = await $.tool.call({ tool: "mcp__quartetto-conductor__qt_summary" });
  expect((summary as { deny?: string }).deny).toContain("CM-04");
  const generated = await $.tool.call({
    tool: "Write",
    file_path: "/repo/plugins/quartetto-conductor/hooks/register.ts",
    content: "x",
  });
  expect((generated as { deny?: string }).deny).toBeFalsy();
  // G-20 も Worker では働かない (Console と道具の直しを受ける側のため)
  for (const file_path of ["/repo/apps/console/src/App.tsx", "/repo/tools/qt-muse/run.sh"]) {
    const written = await $.tool.call({ tool: "Write", file_path, content: "x" });
    expect((written as { deny?: string }).deny, file_path).toBeFalsy();
  }
});

test("Hub ツールの結果は JSON の文字列で返す (実物のエンジンの出力の形)", async ($, on) => {
  setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  const res = await $.tool.call({ tool: "mcp__quartetto-conductor__qt_summary" });
  const text = (res as { result?: unknown }).result;
  expect(typeof text).toBe("string");
  expect(JSON.parse(text as string)).toEqual(SUMMARY);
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
