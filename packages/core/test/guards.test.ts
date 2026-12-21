import { describe, expect, it } from "vitest";
import {
  type GuardContext,
  checkG06,
  checkG08,
  checkG09,
  checkG10,
  checkG11,
  checkG12,
  checkG16,
  checkG19,
  checkToolCallSync,
  pushDeployDirs,
} from "../src/pure/guards.js";

function ctx(overrides: Partial<GuardContext> = {}): GuardContext {
  return { operationRepository: "sample-team/quartetto", ...overrides };
}

function bash(command: string) {
  return { tool: "Bash", input: { command } };
}

describe("人間の許可を要らない (R-34)", () => {
  it("リポジトリ内への書き込み、書き込み系の Bash、gh、ssh は止めない", () => {
    for (const call of [
      { tool: "Write", input: { file_path: "/repo/src/a.ts" } },
      { tool: "Edit", input: { file_path: "/repo/src/a.ts" } },
      bash("rm -rf dist"),
      bash("gh pr list"),
      bash("ssh mac-b qt-muse submit --goal-file x"),
      bash('grep -e "a|b" src/a.ts > out.txt'),
      { tool: "mcp__claude-code-remote__send_message", input: {} },
      { tool: "mcp__quartetto-runner__qt_exec_start", input: { agent_id: "muse" } },
    ]) {
      expect(checkToolCallSync(call, ctx()).action, JSON.stringify(call)).toBe("allow");
    }
  });
});

describe("G-06 (FIX-26)", () => {
  const pr = (repo: string) => ({
    tool: "mcp__github__create_pull_request",
    input: { owner: "sample-team", repo },
  });
  it("direct のプロジェクトへの PR 作成は拒否 (branch_policy で決める)", () => {
    expect(
      checkG06(pr("quartetto"), ctx({ projectPolicies: { "sample-team/quartetto": "direct" } }))
        ?.action,
    ).toBe("deny");
    expect(
      checkG06(
        pr("particle-garden"),
        ctx({ projectPolicies: { "sample-team/particle-garden": "direct" } }),
      )?.action,
    ).toBe("deny");
  });
  it("pr のプロジェクトと、方針が分からないプロジェクトは対象外", () => {
    expect(
      checkG06(
        pr("color-journal"),
        ctx({ projectPolicies: { "sample-team/color-journal": "pr" } }),
      ),
    ).toBeNull();
    expect(checkG06(pr("quartetto"), ctx())).toBeNull();
  });
});

describe("G-06 (Bash)", () => {
  it("Hub への照会に失敗した場合は PR の作成だけを止める", () => {
    expect(checkG06(bash("gh pr create"), { projectPolicies: null })?.action).toBe("deny");
    expect(checkG06(bash("gh pr view"), { projectPolicies: null })).toBeNull();
  });
  it("別の作業場所に移ったらそのリポジトリの方針を適用する", () => {
    const applied = ctx({
      projectPolicies: { "team/demo": "direct" },
      repositories: new Map([["/other", "team/demo"]]),
      nonQuartettoDirs: new Set(["/other"]),
    });
    expect(checkG06(bash("cd /other && gh pr create"), applied)?.action).toBe("deny");
    expect(checkG06(bash("gh pr create"), applied)).toBeNull();
  });
  const policies = {
    "sample-team/quartetto": "direct",
    "sample-team/color-journal": "pr",
  } as const;
  const c = (extra = {}) => ctx({ projectPolicies: { ...policies }, ...extra });
  it("direct の repo への gh pr create・gh api の PR 作成は節ごとに拒否", () => {
    for (const cmd of [
      "gh pr create --title x",
      "cd /r && gh pr create --fill",
      "gh pr create -R sample-team/quartetto --fill",
      "gh pr create --repo=sample-team/quartetto",
      "gh api -X POST repos/sample-team/quartetto/pulls -f title=x",
      "gh api repos/sample-team/quartetto/pulls -f title=x",
      "git push && gh pr create",
      "gh api graphql -f query='mutation{createPullRequest(input:{}){clientMutationId}}'",
    ]) {
      expect(checkG06(bash(cmd), c())?.action, cmd).toBe("deny");
    }
  });
  it("pr の repo・未登録の repo・決められない場合・PR 作成でないものは通す", () => {
    for (const cmd of [
      "gh pr create -R sample-team/color-journal",
      "gh pr create -R sample-team/other",
      "gh api -X POST repos/sample-team/color-journal/pulls -f title=x",
      "gh api repos/sample-team/quartetto/pulls",
      "gh pr list -R sample-team/quartetto",
    ]) {
      expect(checkG06(bash(cmd), c()), cmd).toBeNull();
    }
    expect(
      checkG06(bash("cd /other && gh pr create"), c({ nonQuartettoDirs: new Set(["/other"]) })),
    ).toBeNull();
  });
});

describe("G-08", () => {
  it("CLI と GitHub API のマージを拒否し、読み取りには干渉しない", () => {
    for (const command of [
      "gh pr merge 42",
      "cd /repo && gh pr merge --squash",
      "gh api --method PUT repos/demo/app/pulls/3/merge",
      "gh api graphql -f query=mergePullRequest",
    ]) {
      expect(checkG08(bash(command))?.action, command).toBe("deny");
    }
    for (const tool of ["mcp__github__merge_pull_request", "mcp__github__enable_pr_auto_merge"]) {
      expect(checkG08({ tool, input: {} })?.action).toBe("deny");
    }
    expect(checkG08(bash("gh pr view 42"))).toBeNull();
  });
});

describe("G-09 / G-11", () => {
  it("main 以外への push は拒否", () => {
    expect(checkG09(bash("git push origin feature"))?.action).toBe("deny");
  });
  it("強制 push は拒否", () => {
    expect(checkG09(bash("git push --force origin main"))?.action).toBe("deny");
  });
  it("main への push は G-09 では止めない", () => {
    expect(checkG09(bash("git push origin main"))).toBeNull();
    expect(checkG09(bash("git push origin"))).toBeNull();
  });
  it("リダイレクトとパイプの後ろを push 先と読まない", () => {
    expect(checkG09(bash("CLAUDE_GIT_SKILL=push git push 2>&1 | tail -3"))).toBeNull();
    expect(checkG09(bash("git push origin main > /tmp/push.log 2>&1"))).toBeNull();
  });
  it("前に別の節があっても push を見る", () => {
    expect(checkG09(bash("cd /repo && git push origin feature"))?.action).toBe("deny");
    expect(checkG09(bash("true; git push --force origin main"))?.action).toBe("deny");
    expect(checkG09(bash("cd /repo\ngit push -f"))?.action).toBe("deny");
  });
  it("git -C <dir> push と +<refspec> も見る", () => {
    expect(checkG09(bash("git -C /repo push origin feature"))?.action).toBe("deny");
    expect(checkG09(bash("git push origin +main"))?.action).toBe("deny");
    expect(checkG09(bash("git push origin HEAD:refs/heads/main"))).toBeNull();
  });
  it("verify を実行できなければデプロイを拒否", async () => {
    expect((await checkG11(bash("wrangler deploy"), ctx()))?.action).toBe("deny");
  });
  it("verify が通れば許可を求めずに通す", async () => {
    const runVerify = async () => ({ ok: true, stage: "", tail: "" });
    expect((await checkG11(bash("wrangler deploy"), ctx({ runVerify })))?.action).toBe("allow");
    expect((await checkG11(bash("git push origin main"), ctx({ runVerify })))?.action).toBe(
      "allow",
    );
  });
  it("push は refspec の送り元を、デプロイと refspec の無い push は HEAD を確かめる", async () => {
    const seen: (string | undefined)[] = [];
    const runVerify = async (rev?: string) => {
      seen.push(rev);
      return { ok: true, stage: "", tail: "" };
    };
    await checkG11(bash("git push origin 7c8e0f6:main"), ctx({ runVerify }));
    await checkG11(bash("git push origin +abc123:refs/heads/main"), ctx({ runVerify }));
    await checkG11(bash("git push origin main"), ctx({ runVerify }));
    await checkG11(bash("git push"), ctx({ runVerify }));
    await checkG11(bash("wrangler deploy"), ctx({ runVerify }));
    expect(seen).toEqual(["7c8e0f6", "abc123", "main", "HEAD", "HEAD"]);
  });
  it("HEAD を動かす git の操作と push・デプロイが同じ呼び出しなら、verify を見ずに拒否", async () => {
    let called = 0;
    const runVerify = async () => {
      called++;
      return { ok: true, stage: "", tail: "" };
    };
    for (const cmd of [
      'git add a && CLAUDE_GIT_SKILL=commit git commit -m "x" && CLAUDE_GIT_SKILL=push git push',
      "git pull --no-rebase && git push",
      "git -C /repo commit -m x; pnpm deploy:hub",
    ]) {
      const decision = await checkG11(bash(cmd), ctx({ runVerify }));
      expect(decision?.action).toBe("deny");
      if (decision?.action === "deny") expect(decision.reason).toContain("同じ呼び出し");
    }
    expect(called).toBe(0);
    expect((await checkG11(bash("git log -1 && git push"), ctx({ runVerify })))?.action).toBe(
      "allow",
    );
  });
  it("送り元の verify が通らなければ拒否", async () => {
    const runVerify = async (rev?: string) =>
      rev === "HEAD"
        ? { ok: true, stage: "", tail: "" }
        : { ok: false, stage: "", tail: "", refusal: `${rev} は走行中` };
    const decision = await checkG11(bash("git push origin 7c8e0f6:main"), ctx({ runVerify }));
    expect(decision?.action).toBe("deny");
    if (decision?.action === "deny") expect(decision.reason).toContain("7c8e0f6");
  });
  it("verify が落ちたら段階つきで拒否", async () => {
    const runVerify = async () => ({ ok: false, stage: "test", tail: "1 failed" });
    const decision = await checkG11(bash("git push origin main"), ctx({ runVerify }));
    expect(decision?.action).toBe("deny");
    if (decision?.action === "deny") expect(decision.reason).toContain("test");
  });
  it("前に別の節がある push とデプロイも verify を通す", async () => {
    expect((await checkG11(bash("cd /repo && git push"), ctx()))?.action).toBe("deny");
    expect((await checkG11(bash("cd apps/hub && wrangler deploy"), ctx()))?.action).toBe("deny");
    const runVerify = async () => ({ ok: true, stage: "", tail: "" });
    expect((await checkG11(bash("git push 2>&1 | tail -3"), ctx({ runVerify })))?.action).toBe(
      "allow",
    );
    expect(await checkG11(bash("git status && git log -1"), ctx())).toBeNull();
  });
  it("package.json のデプロイの script と、前置きの付いた wrangler も verify を通す", async () => {
    const commands = [
      "./quartetto deploy",
      "pnpm quartetto deploy console",
      "./quartetto wrangler hub deploy",
      "cd apps/hub && ../../quartetto wrangler hub d1 migrations apply DB --remote",
      "pnpm run deploy:console",
      "pnpm deploy:console",
      "pnpm run deploy:hub",
      "pnpm --filter @quartetto/console run deploy:console",
      "pnpm -F @quartetto/hub run deploy",
      "pnpm --filter=@quartetto/hub run deploy",
      "npm run deploy:console",
      "npx wrangler deploy",
      "pnpm exec wrangler deploy",
      "pnpm --filter @quartetto/hub exec wrangler d1 migrations apply quartetto --remote",
      "CLOUDFLARE_API_TOKEN=x pnpm run deploy:hub 2>&1 | tail -5",
    ];
    for (const command of commands) {
      expect((await checkG11(bash(command), ctx()))?.action, command).toBe("deny");
    }
    for (const command of [
      "./quartetto deploy --dry-run",
      "./quartetto wrangler console deploy --dry-run",
      "pnpm run deploy-notes",
      "pnpm vitest run test/deploy.test.ts",
      "pnpm --filter @quartetto/console run build",
      "pnpm exec wrangler d1 migrations apply quartetto --local",
    ]) {
      expect(await checkG11(bash(command), ctx()), command).toBeNull();
    }
  });
  it("remote が quartetto でないフォルダへの push・デプロイは G-09 と G-11 を効かせない", async () => {
    const failing = async () => ({ ok: false, stage: "verify", tail: "NG" });
    const c = ctx({ nonQuartettoDirs: new Set(["~/nix-config"]), runVerify: failing });
    const cmd =
      "cd ~/nix-config && git add a && git commit -m x && git fetch -q origin && CLAUDE_GIT_SKILL=push git push";
    expect(await checkG11(bash(cmd), c)).toBeNull();
    expect(await checkG11(bash("git -C ~/nix-config push"), c)).toBeNull();
    expect(checkG09(bash("cd ~/nix-config && git push -f origin feature"), c)).toBeNull();
  });
  it("quartetto への push と、フォルダを決められない push は今までどおり verify する", async () => {
    const failing = async () => ({ ok: false, stage: "verify", tail: "NG" });
    const c = ctx({ nonQuartettoDirs: new Set(["~/nix-config"]), runVerify: failing });
    expect((await checkG11(bash("git push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("cd ~/quartetto && git push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("git -C ~/quartetto push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("cd $DIR && git push"), c))?.action).toBe("deny");
    expect((await checkG11(bash("cd ~/nix-config; cd - && git push"), c))?.action).toBe("deny");
    const mixed = "cd ~/nix-config && git push && cd ~/quartetto && git push";
    expect((await checkG11(bash(mixed), c))?.action).toBe("deny");
  });
  it("ssh で別の機械に渡すコマンドの中の push は、手元の push と見なさない", async () => {
    const failing = async () => ({ ok: false, stage: "verify", tail: "NG" });
    const remote =
      "ssh -p 2222 user@win-a 'cd /mnt/c/x/nix-config && git add a && git push -q origin feat/windows'";
    expect(checkG09(bash(remote))).toBeNull();
    expect(await checkG11(bash(remote), ctx({ runVerify: failing }))).toBeNull();
    // ssh の後に続く手元の push は今までどおり見る
    expect(checkG09(bash(`${remote} && git push origin feature`))?.action).toBe("deny");
  });
  it("pushDeployDirs は cd と git -C の対象を返す", () => {
    expect(pushDeployDirs("cd ~/a && git push")).toEqual(["~/a"]);
    expect(pushDeployDirs("cd /r && git -C sub push")).toEqual(["/r/sub"]);
    expect(pushDeployDirs("git push")).toEqual([]);
  });
  it("DP-02 の rollback は verify なしで許可", async () => {
    expect((await checkG11(bash("wrangler rollback"), ctx({ dp02: true })))?.action).toBe("allow");
  });
});

describe("G-10 / G-12", () => {
  it("生成物の直接編集は拒否", () => {
    const call = {
      tool: "Write",
      input: { file_path: "/repo/plugins/quartetto-worker/hooks/register.ts" },
    };
    expect(checkG10(call)?.action).toBe("deny");
  });
  it("wrangler secret put / delete / bulk は常に拒否", () => {
    expect(checkG12(bash("wrangler secret put X"))?.action).toBe("deny");
    expect(checkG12(bash("wrangler secret delete X"))?.action).toBe("deny");
    expect(checkG12(bash("wrangler secret bulk"))?.action).toBe("deny");
    expect(checkG12(bash("cd . && ./quartetto wrangler hub secret put KEY"))?.action).toBe("deny");
    expect(checkG12(bash("pnpm exec wrangler deploy --secrets-file file"))?.action).toBe("deny");
    expect(checkToolCallSync(bash("wrangler secret put X"), ctx()).action).toBe("deny");
  });
  it("wrangler secret list は G-12 の対象外", () => {
    expect(checkG12(bash("wrangler secret list"))).toBeNull();
  });
});

describe("G-16", () => {
  it("常駐する監視と Runner は停止させず、状態確認や無関係のサービス操作は通す", () => {
    for (const command of [
      "./quartetto stop",
      "sudo ./quartetto stop monitor",
      "launchctl bootout gui/501/org.nixos.quartetto-runner",
      "systemctl --user stop io.quartetto.012345.monitor.service",
      "systemctl --user disable --now io.quartetto.012345.runner",
    ])
      expect(checkG16(bash(command))?.action, command).toBe("deny");
    for (const command of [
      "./quartetto status monitor",
      "systemctl --user status io.quartetto.012345.monitor.service",
      "systemctl --user stop unrelated.service",
      "echo './quartetto stop'",
    ])
      expect(checkG16(bash(command)), command).toBeNull();
  });
  it("darwin-rebuild switch・activate は sudo や cd の後でも拒否", () => {
    for (const command of [
      "sudo darwin-rebuild switch --flake .#server",
      "cd ~/nix-config && git pull && sudo -n /run/current-system/sw/bin/darwin-rebuild switch --flake .#server",
      "nohup darwin-rebuild activate &",
    ]) {
      expect(checkToolCallSync(bash(command), ctx()).action, command).toBe("deny");
    }
  });
  it("Runnerを下ろす launchctl は拒否", () => {
    for (const command of [
      "launchctl bootout gui/501/org.nixos.quartetto-runner",
      "launchctl bootout gui/501/io.quartetto.1234.runner",
      "launchctl bootout gui/501/io.quartetto.host-lse_x gui/501/org.nixos.quartetto-runner",
      "launchctl unload ~/Library/LaunchAgents/org.nixos.quartetto-runner.plist",
      "launchctl remove org.nixos.quartetto-runner",
      "launchctl bootout gui/501/org.nixos.quartetto-monitor",
      "launchctl bootout gui/501/org.nixos.quartetto-relay-agent",
      'for a in $agents; do launchctl bootout "gui/$uid/$a"; done',
      "launchctl unload ~/Library/LaunchAgents/$label.plist",
    ]) {
      expect(checkG16(bash(command))?.action, command).toBe("deny");
    }
  });
  it("quartetto のエージェントを下ろす中身のスクリプトは、書くのも拒否", () => {
    const script =
      'agents="org.nixos.quartetto-monitor org.nixos.quartetto-runner"\nfor agent in $agents; do\n  launchctl bootout "gui/$uid/$agent" 2>/dev/null\ndone\n';
    expect(
      checkG16({ tool: "Write", input: { file_path: "/r/scripts/stop.sh", content: script } })
        ?.action,
    ).toBe("deny");
    expect(
      checkG16({
        tool: "Edit",
        input: { file_path: "/r/scripts/x.sh", old_string: "a", new_string: script },
      })?.action,
    ).toBe("deny");
    expect(
      checkG16({ tool: "Bash", input: { command: `cat > /tmp/stop.sh <<'EOF'\n${script}EOF` } })
        ?.action,
    ).toBe("deny");
    expect(
      checkG16({ tool: "Write", input: { file_path: "/r/docs/operations.md", content: script } }),
    ).toBeNull();
  });
  it("作るだけの darwin-rebuild、別のラベルへの kickstart、別のエージェント、当てる道具は通す", () => {
    for (const command of [
      "darwin-rebuild build --flake .#server",
      "launchctl kickstart -k gui/501/org.nixos.quartetto-monitor",
      "launchctl kickstart -k gui/$UID/org.nixos.quartetto-relay-agent",
      "launchctl kickstart -k gui/$(id -u)/com.example.app",
      "launchctl bootout gui/501/io.quartetto.host-lse_x",
      "launchctl bootout gui/$(id -u)/io.quartetto.host-lse_x",
      "scripts/apply-nix-config.sh server",
      "grep -n darwin-rebuild docs/operations.md",
    ]) {
      expect(checkG16(bash(command)), command).toBeNull();
    }
  });
});

describe("tool.call の入口", () => {
  it("通常の読み取りは許可", () => {
    expect(checkToolCallSync({ tool: "Read", input: {} }, ctx()).action).toBe("allow");
  });
});

describe("G-19: ssh 越しの署名を伴う xcodebuild は qt-gui-run で流す", () => {
  it("ssh で archive・署名を切らない build を直接流すのは拒否", () => {
    expect(
      checkG19(bash("ssh mac2 'cd app && xcodebuild -scheme App archive -archivePath out'"))
        ?.action,
    ).toBe("deny");
    expect(checkG19(bash('ssh mac2 "xcodebuild -exportArchive -archivePath a"'))?.action).toBe(
      "deny",
    );
    expect(checkG19(bash("ssh mac2 xcodebuild -scheme App build"))?.action).toBe("deny");
  });
  it("qt-gui-run を介すもの・署名を伴わない問い合わせ・手元の xcodebuild は通す", () => {
    expect(
      checkG19(bash("ssh mac2 'qt-gui-run -- xcodebuild -scheme App archive -archivePath out'")),
    ).toBeNull();
    expect(checkG19(bash("ssh mac2 'xcodebuild -version'"))).toBeNull();
    expect(checkG19(bash("ssh mac2 'xcodebuild -list -project App.xcodeproj'"))).toBeNull();
    expect(
      checkG19(bash("ssh mac2 'xcodebuild -scheme App build CODE_SIGNING_ALLOWED=NO'")),
    ).toBeNull();
    expect(checkG19(bash("xcodebuild -scheme App archive"))).toBeNull();
  });
});
