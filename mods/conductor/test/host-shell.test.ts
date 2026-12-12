// FIX-32 (5): agent の ssh_host が自ホストなら、中継を通さずローカルで実行する
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { describe, expect, it } from "vitest";
import { createMuseAdapter } from "../src/adapters/muse.js";
import type { Caps, ProcessRun } from "../src/caps.js";
import {
  type SelfHost,
  detectSelfHost,
  isSelfHost,
  runArgvOnHost,
  runShellOnHost,
  shellQuoteHomePath,
} from "../src/host-shell.js";

type RunResult = Awaited<ReturnType<ProcessRun>>;

function ok(stdout: string): RunResult {
  return { exitCode: 0, stdout, stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
}

function recordingCaps(selfHost?: SelfHost, stdout = ""): { caps: Caps; runs: string[][] } {
  const runs: string[][] = [];
  const caps = {
    processRun: async (argv: readonly string[]) => {
      runs.push([...argv]);
      return ok(stdout);
    },
    ...(selfHost ? { selfHost: async () => selfHost } : {}),
  } as unknown as Caps;
  return { caps, runs };
}

describe("isSelfHost (FIX-32 (5))", () => {
  it("QT_RELAY_HOST と一致すれば自ホスト (hostname が中継名と違う mac-a-server でも)", () => {
    const self = { relayHost: "mac-a", hostname: "mac-a-server" };
    expect(isSelfHost("mac-a", self)).toBe(true);
    expect(isSelfHost("MAC-A", self)).toBe(true);
    expect(isSelfHost("mac-b", self)).toBe(false);
  });

  it("hostname と一致すれば自ホスト。ドメインを除いた短い名前とも比べる", () => {
    expect(isSelfHost("mac-a-server", { relayHost: null, hostname: "mac-a-server" })).toBe(true);
    expect(isSelfHost("macintosh", { relayHost: null, hostname: "Macintosh.local" })).toBe(true);
    expect(isSelfHost("Macintosh.local", { relayHost: null, hostname: "Macintosh.local" })).toBe(
      true,
    );
  });

  it("ssh://user@host:port の URI はホスト名で比べる", () => {
    const self = { relayHost: "win-a", hostname: "nixos" };
    expect(isSelfHost("ssh://user@win-a:2222", self)).toBe(true);
    expect(isSelfHost("ssh://win-a", self)).toBe(true);
    expect(isSelfHost("ssh://user@mac-b:22", self)).toBe(false);
  });

  it("部分一致や空の値では自ホストにしない", () => {
    const self = { relayHost: "mac-a", hostname: "mac-a-server" };
    expect(isSelfHost("m", self)).toBe(false);
    expect(isSelfHost("mac-a-server.example", self)).toBe(false);
    expect(isSelfHost("", self)).toBe(false);
    expect(isSelfHost("mac-a", { relayHost: null, hostname: null })).toBe(false);
    expect(isSelfHost("", { relayHost: "", hostname: "" })).toBe(false);
  });
});

describe("shellQuoteHomePath", () => {
  it("~/ で始まるパスは $HOME を引用符の外に出して展開できる形にする", () => {
    expect(shellQuoteHomePath("~/.local/libexec/claude-code/claude")).toBe(
      `"$HOME"/'.local/libexec/claude-code/claude'`,
    );
    expect(shellQuoteHomePath("~/.config/quartetto/keys/provider-a")).toBe(
      `"$HOME"/'.config/quartetto/keys/provider-a'`,
    );
  });

  it("~/ で始まらないパスは単引用符の引用のまま変わらない", () => {
    expect(shellQuoteHomePath("/opt/homebrew/bin/agy")).toBe("'/opt/homebrew/bin/agy'");
    expect(shellQuoteHomePath("agy")).toBe("'agy'");
    expect(shellQuoteHomePath("~agy/bin/agy")).toBe("'~agy/bin/agy'");
  });
});

describe("detectSelfHost", () => {
  it("printenv QT_RELAY_HOST と hostname の出力を読む", async () => {
    const runs: string[][] = [];
    const run = (async (argv: string[]) => {
      runs.push(argv);
      if (argv[0] === "printenv") return ok("mac-a\n");
      return ok("mac-a-server\n");
    }) as unknown as ProcessRun;
    expect(await detectSelfHost(run)).toEqual({ relayHost: "mac-a", hostname: "mac-a-server" });
    expect(runs).toEqual([["printenv", "QT_RELAY_HOST"], ["hostname"]]);
  });

  it("未設定 (printenv が 1 で終わる) や失敗は null", async () => {
    const run = (async (argv: string[]) => {
      if (argv[0] === "printenv") return { ...ok(""), exitCode: 1 };
      throw new Error("spawn failed");
    }) as unknown as ProcessRun;
    expect(await detectSelfHost(run)).toEqual({ relayHost: null, hostname: null });
  });
});

describe("runShellOnHost / runArgvOnHost", () => {
  const self = { relayHost: "mac-a", hostname: "mac-a-server" };

  it("自ホストなら /bin/sh -c でローカルに実行する", async () => {
    const { caps, runs } = recordingCaps(self);
    const out = await runShellOnHost(caps, "mac-a", "echo hi");
    expect(out.local).toBe(true);
    expect(runs).toEqual([["/bin/sh", "-c", "echo hi"]]);
  });

  it("他のホストは従来どおり ssh で実行する", async () => {
    const { caps, runs } = recordingCaps(self);
    const out = await runShellOnHost(caps, "mac-b", "echo hi");
    expect(out.local).toBe(false);
    expect(runs).toEqual([["ssh", "mac-b", "echo hi"]]);
  });

  it("selfHost を持たない Caps (クラウドの Conductor) では常に ssh", async () => {
    const { caps, runs } = recordingCaps();
    await runShellOnHost(caps, "mac-a", "echo hi");
    expect(runs).toEqual([["ssh", "mac-a", "echo hi"]]);
  });

  it("selfHost の取得に失敗したら自ホストは無いものとして ssh", async () => {
    const runs: string[][] = [];
    const caps = {
      processRun: async (argv: readonly string[]) => {
        runs.push([...argv]);
        return ok("");
      },
      selfHost: async () => {
        throw new Error("x");
      },
    } as unknown as Caps;
    await runShellOnHost(caps, "mac-a", "echo hi");
    expect(runs[0]?.[0]).toBe("ssh");
  });

  it("引数の実行は、自ホストなら引数のまま、他のホストは引用符つきの ssh", async () => {
    const local = recordingCaps(self);
    await runArgvOnHost(local.caps, "mac-a", ["qt-muse", "reply", "--text", "a b; c"]);
    expect(local.runs).toEqual([["qt-muse", "reply", "--text", "a b; c"]]);
    const remote = recordingCaps(self);
    await runArgvOnHost(remote.caps, "mac-b", ["qt-muse", "reply", "--text", "a b; c"]);
    expect(remote.runs).toEqual([["ssh", "mac-b", "'qt-muse' 'reply' '--text' 'a b; c'"]]);
  });
});

describe("muse アダプターの自ホスト (FIX-32 (5))", () => {
  const ctx: LeaseWithContext = {
    lease: {
      id: "lse_0123456789abcdef",
      agent_id: "muse-mac-b",
      task_id: "tsk_0123456789abcdef",
      external_ref: { task_url: "https://muse.ai/task/9" },
    },
    worker: { id: "muse-mac-b", kind: "muse", capabilities: [], config: { ssh_host: "mac-b" } },
    project: { id: "demo", repo: null, config: {} },
    task: { id: "tsk_0123456789abcdef", title: "タスク" },
  };

  it("Conductor が mac-b で動いていれば qt-muse を ssh なしで直接呼ぶ", async () => {
    const { caps, runs } = recordingCaps(
      { relayHost: "mac-b", hostname: "Macintosh" },
      JSON.stringify({ state: "running" }),
    );
    await createMuseAdapter(caps).status(ctx);
    expect(runs).toEqual([
      [
        "qt-muse",
        "status",
        "--task",
        "https://muse.ai/task/9",
        "--lease-id",
        "lse_0123456789abcdef",
        "--task-id",
        "tsk_0123456789abcdef",
        "--identity-token",
        "lse_0123456789abcdef",
        "--identity-token",
        "lse_01234567",
        "--identity-token",
        "lse0123",
        "--identity-token",
        "tsk_0123456789abcdef",
        "--identity-token",
        "tsk_01234567",
        "--identity-token",
        "tsk0123",
      ],
    ]);
  });
});
