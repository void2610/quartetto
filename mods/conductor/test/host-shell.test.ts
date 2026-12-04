// FIX-32 (5): executor の ssh_host が自ホストなら、中継を通さずローカルで実行する
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps, ProcessRun } from "../src/caps.js";
import { createMuseAdapter } from "../src/executors/muse.js";
import {
  type SelfHost,
  detectSelfHost,
  isSelfHost,
  runArgvOnHost,
  runShellOnHost,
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
  it("QT_RELAY_HOST と一致すれば自ホスト (hostname が中継名と違う m1server でも)", () => {
    const self = { relayHost: "m1", hostname: "m1server" };
    expect(isSelfHost("m1", self)).toBe(true);
    expect(isSelfHost("M1", self)).toBe(true);
    expect(isSelfHost("m5", self)).toBe(false);
  });

  it("hostname と一致すれば自ホスト。ドメインを除いた短い名前とも比べる", () => {
    expect(isSelfHost("m1server", { relayHost: null, hostname: "m1server" })).toBe(true);
    expect(isSelfHost("macintosh", { relayHost: null, hostname: "Macintosh.local" })).toBe(true);
    expect(isSelfHost("Macintosh.local", { relayHost: null, hostname: "Macintosh.local" })).toBe(
      true,
    );
  });

  it("ssh://user@host:port の URI はホスト名で比べる", () => {
    const self = { relayHost: "w1", hostname: "nixos" };
    expect(isSelfHost("ssh://shuya@w1:2222", self)).toBe(true);
    expect(isSelfHost("ssh://w1", self)).toBe(true);
    expect(isSelfHost("ssh://shuya@m5:22", self)).toBe(false);
  });

  it("部分一致や空の値では自ホストにしない", () => {
    const self = { relayHost: "m1", hostname: "m1server" };
    expect(isSelfHost("m", self)).toBe(false);
    expect(isSelfHost("m1server.example", self)).toBe(false);
    expect(isSelfHost("", self)).toBe(false);
    expect(isSelfHost("m1", { relayHost: null, hostname: null })).toBe(false);
    expect(isSelfHost("", { relayHost: "", hostname: "" })).toBe(false);
  });
});

describe("detectSelfHost", () => {
  it("printenv QT_RELAY_HOST と hostname の出力を読む", async () => {
    const runs: string[][] = [];
    const run = (async (argv: string[]) => {
      runs.push(argv);
      if (argv[0] === "printenv") return ok("m1\n");
      return ok("m1server\n");
    }) as unknown as ProcessRun;
    expect(await detectSelfHost(run)).toEqual({ relayHost: "m1", hostname: "m1server" });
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
  const self = { relayHost: "m1", hostname: "m1server" };

  it("自ホストなら /bin/sh -c でローカルに実行する", async () => {
    const { caps, runs } = recordingCaps(self);
    const out = await runShellOnHost(caps, "m1", "echo hi");
    expect(out.local).toBe(true);
    expect(runs).toEqual([["/bin/sh", "-c", "echo hi"]]);
  });

  it("他のホストは従来どおり ssh で実行する", async () => {
    const { caps, runs } = recordingCaps(self);
    const out = await runShellOnHost(caps, "m5", "echo hi");
    expect(out.local).toBe(false);
    expect(runs).toEqual([["ssh", "m5", "echo hi"]]);
  });

  it("selfHost を持たない Caps (クラウドの Conductor) では常に ssh", async () => {
    const { caps, runs } = recordingCaps();
    await runShellOnHost(caps, "m1", "echo hi");
    expect(runs).toEqual([["ssh", "m1", "echo hi"]]);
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
    await runShellOnHost(caps, "m1", "echo hi");
    expect(runs[0]?.[0]).toBe("ssh");
  });

  it("引数の実行は、自ホストなら引数のまま、他のホストは引用符つきの ssh", async () => {
    const local = recordingCaps(self);
    await runArgvOnHost(local.caps, "m1", ["qt-muse", "reply", "--text", "a b; c"]);
    expect(local.runs).toEqual([["qt-muse", "reply", "--text", "a b; c"]]);
    const remote = recordingCaps(self);
    await runArgvOnHost(remote.caps, "m5", ["qt-muse", "reply", "--text", "a b; c"]);
    expect(remote.runs).toEqual([["ssh", "m5", "'qt-muse' 'reply' '--text' 'a b; c'"]]);
  });
});

describe("muse アダプターの自ホスト (FIX-32 (5))", () => {
  const ctx: LeaseWithContext = {
    lease: {
      id: "lse_0123456789abcdef",
      executor_id: "muse-m5",
      task_id: "tsk_0123456789abcdef",
      external_ref: { task_url: "https://muse.ai/task/9" },
    },
    executor: { id: "muse-m5", kind: "muse", capabilities: [], config: { ssh_host: "m5" } },
    project: { id: "demo", repo: null, config: {} },
    task: { id: "tsk_0123456789abcdef", title: "タスク" },
  };

  it("Conductor が m5 で動いていれば qt-muse を ssh なしで直接呼ぶ", async () => {
    const { caps, runs } = recordingCaps(
      { relayHost: "m5", hostname: "Macintosh" },
      JSON.stringify({ state: "running" }),
    );
    await createMuseAdapter(caps).status(ctx);
    expect(runs).toEqual([["qt-muse", "status", "--task", "https://muse.ai/task/9"]]);
  });
});
