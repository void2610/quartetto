import {
  RELAY_FRAME_REVIVE,
  RELAY_FRAME_REVIVE_RESULT,
  RELAY_FRAME_STOP,
  RELAY_FRAME_STOP_RESULT,
  decodePowerResult,
  decodeRelayFrame,
  encodeRelayFrame,
} from "@quartetto/core/pure/relay";
import { describe, expect, it } from "vitest";
import { RelayAgent } from "../src/agent.js";
import {
  CONDUCTOR_LABEL,
  type ReviveDeps,
  defaultReviveDeps,
  reviveConductor,
  stopConductor,
} from "../src/power.js";

const DIR = "/Users/u/Library/LaunchAgents";
const WATCH = `${CONDUCTOR_LABEL}-watch`;
const CLAUDE_WATCH = `${CONDUCTOR_LABEL}-claude-watch`;

function fakeDeps(opts: {
  loaded: string[];
  running?: string[];
  plists?: string[];
  bootstrapFails?: string[];
  platform?: NodeJS.Platform;
}): ReviveDeps & { calls: string[][] } {
  const loaded = new Set(opts.loaded);
  const plists = new Set(
    (opts.plists ?? [CONDUCTOR_LABEL, WATCH, CLAUDE_WATCH]).map((l) => `${DIR}/${l}.plist`),
  );
  const calls: string[][] = [];
  return {
    calls,
    platform: opts.platform ?? "darwin",
    uid: 501,
    launchAgentsDir: DIR,
    fileExists: (p) => plists.has(p),
    launchctl: async (args) => {
      calls.push(args);
      const [cmd, target = ""] = args;
      if (cmd === "print") {
        const label = target.split("/").pop() ?? "";
        if (!loaded.has(label)) return { code: 113, output: "" };
        const pid = opts.running?.includes(label) ? "\tpid = 4242\n" : "";
        return {
          code: 0,
          output: `${label} = {\n\tstate = ${pid ? "running" : "not running"}\n${pid}}`,
        };
      }
      if (cmd === "bootout") {
        loaded.delete(target.split("/").pop() ?? "");
        return { code: 0, output: "" };
      }
      if (cmd === "bootstrap") {
        const label =
          (args[2] ?? "")
            .split("/")
            .pop()
            ?.replace(/\.plist$/, "") ?? "";
        if (opts.bootstrapFails?.includes(label)) return { code: 5, output: "Bootstrap failed: 5" };
        loaded.add(label);
        return { code: 0, output: "" };
      }
      return { code: 0, output: "" };
    },
  };
}

describe("reviveConductor", () => {
  it("下りている本体と見張りを読み込み直し、読み込み直した本体は起動し直さない", async () => {
    const deps = fakeDeps({ loaded: [] });
    const result = await reviveConductor(deps);
    expect(result.ok).toBe(true);
    const boots = deps.calls.filter((c) => c[0] === "bootstrap").map((c) => c[2]);
    expect(boots).toEqual([
      `${DIR}/${CONDUCTOR_LABEL}.plist`,
      `${DIR}/${WATCH}.plist`,
      `${DIR}/${CLAUDE_WATCH}.plist`,
    ]);
    expect(deps.calls.some((c) => c[0] === "kickstart")).toBe(false);
  });

  it("読み込まれたまま止まっている本体は kickstart -k で起動し直す", async () => {
    const deps = fakeDeps({ loaded: [CONDUCTOR_LABEL, WATCH, CLAUDE_WATCH] });
    const result = await reviveConductor(deps);
    expect(result).toEqual({ ok: true, lines: ["Conductor の本体を起動し直しました"] });
    expect(deps.calls).toContainEqual(["kickstart", "-k", `gui/501/${CONDUCTOR_LABEL}`]);
    expect(deps.calls.some((c) => c[0] === "bootstrap")).toBe(false);
  });

  it("nix-config を当てている間は何もしない", async () => {
    const deps = fakeDeps({
      loaded: ["io.quartetto.apply-nix"],
      running: ["io.quartetto.apply-nix"],
    });
    const result = await reviveConductor(deps);
    expect(result.ok).toBe(false);
    expect(deps.calls.every((c) => c[0] === "print")).toBe(true);
  });

  it("当て終わって読み込まれたまま残った当ての仕事は、当て中とみなさない", async () => {
    const deps = fakeDeps({
      loaded: ["io.quartetto.apply-nix", CONDUCTOR_LABEL, WATCH, CLAUDE_WATCH],
    });
    const result = await reviveConductor(deps);
    expect(result).toEqual({ ok: true, lines: ["Conductor の本体を起動し直しました"] });
  });

  it("Conductor のエージェントが無い Mac では何もしない", async () => {
    const deps = fakeDeps({ loaded: [], plists: [] });
    const result = await reviveConductor(deps);
    expect(result).toEqual({
      ok: false,
      lines: ["この Mac には Conductor のエージェントがありません"],
    });
  });

  it("読み込みに失敗したら ok を false にして理由を返す", async () => {
    const deps = fakeDeps({ loaded: [CONDUCTOR_LABEL], bootstrapFails: [WATCH] });
    const result = await reviveConductor(deps);
    expect(result.ok).toBe(false);
    expect(result.lines).toContain(`${WATCH} を読み込めませんでした: Bootstrap failed: 5`);
  });

  it("Mac でなければ起こし直さない", async () => {
    const deps = fakeDeps({ loaded: [], platform: "linux" });
    expect((await reviveConductor(deps)).ok).toBe(false);
    expect(deps.calls).toEqual([]);
  });
});

describe("RelayAgent の起こし直しの頼み", () => {
  const REQ = "c".repeat(32);

  it("頼みを受けたら revive を呼び、同じ ID で結果を返す", async () => {
    const sent: Uint8Array[] = [];
    const agent = new RelayAgent({
      send: (f) => sent.push(f),
      connectTcp: () => {
        throw new Error("使わない");
      },
      revive: async () => ({ ok: true, lines: ["Conductor の本体を起動し直しました"] }),
    });
    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_REVIVE, REQ));
    await new Promise((r) => setTimeout(r, 0));
    const frame = decodeRelayFrame(sent[0] ?? new Uint8Array());
    expect(frame?.type).toBe(RELAY_FRAME_REVIVE_RESULT);
    expect(frame?.streamId).toBe(REQ);
    expect(decodePowerResult(frame?.payload ?? new Uint8Array())).toEqual({
      ok: true,
      lines: ["Conductor の本体を起動し直しました"],
    });
  });

  it("revive が無ければ断りの結果を返す", async () => {
    const sent: Uint8Array[] = [];
    const agent = new RelayAgent({
      send: (f) => sent.push(f),
      connectTcp: () => {
        throw new Error("使わない");
      },
    });
    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_REVIVE, REQ));
    await new Promise((r) => setTimeout(r, 0));
    const frame = decodeRelayFrame(sent[0] ?? new Uint8Array());
    expect(decodePowerResult(frame?.payload ?? new Uint8Array())?.ok).toBe(false);
  });
});

describe("stopConductor", () => {
  it("見張り 2 つを先に、本体を最後に下ろす", async () => {
    const deps = fakeDeps({ loaded: [CONDUCTOR_LABEL, WATCH, CLAUDE_WATCH] });
    const result = await stopConductor(deps);
    expect(result.ok).toBe(true);
    expect(deps.calls.filter((c) => c[0] === "bootout").map((c) => c[1])).toEqual([
      `gui/501/${WATCH}`,
      `gui/501/${CLAUDE_WATCH}`,
      `gui/501/${CONDUCTOR_LABEL}`,
    ]);
  });

  it("どれも読み込まれていなければ、すでに止まっていると返す", async () => {
    const deps = fakeDeps({ loaded: [] });
    expect(await stopConductor(deps)).toEqual({
      ok: true,
      lines: ["Conductor はすでに止まっています"],
    });
  });

  it("nix-config を当てている間は下ろさない", async () => {
    const deps = fakeDeps({
      loaded: ["io.quartetto.apply-nix", CONDUCTOR_LABEL],
      running: ["io.quartetto.apply-nix"],
    });
    expect((await stopConductor(deps)).ok).toBe(false);
    expect(deps.calls.some((c) => c[0] === "bootout")).toBe(false);
  });
});

describe("RelayAgent の終了の頼み", () => {
  it("頼みを受けたら stop を呼び、同じ ID で終了の結果を返す", async () => {
    const sent: Uint8Array[] = [];
    const agent = new RelayAgent({
      send: (f) => sent.push(f),
      connectTcp: () => {
        throw new Error("使わない");
      },
      stop: async () => ({ ok: true, lines: ["下ろしました"] }),
    });
    agent.handleFrame(encodeRelayFrame(RELAY_FRAME_STOP, "d".repeat(32)));
    await new Promise((r) => setTimeout(r, 0));
    const frame = decodeRelayFrame(sent[0] ?? new Uint8Array());
    expect(frame?.type).toBe(RELAY_FRAME_STOP_RESULT);
    expect(frame?.streamId).toBe("d".repeat(32));
  });
});

describe("接続設定ごとの常駐ジョブ", () => {
  const env = { HOME: "/Users/test", QT_SERVICE_MANAGER: "profile" };
  const label = defaultReviveDeps(env).managedLabel ?? "";
  it("既定の Nix 版と、別の設定ファイルのジョブを区別する", () => {
    expect(defaultReviveDeps({ HOME: env.HOME }).managedLabel).toBeUndefined();
    expect(label).toMatch(/^io\.quartetto\.[\da-f]{16}\.conductor$/);
    expect(
      defaultReviveDeps({ HOME: env.HOME, QT_CONNECTION_FILE: "/tmp/demo.json" }).managedLabel,
    ).not.toBe(label);
  });
  it("macOS は同じ接続設定の Conductor だけを扱う", async () => {
    const deps = fakeDeps({ loaded: [CONDUCTOR_LABEL, WATCH], plists: [CONDUCTOR_LABEL, label] });
    deps.managedLabel = label;
    expect((await reviveConductor(deps)).ok).toBe(true);
    expect((await stopConductor(deps)).ok).toBe(true);
    expect(deps.calls).toContainEqual(["bootstrap", "gui/501", `${DIR}/${label}.plist`]);
    expect(deps.calls).toContainEqual(["bootout", `gui/501/${label}`]);
    expect(JSON.stringify(deps.calls)).not.toContain("nixos");
  });
  it("Linux は登録済みのユーザーユニットだけを扱う", async () => {
    const deps = fakeDeps({ loaded: [], platform: "linux" });
    deps.managedLabel = label;
    deps.systemctl = async (args) => {
      deps.calls.push(args);
      return { code: 0 };
    };
    expect((await reviveConductor(deps)).ok).toBe(false);
    deps.fileExists = (path) => path === `${DIR}/${label}.service`;
    expect((await reviveConductor(deps)).ok).toBe(true);
    expect((await stopConductor(deps)).ok).toBe(true);
    expect(deps.calls).toEqual([
      ["--user", "restart", `${label}.service`],
      ["--user", "stop", `${label}.service`],
    ]);
  });
});
