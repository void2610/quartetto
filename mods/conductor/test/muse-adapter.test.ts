import { execFileSync } from "node:child_process";
import { parseQtReport } from "@quartetto/core/pure/report";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { beforeEach, describe, expect, it } from "vitest";
import { InstructionRejected } from "../src/adapters/instruction-error.js";
import {
  MUSE_DONE_NO_REPORT_GRACE_MS,
  QT_MUSE_TIMEOUT_MS,
  createMuseAdapter,
  museHostOf,
  museOrganizerRedeemBrief,
  musePanelIdentityTokens,
  runQtMuse,
  sshHost,
} from "../src/adapters/muse.js";
import { workDirShell } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { shellJoin } from "../src/host-shell.js";
import { state } from "../src/state.js";
import { AGENT_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

/** ssh の相手側と同じく、リモートのコマンド文字列を本物の sh に解釈させて引数に戻す */
function remoteArgv(command: string): string[] {
  const out = execFileSync("/bin/sh", ["-c", `printf '%s\\0' ${command}`], { encoding: "utf8" });
  return out.split("\0").slice(0, -1);
}

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    agent_id: "muse-mac-b",
    task_id: "tsk_0123456789abcdef",
    external_ref: { task_url: "https://muse.ai/task/9" },
  },
  worker: {
    id: "muse-mac-b",
    kind: "muse",
    capabilities: ["agent:muse"],
    config: { ...AGENT_CONFIG.muse, ssh_host: "mac-b" },
  },
  project: { id: "demo", repo: null, config: { ...PROJECT_CONFIG } },
  task: { id: "tsk_0123456789abcdef", title: "タスク" },
};

function fakeCaps(stdout: string | (() => string), seen?: string[][]): Caps {
  return {
    processRun: async (argv: readonly string[]) => {
      // ssh <host> <リモートのコマンド文字列> を [host, ...リモートの引数] に戻して控える
      seen?.push([argv[1] ?? "", ...remoteArgv(argv[2] ?? "")]);
      return { exitCode: 0, stdout: typeof stdout === "function" ? stdout() : stdout, stderr: "" };
    },
    toolCall: async () => ({ result: { head: { ref: "qt/tsk_0123456789abcdef-work" } } }),
  } as unknown as Caps;
}

describe("muse アダプター (9.4, MU-04)", () => {
  beforeEach(() => {
    state.museDoneNoReport = {};
  });

  it("preserves an explicitly reported private text artifact through the qt-muse wire", async () => {
    const text_artifact = "private Muse deliverable";
    const report = {
      lease_id: ctx.lease.id,
      task_id: ctx.lease.task_id,
      status: "done",
      summary: "ready",
      text_artifact,
    };
    const modelText = `\`\`\`qt-report\n${JSON.stringify(report)}\n\`\`\``;
    // qt-muse's status wire uses the shared parser on the last model message.
    const caps = fakeCaps(JSON.stringify({ state: "done", report: parseQtReport(modelText) }));
    expect(await createMuseAdapter(caps).status(ctx)).toMatchObject({
      state: "finished",
      report: { text_artifact },
    });
  });

  it("qt-muse は既定の30秒ではなく、操作の結果まで待てる時間で呼ぶ", async () => {
    const inits: unknown[] = [];
    const caps = {
      processRun: async (_argv: readonly string[], init?: unknown) => {
        inits.push(init);
        return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
      },
    } as unknown as Caps;
    const adapter = createMuseAdapter(caps);
    const lease = {
      ...ctx,
      lease: { ...ctx.lease, external_ref: { task_url: "https://muse.ai/thread/x" } },
    };
    await adapter.approve?.(lease).catch(() => undefined);
    expect(
      inits.some(
        (i) => (i as { timeoutMs?: number } | undefined)?.timeoutMs === QT_MUSE_TIMEOUT_MS,
      ),
    ).toBe(true);
  });

  it("start は ssh で qt-muse submit を呼び task_url を返す", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(
      JSON.stringify({ task_url: "https://muse.ai/task/9", state: "running" }),
      seen,
    );
    const out = await createMuseAdapter(caps).start(ctx, "QT-LEASE: lse_0123456789abcdef\n指示書");
    expect(out.external_ref).toEqual({ task_url: "https://muse.ai/task/9" });
    expect(seen[0]?.[0]).toBe("mac-b");
    expect(seen[0]?.[1]).toBe("qt-muse");
    expect(seen[0]?.[2]).toBe("submit");
  });

  it("start は指示書の qt-report の形式の前に MU-16 の節を入れる", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(JSON.stringify({ task_url: "https://muse.ai/task/9" }), seen);
    const repoCtx = { ...ctx, project: { ...ctx.project, repo: "sample-team/quartetto" } };
    const brief = "QT-LEASE: lse_0123456789abcdef\n# 目的\nやる\n# 報告\n```qt-report\n{}\n```\n";
    await createMuseAdapter(caps).start(repoCtx, brief);
    const sent = seen[0]?.[4] ?? "";
    const section = sent.indexOf("# Muse への決まり");
    expect(section).toBeGreaterThan(sent.indexOf("# 目的"));
    expect(section).toBeLessThan(sent.indexOf("# 報告"));
    expect(sent).toContain("`git clone https://github.com/sample-team/quartetto.git`");
    expect(sent).toContain("`git remote get-url --push origin`");
    expect(sent).toContain(
      "`git remote set-url origin https://github.com/sample-team/quartetto.git`",
    );
    expect(sent).toContain(
      "`git remote set-url --push origin https://github.com/sample-team/quartetto.git`",
    );
    expect(sent).toContain("origin の QT-BRANCH へ push する");
    expect(sent).toContain("改めて許可を求めない");
    expect(sent).toContain("定期報告 (cron、watchdog、heartbeat、リマインド) を作らない");
    expect(sent).toContain("人間の Mac へ SSH しない");
    expect(sent).toContain("生の出力を貼る");
    expect(sent).toContain("コミットのハッシュ");
    expect(sent.endsWith("```\n")).toBe(true);
  });

  it("登録リポジトリが無い場合も、指示書の対象を HTTPS で clone して push するように書く", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(JSON.stringify({ task_url: "https://muse.ai/task/9" }), seen);
    await createMuseAdapter(caps).start(ctx, "# 目的\n対象は GitHub のリポジトリ\n# 報告\n");
    const sent = seen[0]?.[4] ?? "";
    expect(sent).toContain("指示書の対象の GitHub リポジトリを https の URL で clone する");
    expect(sent).toContain("`git remote get-url --push origin`");
    expect(sent).toContain("`git remote set-url origin https://github.com/<owner>/<repo>.git`");
  });

  it("lease に台があれば、そのホストだけに入ってよいことと、台の許す使い方を書く", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(JSON.stringify({ task_url: "https://muse.ai/task/9" }), seen);
    const onHost = {
      ...ctx,
      worker: {
        ...ctx.worker,
        config: { ...ctx.worker.config, mac_access: "mac-a・mac-b に入って Unity を使う" },
      },
      host: { id: "mac-b", access_policy: "Unity と Xcode を使ってよい" },
    };
    await expect(createMuseAdapter(caps).start(onHost, "作業")).rejects.toThrow("QT_HUB_URL");
    expect(seen).toEqual([]);
    await createMuseAdapter(caps).start(onHost, "# 目的\nやる\n# 報告\n", {
      hubUrl: "https://my-hub.example/",
    });
    const sent = seen[0]?.[4] ?? "";
    expect(sent).toContain(
      "この作業で接続してよいホストは mac-b だけで、次の範囲で許可されている：Unity と Xcode を使ってよい。ほかのホストには入らない",
    );
    expect(sent).not.toContain("mac-a・mac-b に入って Unity を使う");
  });

  it("台が人の Mac への接続を許していなければ、入らないよう書く", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(JSON.stringify({ task_url: "https://muse.ai/task/9" }), seen);
    const closed = { ...ctx, host: { id: "mac-b", access_policy: null } };
    await createMuseAdapter(caps).start(closed, "# 目的\nやる\n# 報告\n");
    expect(seen[0]?.[4] ?? "").toContain("人間の Mac へ SSH しない");
  });

  it("旧 executors の行が無くても、エージェントの mac_access と control_host の台の ssh_host・repo_root で起動できる", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(JSON.stringify({ task_url: "https://muse.ai/task/9" }), seen);
    // 0045 で executors を落とした後の形。worker の config は空で、
    // mac_access はエージェントの行、ssh_host・repo_root は control_host の台の行が持つ
    const allowed: LeaseWithContext = {
      ...ctx,
      worker: { ...ctx.worker, config: {} },
      project: { ...ctx.project, repo: "sample-team/demo" },
      agent: {
        id: "muse",
        kind: "muse",
        config: {
          control_host: "mac-b",
          mac_access: "mac-a・mac-b に入って Unity を使う",
        },
      },
      controlHost: {
        id: "mac-b",
        config: { ssh_host: "mac-b", platform: "darwin", repo_root: "~/Documents/GitHub" },
      },
    };
    await createMuseAdapter(caps).start(allowed, "# 目的\nやる\n# 報告\n", {
      hubUrl: "https://another.example/",
    });
    expect(seen[0]?.[0]).toBe("mac-b");
    expect(workDirShell(allowed)).toBe("$HOME/Documents/GitHub/demo");
    const sent = seen[0]?.[4] ?? "";
    expect(sent).toContain("次の範囲で許可されている：mac-a・mac-b に入って Unity を使う");
    expect(sent).toContain("Tailscale の ssh を使わず、qt-muse-ssh で入る");
    expect(sent).toContain(
      'curl -fsSL -H "Authorization: Bearer $QT_MUSE_KEY" https://another.example/v1/muse/tool -o ~/qt-muse-ssh.cjs',
    );
    expect(sent).toContain("node ~/qt-muse-ssh.cjs ssh <host> hostname");
    expect(sent).not.toContain("人間の Mac へ SSH しない");
  });

  it("整理役の引換の文は、コードと Muse の鍵での受け取り方を書き、トークンの値は書かない", () => {
    const text = museOrganizerRedeemBrief("https://hub.example/", "qtr_test_code");
    expect(text).toContain("# 整理役のトークンの引換");
    expect(text).toContain('{"code":"qtr_test_code"}');
    expect(text).toContain("https://hub.example/v1/organizer/token");
    expect(text).toContain("Authorization: Bearer $QT_MUSE_KEY");
    expect(text).toContain("~/.config/quartetto/muse-key");
    expect(text).toContain("QT_ORGANIZER_TOKEN=$(");
    expect(text).toContain("1回だけ使える");
    expect(text).not.toContain("qto_");
  });

  it("台の決まらない lease でエージェントの mac_access が無ければ、qt_agent_put を指して断る", async () => {
    const caps = fakeCaps(JSON.stringify({ task_url: "https://muse.ai/task/9" }));
    const missing: LeaseWithContext = {
      ...ctx,
      worker: { ...ctx.worker, config: {} },
      agent: { id: "muse", kind: "muse", config: { control_host: "mac-b" } },
      controlHost: { id: "mac-b", config: { ssh_host: "mac-b", repo_root: "~/src" } },
    };
    await expect(createMuseAdapter(caps).start(missing, "# 目的\nやる\n# 報告\n")).rejects.toThrow(
      "agent muse の config.mac_access がありません。qt_agent_put で登録する",
    );
  });

  it("指示書や返信の改行・引用符・$ などは、相手のシェルで分割・展開されず1つの引数で届く", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(
      JSON.stringify({ task_url: "https://muse.ai/task/9", state: "running" }),
      seen,
    );
    const brief =
      'QT-LEASE: lse_0123456789abcdef\n# 目的\nit\'s $(echo injected); `echo injected` & "q"';
    await createMuseAdapter(caps).start(ctx, brief);
    expect(seen[0]?.slice(0, 4)).toEqual(["mac-b", "qt-muse", "submit", "--goal"]);
    expect(seen[0]?.[4]?.startsWith(brief)).toBe(true);
    await createMuseAdapter(caps).send(ctx, "直して; echo injected");
    expect(seen[1]).toEqual([
      "mac-b",
      "qt-muse",
      "reply",
      "--task",
      "https://muse.ai/task/9",
      "--text",
      "直して; echo injected",
    ]);
  });

  it("shellJoin は単一引用符を含む語も sh で元に戻る", () => {
    for (const word of ["", "a b", "'", "a'b'c", "\\", "\n", "$HOME", "*"]) {
      expect(remoteArgv(shellJoin([word]))).toEqual([word]);
    }
  });

  it("approve は qt-muse approve を呼び、押したカードとボタンを返す", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(
      JSON.stringify({
        ok: true,
        card_kind: "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可",
        button: "一度だけ許可",
      }),
      seen,
    );
    expect(await createMuseAdapter(caps).approve?.(ctx)).toEqual({
      chat_title: null,
      card_kind: "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可",
      button: "一度だけ許可",
    });
    expect(seen[0]?.[2]).toBe("approve");
    const driver = fakeCaps(
      JSON.stringify({
        state: "driver_error",
        error: "承認ボタンが見つかりません",
        diagnostics: "/d/x",
      }),
    );
    await expect(createMuseAdapter(driver).approve?.(ctx)).rejects.toThrow("診断の保存先: /d/x");
  });

  it("approveAuto は qt-muse approve --auto-approve true を呼び、押したサイドチャットを返す", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(
      JSON.stringify({
        ok: true,
        chat_title: "自動承認のサイドチャット",
        card_kind: "ssh-github-port-22",
        button: "このサイトで常に許可",
      }),
      seen,
    );
    const approval = {
      id: "ssh-github-port-22",
      request:
        "Muse に SSH 経由で github に接続することを許可しますか？（「常に許可」はポート 22 の github のみを対象とします）",
      button: "このサイトで常に許可",
    };
    expect(await createMuseAdapter(caps).approveAuto?.(ctx, approval)).toEqual({
      chat_title: "自動承認のサイドチャット",
      card_kind: "ssh-github-port-22",
      button: "このサイトで常に許可",
    });
    expect(seen[0]).toEqual([
      "mac-b",
      "qt-muse",
      "approve",
      "--task",
      "https://muse.ai/task/9",
      "--auto-approve",
      "true",
    ]);
    // 押せなかった (表に無い・ボタンが無い・使用中) ときは例外にし、見張りが起こしに出す
    for (const out of [
      { state: "driver_error", error: "自動で押してよい表に無い承認なので押しません" },
      { state: "busy", error: "qt-muse のプロファイルは使用中です" },
    ]) {
      await expect(
        createMuseAdapter(fakeCaps(JSON.stringify(out))).approveAuto?.(ctx, approval),
      ).rejects.toThrow("自動承認に失敗しました");
    }
  });

  it("deny は qt-muse deny を呼び、driver_error は例外にする", async () => {
    const seen: string[][] = [];
    const caps = fakeCaps(JSON.stringify({ ok: true }), seen);
    await createMuseAdapter(caps).deny?.(ctx);
    expect(seen[0]?.[2]).toBe("deny");
    const driver = fakeCaps(
      JSON.stringify({
        state: "driver_error",
        error: "許可しないボタンが見つかりません",
        diagnostics: "/d/y",
      }),
    );
    await expect(createMuseAdapter(driver).deny?.(ctx)).rejects.toThrow("診断の保存先: /d/y");
  });

  it("プロファイルの使用中 (busy) は failed にせず working のまま、返信は届かなかったことを例外にする", async () => {
    const busy = fakeCaps(
      JSON.stringify({ state: "busy", error: "qt-muse のプロファイルは使用中です (保持 pid: 1)" }),
    );
    const adapter = createMuseAdapter(busy);
    expect((await adapter.status(ctx)).state).toBe("working");
    await expect(adapter.send(ctx, "続けてください")).rejects.toThrow("届きませんでした");
    // 画面に触る前に止まったので、送れなかったと確定した拒否として扱う
    await expect(adapter.send(ctx, "続けてください")).rejects.toBeInstanceOf(InstructionRejected);
    const driver = createMuseAdapter(
      fakeCaps(JSON.stringify({ state: "driver_error", error: "入力欄が消えた" })),
    );
    const unknown = await driver.send(ctx, "続けてください").catch((err) => err);
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown).not.toBeInstanceOf(InstructionRejected);
    await createMuseAdapter(fakeCaps(JSON.stringify({ ok: true }))).send(ctx, "続けてください");
  });

  it("画面に出ただけの追加指示は、会話の履歴に残るまで配送済みとしない", async () => {
    const seen: string[][] = [];
    const queued = createMuseAdapter(fakeCaps(JSON.stringify({ ok: true, queued: true }), seen));
    const unknown = await queued.send(ctx, "続けてください").catch((error) => error);
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown).not.toBeInstanceOf(InstructionRejected);
    expect(seen.map((args) => args[2])).toEqual(["reply"]);
    const confirmed = createMuseAdapter(fakeCaps(JSON.stringify({ ok: true })));
    await expect(confirmed.send(ctx, "続けてください")).resolves.toBeUndefined();
  });

  it("返信が時間切れでも古い同じ文を配送の証拠にせず、再送はしない", async () => {
    const seen: string[][] = [];
    let n = 0;
    const caps = fakeCaps(
      () =>
        n++ === 0 ? "" : JSON.stringify({ messages: [{ role: "human", text: "続けてください" }] }),
      seen,
    );
    await expect(createMuseAdapter(caps).send(ctx, "続けてください")).rejects.toThrow(
      "保存されたことを確認できませんでした",
    );
    expect(seen.map((args) => args[2])).toEqual(["reply"]);
  });

  it("実行中に送って会話に入らなかった文は、履歴確認を求める needs_input にする", async () => {
    const lost = fakeCaps(
      JSON.stringify({
        state: "done",
        last_messages: ["報告です"],
        queued_reply_lost: ["追加の指示です。眩しさの候補を作ってください"],
      }),
    );
    const status = await createMuseAdapter(lost).status(ctx);
    expect(status.state).toBe("needs_input");
    if (status.state === "needs_input") {
      expect(status.questions[0]).toContain("再送前に履歴を確認してください");
      expect(status.questions[0]).toContain("追加の指示です。眩しさの候補を作ってください");
    }
  });

  it("muse_error は専用の文面で needs_input へ、許可のカードは内容の文ごと渡す", async () => {
    const err = fakeCaps(
      JSON.stringify({
        state: "muse_error",
        muse_error: "回答中に問題が発生しました。もう一度お試しください。",
        last_messages: [],
      }),
    );
    const errStatus = await createMuseAdapter(err).status(ctx);
    expect(errStatus.state).toBe("needs_input");
    if (errStatus.state === "needs_input") {
      expect(errStatus.questions[0]).toContain("Muse 側の応答がエラーで途切れました");
      expect(errStatus.questions[0]).toContain("回答中に問題が発生しました");
    }
    const card = "Muse にこのファイルをアップロードして公開リンクを作成を許可しますか？";
    const perm = fakeCaps(
      JSON.stringify({
        state: "needs_approval",
        approval_request: card,
        permission_request: card,
        approval_evidence: "text_only",
        last_messages: [],
      }),
    );
    expect(await createMuseAdapter(perm).status(ctx)).toEqual({
      state: "needs_input",
      approval_waiting: true,
      approval_evidence: "text_only",
      permission_request: card,
      questions: [`承認待ち：${card}`],
    });
    // 別のサイドチャットに出ている許可の求めは、どのサイドチャットかを見出しで添える
    const side = fakeCaps(
      JSON.stringify({
        state: "needs_approval",
        approval_request: card,
        permission_request: card,
        permission_chat_title: "許可待ちのサイドチャット",
        last_messages: [],
      }),
    );
    expect(await createMuseAdapter(side).status(ctx)).toEqual({
      state: "needs_input",
      approval_waiting: true,
      permission_request: card,
      permission_chat_title: "許可待ちのサイドチャット",
      questions: [`承認待ち：サイドチャット「許可待ちのサイドチャット」で${card}`],
    });
  });

  it("needs_approval は needs_input へ、driver_error は failed (保存先つき) へ", async () => {
    const approval = fakeCaps(
      JSON.stringify({
        state: "needs_approval",
        approval_request: "実行を許可しますか",
        last_messages: [],
      }),
    );
    expect((await createMuseAdapter(approval).status(ctx)).state).toBe("needs_input");
    const driver = fakeCaps(
      JSON.stringify({
        state: "driver_error",
        error: "要素なし",
        diagnostics: "/Users/user/.local/share/qt-muse/diagnostics/x",
      }),
    );
    const failed = await createMuseAdapter(driver).status(ctx);
    expect(failed.state).toBe("failed");
    if (failed.state === "failed") expect(failed.reason).toContain("diagnostics/x");
  });

  it("MU-20 改: running の note はそのスレッドの中身 (最後の発言と確定できた経過) で、確定できない項目は混ぜない", async () => {
    const running = fakeCaps(
      JSON.stringify({
        state: "running",
        last_messages: ["作業を始めました"],
        panel_status: "編集中",
        stop_visible: true,
        busy: true,
      }),
    );
    expect(await createMuseAdapter(running).status(ctx)).toEqual({
      state: "working",
      note: "Muse のスレッド: 作業を始めました / 表示: 編集中",
      stop_visible: true,
      busy: true,
      panel_status: "編集中",
      last_message_head: "作業を始めました",
      thread_open_items: null,
      panel_active_last: null,
    });
    // WK-10 改: panel_active_last (他のスレッドの項目かもしれない) は note に入れない。
    // 停滞の検知はスレッドの中身の変化で数える
    const withProgress = fakeCaps(
      JSON.stringify({
        state: "running",
        last_messages: ["自分の作業中です"],
        panel_status: "編集中",
        panel_active_last: "cd ~/workspace/other && sed …",
      }),
    );
    const st = await createMuseAdapter(withProgress).status(ctx);
    expect(st).toEqual({
      state: "working",
      note: "Muse のスレッド: 自分の作業中です / 表示: 編集中",
      stop_visible: null,
      busy: null,
      panel_status: "編集中",
      last_message_head: "自分の作業中です",
      thread_open_items: null,
      panel_active_last: null,
    });
    expect(JSON.stringify(st)).not.toContain("cd ~/workspace/other");
    // qt-muse がこのスレッドのものと確定した経過 (panel_active_lines) は、会話に出ない作業の進みとして入れる
    const withSteps = fakeCaps(
      JSON.stringify({
        state: "running",
        last_messages: ["自分:\n\n銃の動きを直してください。"],
        panel_status: "ポーリングを実行中",
        panel_active_lines: [
          "編集完了: src/A.cpp",
          "編集完了: src/B.cpp",
          "ビルドを実行中",
          "ビルドを再実行中",
        ],
      }),
    );
    expect(await createMuseAdapter(withSteps).status(ctx)).toEqual({
      state: "working",
      note: "Muse のスレッド: ポーリングを実行中 / 経過: 編集完了: src/B.cpp → ビルドを実行中 → ビルドを再実行中",
      stop_visible: null,
      busy: null,
      panel_status: "ポーリングを実行中",
      last_message_head: null,
      thread_open_items: null,
      panel_active_last: null,
    });
    // mod の急かしの文は Muse の動きではないので、その前の発言で数える
    const afterNudge = fakeCaps(
      JSON.stringify({
        state: "running",
        last_messages: [
          "ビルドを確認しています",
          "自分:\n\n追加の条件です。",
          "自分:\n\nConductor の見回りです。10分ほど動きが見えません。",
        ],
        panel_status: "再実行中",
      }),
    );
    expect(await createMuseAdapter(afterNudge).status(ctx)).toEqual({
      state: "working",
      note: "Muse のスレッド: ビルドを確認しています / 表示: 再実行中",
      stop_visible: null,
      busy: null,
      panel_status: "再実行中",
      last_message_head: "ビルドを確認しています",
      thread_open_items: null,
      panel_active_last: null,
    });
    // 発言が無ければ note は付けない (パネルの文で代用しない)
    const noMessages = fakeCaps(
      JSON.stringify({ state: "running", last_messages: [], panel_status: "編集中" }),
    );
    expect(await createMuseAdapter(noMessages).status(ctx)).toEqual({
      state: "working",
      stop_visible: null,
      busy: null,
      panel_status: "編集中",
      last_message_head: null,
      thread_open_items: null,
      panel_active_last: null,
    });
    const idle = fakeCaps(
      JSON.stringify({
        state: "done",
        report: null,
        last_messages: [],
        panel_status: "リンク済み",
      }),
    );
    let t = 0;
    const idleAdapter = createMuseAdapter(idle, () => t);
    expect(await idleAdapter.status(ctx)).toEqual({
      state: "working",
      note: "Muse の応答に報告が無く、続きを待っています",
      stop_visible: null,
      busy: null,
      panel_status: "リンク済み",
      last_message_head: null,
      thread_open_items: null,
      panel_active_last: null,
    });
    t = MUSE_DONE_NO_REPORT_GRACE_MS;
    expect(await idleAdapter.status(ctx)).toEqual({
      state: "needs_input",
      questions: ["Muse の最後の応答に qt-report がありませんでした（Muse のパネル: リンク済み）"],
    });
    // 済んでいない項目の数が返れば、作業中の取り違えを見分けられるよう問いに添える
    const withItems = fakeCaps(
      JSON.stringify({
        state: "done",
        report: null,
        last_messages: [],
        panel_status: "リンク済み",
        thread_open_items: 1,
      }),
    );
    const itemsAdapter = createMuseAdapter(withItems, () => t);
    await itemsAdapter.status(ctx);
    t += MUSE_DONE_NO_REPORT_GRACE_MS;
    expect(await itemsAdapter.status(ctx)).toEqual({
      state: "needs_input",
      questions: [
        "Muse の最後の応答に qt-report がありませんでした（Muse のパネル: リンク済み・このスレッドの済んでいない項目: 1 件）",
      ],
    });
  });

  it("報告の無い終わりの猶予は、アダプターを作り直しても数え続ける", async () => {
    const idle = fakeCaps(
      JSON.stringify({
        state: "done",
        report: null,
        last_messages: [],
        panel_status: "リンク済み",
      }),
    );
    let t = 0;
    expect((await createMuseAdapter(idle, () => t).status(ctx)).state).toBe("working");
    t = MUSE_DONE_NO_REPORT_GRACE_MS;
    expect((await createMuseAdapter(idle, () => t).status(ctx)).state).toBe("needs_input");
  });

  it("受けた旨だけ返して一度終わり、作業に戻った Muse は起こさない", async () => {
    let state = "done";
    const caps = fakeCaps(() =>
      JSON.stringify({
        state,
        report: null,
        last_messages: ["自分:\n\n直し方", "決められた形で実装を開始しました"],
        panel_status: "リンク済み",
      }),
    );
    let t = 0;
    const adapter = createMuseAdapter(caps, () => t);
    expect((await adapter.status(ctx)).state).toBe("working");
    t = 60_000;
    state = "running";
    expect((await adapter.status(ctx)).state).toBe("working");
    // 作業に戻った後の終わりは、そこから猶予を数え直す
    t = MUSE_DONE_NO_REPORT_GRACE_MS + 60_000;
    state = "done";
    expect((await adapter.status(ctx)).state).toBe("working");
  });

  it("急かしに何を待っているかを返して止まったものは、報告の抜けにせず working にする", async () => {
    const waiting = fakeCaps(
      JSON.stringify({
        state: "done",
        report: null,
        last_messages: [
          "自分:\n\nConductor の見回りです。10分ほど動きが見えません。",
          "待っているのは PlayMode の再実行と WebGL のビルドです",
        ],
        panel_status: "リンク済み",
      }),
    );
    expect(await createMuseAdapter(waiting).status(ctx)).toEqual({
      state: "working",
      note: "Muse は待っています: 待っているのは PlayMode の再実行と WebGL のビルドです / 表示: リンク済み",
      stop_visible: null,
      busy: null,
      panel_status: "リンク済み",
      last_message_head: "待っているのは PlayMode の再実行と WebGL のビルドです",
      thread_open_items: null,
      panel_active_last: null,
    });
  });

  it("panel_state unknown では他スレッドの活動項目の文を note と信号に出さず、固有文字列を qt-muse へ渡す", async () => {
    const seen: string[][] = [];
    const lease = {
      ...ctx,
      lease: {
        ...ctx.lease,
        external_ref: {
          task_url: "https://muse.ai/task/9",
          brief_branch: "work/tsk_0123456789abcdef",
          prepared_workdir: "/tmp/demo-tsk0123",
        },
      },
    };
    expect(musePanelIdentityTokens(lease)).toEqual(
      expect.arrayContaining([
        "lse_0123456789abcdef",
        "tsk_0123456789abcdef",
        "tsk0123",
        "work/tsk_0123456789abcdef",
        "/tmp/demo-tsk0123",
        "demo-tsk0123",
      ]),
    );
    expect(
      musePanelIdentityTokens({
        ...lease,
        lease: {
          ...lease.lease,
          external_ref: { ...lease.lease.external_ref, brief_branch: "main" },
        },
      }),
    ).not.toContain("main");
    const caps = fakeCaps(
      JSON.stringify({
        state: "needs_input",
        last_messages: ["自分:\n\n指示書"],
        panel_status: "unknown",
        panel_state: "unknown",
        stop_visible: false,
        busy: null,
        thread_open_items: null,
        panel_active_lines: [
          "cd ~/workspace/other-tsk9999 && pnpm test を実行していますは実行中です。",
        ],
        panel_active_last:
          "cd ~/workspace/other-tsk9999 && pnpm test を実行していますは実行中です。",
      }),
      seen,
    );
    const status = await createMuseAdapter(caps).status(lease);
    expect(status).toEqual({
      state: "working",
      note: "Muse の返事待ち (最後の発言は Conductor)",
      stop_visible: false,
      busy: null,
      panel_status: "unknown",
      panel_state: "unknown",
      last_message_head: null,
      thread_open_items: null,
      panel_active_last: null,
    });
    expect(JSON.stringify(status)).not.toContain("other-tsk9999");
    expect(seen[0]).toContain("--identity-token");
    expect(seen[0]).toContain("work/tsk_0123456789abcdef");
    expect(seen[0]).toContain("tsk0123");
  });

  it("返事待ち (最後の発言が Conductor) は Conductor を起こさない working にする", async () => {
    const waiting = fakeCaps(
      JSON.stringify({ state: "needs_input", last_messages: ["自分:\n\n指示書"] }),
    );
    expect(await createMuseAdapter(waiting).status(ctx)).toEqual({
      state: "working",
      note: "Muse の返事待ち (最後の発言は Conductor)",
      stop_visible: null,
      busy: null,
      panel_status: null,
      last_message_head: null,
      thread_open_items: null,
      panel_active_last: null,
    });
  });

  it("対象スレッドが依頼に返事をしておらず、パネルが実際に空いている場合だけ観測を出す", async () => {
    const sample = {
      state: "needs_input",
      last_messages: ["自分:\n\n指示書"],
      panel_status: "待機中",
      busy: false,
      stop_visible: false,
      thread_open_items: 0,
    };
    const status = async (out: object) =>
      createMuseAdapter(fakeCaps(JSON.stringify(out))).status(ctx);
    expect(await status(sample)).toMatchObject({
      state: "working",
      progress_observation: "confirmed_idle",
    });
    expect(await status({ ...sample, thread_open_items: null })).not.toHaveProperty(
      "progress_observation",
    );
    expect(await status({ ...sample, panel_state: "unknown" })).not.toHaveProperty(
      "progress_observation",
    );
    expect(await status({ ...sample, busy: true, state: "running" })).not.toHaveProperty(
      "progress_observation",
    );
    expect(await status({ ...sample, state: "needs_approval" })).not.toHaveProperty(
      "progress_observation",
    );
  });

  it("起動直後の指示書と追加指示を進捗に載せない", async () => {
    const caps = fakeCaps(
      JSON.stringify({
        state: "running",
        last_messages: [" 自分:\nQT-LEASE: lse_aaaa", "自分: 追加の条件"],
      }),
    );
    const status = await createMuseAdapter(caps).status(ctx);
    expect(status).toMatchObject({ state: "working", last_message_head: null });
    expect(status).not.toHaveProperty("note");
  });

  it("done は report を EX-05 で検証して finished", async () => {
    const report = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "できました",
      pr: "sample-team/demo#7",
      branch: "qt/tsk_0123456789abcdef-work",
      questions: [],
      artifacts: [],
    };
    const caps = fakeCaps(JSON.stringify({ state: "done", report, last_messages: [] }));
    const status = await createMuseAdapter(caps).status(ctx);
    expect(status.state).toBe("finished");
  });
});

describe("Muse の ssh_host に既定 (mac-a) を補わない", () => {
  it("lease の agent に ssh_host が無ければ誤りにする", () => {
    const { ssh_host: _omit, ...config } = ctx.worker.config;
    expect(() => sshHost({ ...ctx, worker: { ...ctx.worker, config } })).toThrow(
      "config.ssh_host がありません",
    );
  });

  it("見回りが使う museHostOf は、Muse の control_host のホストの ssh_host を返し、無ければ誤りにする", () => {
    const agents = { items: [{ id: "muse", kind: "muse", config: { control_host: "mac-b" } }] };
    expect(
      museHostOf(agents, { items: [{ id: "mac-b", config: { ssh_host: "mac-b.relay" } }] }),
    ).toBe("mac-b.relay");
    expect(() => museHostOf(agents, { items: [{ id: "mac-b", config: {} }] })).toThrow(
      "agent muse の control_host のホスト mac-b に config.ssh_host がありません",
    );
    expect(museHostOf({ items: [] }, { items: [] })).toBeNull();
  });
});

it("古い操作先が追加フラグを拒むと元の読み取りだけを使う", async () => {
  const seen: string[][] = [];
  const owner = {
    ...ctx,
    lease: { ...ctx.lease, external_ref: { runner_request_id: "example" } },
    agent: { id: "muse", kind: "muse", config: { control_host: "controller" } },
  } as LeaseWithContext;
  const caps = {
    museControl: {
      host: "controller",
      run: async ({ args }: { args: string[] }) => {
        seen.push(args);
        const oldReject = args.at(-1) === "--short-profile-lock";
        return {
          stdout: JSON.stringify(
            oldReject
              ? { state: "failed", error: "Runner が依頼できない Muse 操作です" }
              : { state: "running" },
          ),
          stderr: "",
          exitCode: oldReject ? 1 : 0,
        };
      },
    },
  } as unknown as Caps;
  const status = ["status", "--task", "https://muse.ai/thread/example"];
  await expect(runQtMuse(caps, owner, [...status, "--short-profile-lock"])).resolves.toMatchObject({
    state: "running",
  });
  expect(seen).toEqual([[...status, "--short-profile-lock"], status]);
});
