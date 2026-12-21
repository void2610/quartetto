import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type DriverLike,
  EXIT,
  UsageError,
  exitAfterFlush,
  main,
  parseArgs,
  runCommand,
} from "../src/cli.js";
import { toMuseStatus } from "../src/state.js";

describe("終了の前に出力を書き終える", () => {
  it("書き込みの完了を待ってから終える", () => {
    let flushed: (() => void) | null = null;
    const exits: number[] = [];
    exitAfterFlush(
      {
        write: (_chunk, callback) => {
          flushed = callback;
          return false;
        },
      },
      (code) => exits.push(code),
      3,
    );
    expect(exits).toEqual([]);
    (flushed as unknown as () => void)();
    expect(exits).toEqual([3]);
  });

  it("パイプに 64KiB を超えて書いても切れない (ssh 越しの history)", () => {
    const fixture = fileURLToPath(new URL("./fixtures/big-output.ts", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", "tsx", fixture], {
      encoding: "utf8",
      maxBuffer: 10_000_000,
    });
    expect(run.status).toBe(0);
    expect(run.stdout.length).toBe(300_001);
    // tsx の子プロセスを起動する重いテスト。並行実行で 5 秒を超えることがあるため余裕を持たせる
  }, 30_000);
});

const fakeDriver: DriverLike = {
  submit: async (goal) => ({
    task_url: `https://muse.ai/task/1?goal=${goal.length}`,
    state: "running",
  }),
  status: async () => ({ state: "running", last_messages: [] }),
  panel: async (taskUrl, limit) => ({
    status: taskUrl,
    busy: false,
    items: Array.from({ length: limit }, (_, i) => ({
      day: "今日",
      time: "13:45",
      title: `t${i}`,
      detail: "",
      done: true,
    })),
    active: [],
  }),
  history: async (_taskUrl, last) => {
    const all = [
      { role: "human" as const, text: "a" },
      { role: "muse" as const, text: "b" },
      { role: "tool" as const, text: "c" },
      { role: "muse" as const, text: "d" },
    ];
    return { messages: last === undefined ? all : all.slice(-last) };
  },
  list: async (limit) => ({
    tasks: Array.from({ length: limit }, (_, i) => ({
      task_url: `https://muse.ai/thread/${i}`,
      title: `会話${i}`,
      updated_at: i === 0 ? null : "2026-11-28T00:00:00.000Z",
    })),
  }),
  reply: async () => ({ ok: true }),
  approve: async () => ({
    ok: true as const,
    card_kind: "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可",
    button: "一度だけ許可",
  }),
  approveSite: async (_url, domain) => ({ ok: true, site: domain }) as { ok: true },
  approveAuto: async () => ({
    ok: true as const,
    chat_title: "自動承認のサイドチャット",
    card_kind: "ssh-github-port-22",
    button: "このサイトで常に許可",
  }),
  deny: async () => ({ ok: true }),
  cancel: async () => ({ ok: true, diagnostics: "d" }),
  archive: async () => ({ ok: true, archived: true }),
  usage: async () => ({ windows: [], measured_at: "2026-12-01T00:00:00.000Z" }),
  restart: async () => ({ state: "restarted", stopped: 1, sign_in: "signed_in" }),
  exportLogin: async (dir) => ({ ok: true, cookies: dir.length }),
  importLogin: async (dir) => ({ ok: true, cookies: dir.length }),
  record: async (dir) => ({ ok: true, screens: 3, requests: 5, dir }),
  api: async (method, path) => ({ status: 200, body: { method, path } }),
  files: async (verb, path, from, out) => ({ verb, path, from: from ?? null, out: out ?? null }),
};

describe("qt-muse CLI (MU-03, MU-05)", () => {
  it("引数を解釈する。不正なら UsageError (終了コード2)", () => {
    expect(parseArgs(["status", "--task", "https://muse.ai/t"])).toEqual({
      command: "status",
      options: { task: "https://muse.ai/t" },
    });
    expect(() => parseArgs(["bogus"])).toThrow(UsageError);
    expect(() => parseArgs(["status", "--task"])).toThrow(UsageError);
  });

  it("restart はドライバの再起動の結果を返す", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["restart"]))).toEqual({
      state: "restarted",
      stopped: 1,
      sign_in: "signed_in",
    });
  });

  it("export-login と import-login は --dir をドライバへ渡し、無ければ UsageError", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["export-login", "--dir", "/tmp/x"]))).toEqual({
      ok: true,
      cookies: 6,
    });
    expect(await runCommand(fakeDriver, parseArgs(["import-login", "--dir", "/tmp/x"]))).toEqual({
      ok: true,
      cookies: 6,
    });
    await expect(runCommand(fakeDriver, parseArgs(["export-login"]))).rejects.toThrow(UsageError);
  });

  it("submit は --goal の文面をドライバへ渡す", async () => {
    const out = (await runCommand(fakeDriver, parseArgs(["submit", "--goal", "やって"]))) as {
      task_url: string;
    };
    expect(out.task_url).toContain("goal=3");
  });

  it("history は {messages: [{role, text}]} を返し、--last で末尾だけ取る (MU-03, FIX-24)", async () => {
    const all = await runCommand(fakeDriver, parseArgs(["history", "--task", "u"]));
    expect(all).toEqual({
      messages: [
        { role: "human", text: "a" },
        { role: "muse", text: "b" },
        { role: "tool", text: "c" },
        { role: "muse", text: "d" },
      ],
    });
    const last2 = (await runCommand(
      fakeDriver,
      parseArgs(["history", "--task", "u", "--last", "2"]),
    )) as { messages: unknown[] };
    expect(last2.messages).toHaveLength(2);
    await expect(
      runCommand(fakeDriver, parseArgs(["history", "--task", "u", "--last", "abc"])),
    ).rejects.toThrow(UsageError);
    await expect(
      runCommand(fakeDriver, parseArgs(["history", "--task", "u", "--last", "0"])),
    ).rejects.toThrow(UsageError);
    expect(await runCommand(fakeDriver, parseArgs(["approve", "--task", "u"]))).toEqual({
      ok: true,
      card_kind: "MuseにCloudflareでexecuteを実行することを許可しますか？ 一度だけ許可",
      button: "一度だけ許可",
    });
    expect(await runCommand(fakeDriver, parseArgs(["deny", "--task", "u"]))).toEqual({
      ok: true,
    });
  });

  it("approve に --site があれば、そのドメインを常に許す承認へ渡す", async () => {
    expect(
      await runCommand(
        fakeDriver,
        parseArgs(["approve", "--task", "u", "--site", "googlevideo.com"]),
      ),
    ).toEqual({ ok: true, site: "googlevideo.com" });
  });

  it("approve の --lease-id は、走査の控えを消すためドライバへ渡す", async () => {
    const seen: (string | undefined)[] = [];
    const driver: DriverLike = {
      ...fakeDriver,
      approve: async (_taskUrl, leaseId) => {
        seen.push(leaseId);
        return { ok: true as const };
      },
      approveAuto: async (_taskUrl, leaseId) => {
        seen.push(leaseId);
        return { ok: true as const };
      },
    };
    await runCommand(driver, parseArgs(["approve", "--task", "u", "--lease-id", "lse_example"]));
    await runCommand(
      driver,
      parseArgs(["approve", "--task", "u", "--auto-approve", "true", "--lease-id", "lse_auto"]),
    );
    expect(seen).toEqual(["lse_example", "lse_auto"]);
  });

  it("approve に --auto-approve true があれば、自動承認へ渡し押したカードとボタンを返す", async () => {
    expect(
      await runCommand(fakeDriver, parseArgs(["approve", "--task", "u", "--auto-approve", "true"])),
    ).toEqual({
      ok: true,
      chat_title: "自動承認のサイドチャット",
      card_kind: "ssh-github-port-22",
      button: "このサイトで常に許可",
    });
  });

  it("archive は --task のスレッドをドライバへ渡す", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["archive", "--task", "u"]))).toEqual({
      ok: true,
      archived: true,
    });
    await expect(runCommand(fakeDriver, parseArgs(["archive"]))).rejects.toThrow(UsageError);
  });

  it("status / reply / cancel が通る", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["status", "--task", "u"]))).toEqual({
      state: "running",
      last_messages: [],
    });
    expect(
      await runCommand(fakeDriver, parseArgs(["reply", "--task", "u", "--text", "はい"])),
    ).toEqual({ ok: true });
    expect(await runCommand(fakeDriver, parseArgs(["cancel", "--task", "u"]))).toEqual({
      ok: true,
      diagnostics: "d",
    });
  });

  it("status の --identity-token は複数渡せてドライバへ届く", async () => {
    let seen: readonly string[] | undefined;
    const driver: DriverLike = {
      ...fakeDriver,
      status: async (_taskUrl, _owner, identityTokens) => {
        seen = identityTokens;
        return { state: "running", last_messages: [] };
      },
    };
    await runCommand(
      driver,
      parseArgs([
        "status",
        "--task",
        "u",
        "--identity-token",
        "tsk_0123456789abcdef",
        "--identity-token",
        "work/tsk_0123456789abcdef",
      ]),
    );
    expect(seen).toEqual(["tsk_0123456789abcdef", "work/tsk_0123456789abcdef"]);
  });

  it("list は --limit を解釈し、既定は20、出力は tasks の形 (FIX-21)", async () => {
    const five = (await runCommand(fakeDriver, parseArgs(["list", "--limit", "5"]))) as {
      tasks: { task_url: string; title: string; updated_at: string | null }[];
    };
    expect(five.tasks).toHaveLength(5);
    expect(five.tasks[0]).toEqual({
      task_url: "https://muse.ai/thread/0",
      title: "会話0",
      updated_at: null,
    });
    const dflt = (await runCommand(fakeDriver, parseArgs(["list"]))) as { tasks: unknown[] };
    expect(dflt.tasks).toHaveLength(20);
    expect(() => parseArgs(["list", "--limit", "abc"])).not.toThrow();
    await expect(runCommand(fakeDriver, parseArgs(["list", "--limit", "abc"]))).rejects.toThrow(
      UsageError,
    );
    await expect(runCommand(fakeDriver, parseArgs(["list", "--limit", "0"]))).rejects.toThrow(
      UsageError,
    );
  });

  it("record は --dir を渡し、api は方式とパスを位置引数で取る", async () => {
    expect(await runCommand(fakeDriver, parseArgs(["record", "--dir", "/tmp/r"]))).toEqual({
      ok: true,
      screens: 3,
      requests: 5,
      dir: "/tmp/r",
    });
    await expect(runCommand(fakeDriver, parseArgs(["record"]))).rejects.toThrow(UsageError);
    expect(await runCommand(fakeDriver, parseArgs(["api", "GET", "/api/x"]))).toEqual({
      status: 200,
      body: { method: "GET", path: "/api/x" },
    });
    expect(() => parseArgs(["api", "GET"])).toThrow(UsageError);
  });

  it("files は動詞と --path / --from を渡す", async () => {
    expect(
      await runCommand(fakeDriver, parseArgs(["files", "cat", "--path", "~/MEMORY.md"])),
    ).toEqual({
      verb: "cat",
      path: "~/MEMORY.md",
      from: null,
      out: null,
    });
    expect(
      await runCommand(
        fakeDriver,
        parseArgs(["files", "cat", "--path", "/v.mp4", "--out", "/tmp/v.mp4"]),
      ),
    ).toEqual({ verb: "cat", path: "/v.mp4", from: null, out: "/tmp/v.mp4" });
    await expect(
      runCommand(fakeDriver, parseArgs(["files", "rm", "--path", "/v.mp4", "--out", "/tmp/v.mp4"])),
    ).rejects.toThrow(UsageError);
    expect(
      await runCommand(
        fakeDriver,
        parseArgs(["files", "put", "--path", "/x.txt", "--from", "/tmp/x.txt"]),
      ),
    ).toEqual({ verb: "put", path: "/x.txt", from: "/tmp/x.txt", out: null });
    await expect(
      runCommand(fakeDriver, parseArgs(["files", "put", "--path", "/x.txt"])),
    ).rejects.toThrow(UsageError);
    expect(() => parseArgs(["files", "bogus", "--path", "/x"])).toThrow(UsageError);
  });

  it("main の終了コード: 成功 0、引数誤り 2", async () => {
    expect(await main(["status", "--task", "u"], fakeDriver)).toBe(EXIT.ok);
    expect(await main(["nope"], fakeDriver)).toBe(EXIT.usage);
  });
});

describe("panel (MU-20)", () => {
  it("--task が無ければ muse.ai の既定の画面、--limit で件数を絞る", async () => {
    const out = (await runCommand(fakeDriver, parseArgs(["panel", "--limit", "2"]))) as {
      status: string;
      items: unknown[];
    };
    expect(out.status).toBe("https://muse.ai");
    expect(out.items).toHaveLength(2);
    const withTask = (await runCommand(
      fakeDriver,
      parseArgs(["panel", "--task", "https://muse.ai/thread/x"]),
    )) as { status: string; items: unknown[] };
    expect(withTask.status).toBe("https://muse.ai/thread/x");
    expect(withTask.items).toHaveLength(20);
  });
});

describe("状態の整形 (MU-04)", () => {
  it("本物の承認カードがあれば needs_approval、停止ボタンがあれば running", () => {
    expect(
      toMuseStatus({
        stopVisible: false,
        approvalText: "許可しますか",
        approvalButtonPresent: true,
        messages: ["a"],
        errorText: null,
      }).state,
    ).toBe("needs_approval");
    expect(
      toMuseStatus({ stopVisible: true, approvalText: null, messages: [], errorText: null }).state,
    ).toBe("running");
  });

  it("承認の文だけでボタンが無ければ needs_approval にせず running", () => {
    expect(
      toMuseStatus({
        stopVisible: true,
        approvalText: "許可しますか",
        messages: ["a"],
        errorText: null,
      }).state,
    ).toBe("running");
    expect(
      toMuseStatus({
        stopVisible: true,
        approvalText: "許可しますか",
        approvalButtonPresent: false,
        messages: ["a"],
        errorText: null,
      }).state,
    ).toBe("running");
  });

  it("done では最後の応答から qt-report を取り出す", () => {
    const last = [
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "できました",
        pr: null,
        branch: null,
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n");
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages: ["途中", last],
      errorText: null,
    });
    expect(status.state).toBe("done");
    expect(status.report?.status).toBe("done");
  });
});
