import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it } from "vitest";
import { hostPlatformOf, residentStopShell } from "../src/adapters/host-platform.js";
import { branchSlug, unpushedWorkRefusal } from "../src/adapters/workspace-git.js";
import { localPaths, repoDirName } from "../src/adapters/workspace.js";
import type { Caps } from "../src/caps.js";
import { AGENT_CONFIG, PROJECT_CONFIG } from "./fixtures.js";

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    agent_id: "mac-a",
    task_id: "tsk_0123456789abcdef",
    external_ref: { runner_request_id: "request" },
  },
  worker: {
    id: "mac-a",
    kind: "claude-cli",
    capabilities: ["coding", "os:macos"],
    config: {
      ...AGENT_CONFIG["claude-cli"],
      ssh_user: "user",
      one_lease_per_project: true,
    },
  },
  project: {
    id: "demo",
    repo: "https://github.com/sample-team/demo",
    config: { ...PROJECT_CONFIG },
  },
  task: { id: "tsk_0123456789abcdef", title: "Fix the thing" },
};

function fakeCaps(output = "dirty=0 unpushed=0") {
  const scripts: string[] = [];
  const caps = {
    processRun: async (argv: string[]) => {
      scripts.push(argv.at(-1) ?? "");
      return { exitCode: 0, stdout: output, stderr: "" };
    },
  } as unknown as Caps;
  return { caps, scripts };
}

it("repoDirName と branchSlug と localPaths", () => {
  expect(repoDirName("https://github.com/sample-team/demo")).toBe("demo");
  expect(repoDirName("git@github.com:sample-team/quartetto.git")).toBe("quartetto");
  expect(repoDirName("sample-team/quartetto")).toBe("quartetto");
  expect(branchSlug(ctx)).toBe("fix-the-thing");
  const paths = localPaths(ctx);
  // R-38: worktree を作らず、普段のフォルダで作業する
  expect(paths.repoDir).toBe("$HOME/Documents/GitHub/demo");
  expect(Object.keys(paths)).not.toContain("worktree");
  expect(paths.label).toBe("io.quartetto.host-lse_0123456789abcdef");
});

it("未 push の変更があれば、閉じない理由を件数つきで返す (9.3)", async () => {
  const { caps } = fakeCaps("dirty=2 unpushed=1");
  expect(await unpushedWorkRefusal(caps, ctx)).toContain(
    "未コミットの変更 2 件、未 push のコミット 1 件",
  );
  expect(await unpushedWorkRefusal(fakeCaps().caps, ctx)).toBeNull();
});

const localCtx: LeaseWithContext = {
  ...ctx,
  lease: {
    ...ctx.lease,
    external_ref: { ...ctx.lease.external_ref, workdir: "/Users/user/Projects/SkyRacer" },
  },
  project: {
    id: "ultra",
    repo: null,
    config: {
      local: { host: "mac-a", path: "/Users/user/Projects/SkyRacer" },
      branch_policy: { mode: "direct", base: "main" },
    },
  },
};

it("未 push の判定は remote が無ければ 0 として数える", async () => {
  const { caps, scripts } = fakeCaps();
  await unpushedWorkRefusal(caps, localCtx);
  const check = scripts.find((s) => s.includes("status --porcelain")) ?? "";
  expect(check).toContain('if [ -n "$(git -C "/Users/user/Projects/SkyRacer" remote)" ]');
  expect(check).toContain("else unpushed=0; fi");
});

it("platform が無い・知らない値なら Mac と推し量らず誤りにする", () => {
  expect(hostPlatformOf({ platform: "darwin" })).toBe("darwin");
  expect(hostPlatformOf({ platform: "linux" })).toBe("linux");
  expect(() => hostPlatformOf({})).toThrow("config.platform が無いか知らない値");
  expect(() => hostPlatformOf({ platform: "win32" })).toThrow("config.platform");
});

it("CLI の停止は起動先の OS だけに対応するコマンドを使う", () => {
  const label = "org.quartetto.worker-example";
  expect(residentStopShell("darwin", label).join("\n")).toContain(
    `launchctl bootout "gui/$(id -u)/${label}"`,
  );
  expect(residentStopShell("linux", label).join("\n")).toContain(
    `systemctl --user stop "${label}.service"`,
  );
});
