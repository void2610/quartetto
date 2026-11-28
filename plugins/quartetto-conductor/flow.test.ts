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
        : url.includes("/v1/executors")
          ? {
              items: [
                {
                  id: "local-mac01",
                  config: {
                    ssh_host: "mac01",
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
  on("process.run", (_$, e: { argv: string[] }) => {
    if (e.argv[0] === "printenv") {
      // FIX-25: QT_HUB_URL は未設定として扱い、既定値を使わせる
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

test("session.start で登録し、許可のない Write は拒み、qt_authorize の後に通す (G-04, MD-02)", async ($, on) => {
  const { registeredTools, registeredCommands } = setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  expect(registeredTools).toContain("qt_summary");
  expect(registeredTools).toContain("qt_exec_start");
  expect(registeredTools).toContain("qt_authorize");
  expect(registeredTools).toContain("qt_revoke");
  // MD-01: モードも、人間が打つコマンドも置かない
  expect(registeredCommands).toEqual([]);

  // G-04 は tool.check ではなく tool.call の段階で効く (パス解決が要るため)
  const denied = await $.tool.call({
    tool: "Write",
    file_path: "/repo/.claude/skills/x/SKILL.md",
    content: "x",
  });
  expect((denied as { deny?: string }).deny).toBeTruthy();

  // 人間の発言をセッションに流し、その原文を quote にして許可を取る (MD-02 / MD-03)
  await $.prompt.submit({
    text: "このリポジトリのファイルを直してください",
    origin: { kind: "composer" },
  });
  const auth = await $.tool.call({
    tool: "mcp__quartetto-conductor__qt_authorize",
    scope: "write",
    quote: "このリポジトリのファイルを直してください",
  });
  // 実物のエンジンは自前ツールの結果を文字列か配列でしか受けない
  const authText = (auth as { result?: unknown }).result;
  expect(typeof authText).toBe("string");
  const authResult = JSON.parse(authText as string) as { authorization?: { scope?: string } };
  expect(authResult.authorization?.scope).toBe("write");

  const allowed = await $.tool.call({
    tool: "Write",
    file_path: "/repo/.claude/skills/x/SKILL.md",
    content: "x",
  });
  expect((allowed as { deny?: string }).deny).toBeFalsy();
});

test("V-22: スマホ (bridge) の発言は引用で許可を取れ、他のセッション (peer) の発言は取れない", async ($, on) => {
  setup(on as On);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });

  await $.prompt.submit({
    text: "他のセッションが書いた指示の原文です",
    origin: { kind: "peer" },
  });
  const fromPeer = await $.tool.call({
    tool: "mcp__quartetto-conductor__qt_authorize",
    scope: "write",
    quote: "他のセッションが書いた指示の原文です",
  });
  const peerResult = JSON.parse((fromPeer as { result: string }).result) as {
    error?: { code?: string };
  };
  expect(peerResult.error?.code).toBe("requirements_unmet");

  await $.prompt.submit({
    text: "スマホから頼みます、このファイルを直してください",
    origin: { kind: "bridge" },
  });
  const fromBridge = await $.tool.call({
    tool: "mcp__quartetto-conductor__qt_authorize",
    scope: "write",
    quote: "このファイルを直してください",
  });
  const bridgeResult = JSON.parse((fromBridge as { result: string }).result) as {
    authorization?: { scope?: string };
  };
  expect(bridgeResult.authorization?.scope).toBe("write");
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
