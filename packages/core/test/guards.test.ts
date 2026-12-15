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
  checkG17,
  checkG18,
  checkG19,
  checkG20,
  checkToolCallSync,
  pushDeployDirs,
} from "../src/pure/guards.js";
import { extractPrRefs, mergeGrantOf } from "../src/pure/merge-grant.js";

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
      { tool: "mcp__quartetto-conductor__qt_exec_start", input: { agent_id: "muse" } },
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
  const at = (min: number) => `2026-12-04T00:${String(min).padStart(2, "0")}:00Z`;
  const nowAt = (min: number) => Date.parse(at(min));
  const human = (min: number, text: string, action = "note") => ({
    kind: "message" as const,
    action,
    text,
    created_at: at(min),
  });
  const reply = (min: number, text: string) => ({
    kind: "reply" as const,
    text,
    created_at: at(min),
  });
  const g08 = (command: string, items: Parameters<typeof mergeGrantOf>[0], min = 30) =>
    checkG08(bash(command), ctx({ mergeGrant: mergeGrantOf(items), nowMs: nowAt(min) }));
  const mcpMerge = (repo: string, items: Parameters<typeof mergeGrantOf>[0]) =>
    checkG08(
      {
        tool: "mcp__github__merge_pull_request",
        input: { owner: "sample-team", repo, pullNumber: 445 },
      },
      { mergeGrant: mergeGrantOf(items), nowMs: nowAt(30) },
    );

  it("番号付きの言いつけはその PR だけを通し、別の PR と別の repo の同じ番号は止める", () => {
    const items = [human(17, "sample-team/quartetto#445 マージしろ")];
    expect(g08("gh pr merge 445 --squash", items)).toBeNull();
    expect(g08("gh pr merge 445 --repo sample-team/quartetto --squash", items)).toBeNull();
    expect(g08("gh pr merge https://github.com/sample-team/quartetto/pull/445", items)).toBeNull();
    expect(g08("gh api -X PUT repos/sample-team/quartetto/pulls/445/merge", items)).toBeNull();
    expect(mcpMerge("quartetto", items)).toBeNull();
    const other = g08("gh pr merge 446 --squash", items);
    expect(other?.action).toBe("deny");
    expect((other as { reason: string }).reason).toContain("sample-team/quartetto#445");
    expect(g08("gh pr merge 445 -R sample-team/tsubuniwa", items)?.action).toBe("deny");
    expect(g08("gh pr merge 445 && gh pr merge 446", items)?.action).toBe("deny");
    expect(mcpMerge("demo", items)?.action).toBe("deny");
  });

  it("#番号だけの言いつけは、それまでの返事に書かれた repo で補う", () => {
    const items = [
      reply(10, "sample-team/demo#445 の CI が通りました"),
      human(17, "#445 マージして"),
    ];
    expect(g08("gh pr merge 445 -R sample-team/demo", items)).toBeNull();
    expect(g08("gh pr merge 445 -R sample-team/quartetto", items)?.action).toBe("deny");
  });

  it("番号の無い言いつけは、直前の Conductor の返事に書かれた PR だけを通す", () => {
    const items = [
      reply(5, "sample-team/demo#9 も承認されています"),
      reply(16, "sample-team/quartetto#445 と sample-team/quartetto#447 はマージ可です"),
      human(17, "全部マージしろ"),
    ];
    expect(g08("gh pr merge 445", items)).toBeNull();
    expect(g08("gh pr merge 447", items)).toBeNull();
    expect(g08("gh pr merge 9 -R sample-team/demo", items)?.action).toBe("deny");
  });

  it("番号の無い言いつけで直前の返事に PR が無ければ止め、聞き返すよう示す", () => {
    const items = [reply(16, "テストが通りました"), human(17, "マージしろ")];
    const out = g08("gh pr merge 445", items);
    expect(out?.action).toBe("deny");
    expect((out as { reason: string }).reason).toContain("聞き返して");
  });

  it("1時間を過ぎたら通さない", () => {
    const items = [human(17, "sample-team/quartetto#445 マージしろ")];
    expect(
      checkG08(bash("gh pr merge 445"), {
        mergeGrant: mergeGrantOf(items),
        nowMs: Date.parse("2026-12-04T01:18:00Z"),
      })?.action,
    ).toBe("deny");
  });

  it("人間以外の発言 (qt-wake・Conductor の返事・カードの答え) では許可が生まれない", () => {
    const items = [
      human(10, "[qt-wake] sample-team/quartetto#445 マージしろ"),
      reply(11, "sample-team/quartetto#445 をマージしろと言われたらします"),
      human(12, "言われたときだけ：sample-team/quartetto#445 をマージして", "answer"),
    ];
    expect(mergeGrantOf(items)).toEqual({ prs: [], unresolvedUntil: null });
    expect(g08("gh pr merge 445", items)?.action).toBe("deny");
  });

  it("「マージしないで」は、マージの言いつけに数えない", () => {
    expect(mergeGrantOf([human(20, "まだ #445 はマージしないで")]).prs).toEqual([]);
  });

  it("PR の書き方 (URL・owner/name#番号・#番号・PR 番号) を読む", () => {
    expect(
      extractPrRefs(
        "https://github.com/sample-team/demo/pull/3 と sample-team/quartetto#445、#12、PR 7",
      ),
    ).toEqual([
      { repo: "sample-team/demo", number: 3 },
      { repo: "sample-team/quartetto", number: 445 },
      { repo: null, number: 12 },
      { repo: null, number: 7 },
    ]);
  });

  it("言いつけが生きていても、指す PR を決められないマージは止める", () => {
    const items = [human(17, "sample-team/quartetto#445 マージしろ")];
    expect(g08("gh pr merge --squash", items)?.action).toBe("deny");
    expect(
      g08(
        "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
        items,
      )?.action,
    ).toBe("deny");
  });
  it("マージ系は常に拒否", () => {
    expect(checkG08({ tool: "mcp__github__merge_pull_request", input: {} })?.action).toBe("deny");
    expect(checkG08(bash("gh pr merge 1"))?.action).toBe("deny");
  });
  it("連結したコマンドの途中の gh pr merge も拒否", () => {
    expect(checkG08(bash("cd ../demo && gh pr merge 7 --squash"))?.action).toBe("deny");
    expect(checkG08(bash("gh pr view 7; GH_TOKEN=x gh pr merge 7"))?.action).toBe("deny");
    expect(checkG08(bash("true || gh pr merge 7"))?.action).toBe("deny");
  });
  it("gh api の merge (REST の PUT と GraphQL の mutation) も拒否", () => {
    expect(checkG08(bash("gh api -X PUT repos/sample-team/demo/pulls/7/merge"))?.action).toBe(
      "deny",
    );
    expect(
      checkG08(
        bash("gh api --method=PUT repos/sample-team/demo/pulls/7/merge -f merge_method=squash"),
      )?.action,
    ).toBe("deny");
    expect(
      checkG08(
        bash(
          "gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
        ),
      )?.action,
    ).toBe("deny");
    expect(
      checkG08(
        bash(
          "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }'",
        ),
      )?.action,
    ).toBe("deny");
  });
  it("マージでない gh は G-08 の対象外", () => {
    expect(checkG08(bash("gh pr view 7 --comments"))).toBeNull();
    expect(checkG08(bash("gh api repos/sample-team/demo/pulls/7/merge"))).toBeNull();
    expect(checkG08(bash("gh pr list --search merged"))).toBeNull();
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
      input: { file_path: "/repo/plugins/quartetto-conductor/hooks/register.ts" },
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
      "systemctl --user restart io.quartetto.012345.conductor.service",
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
  it("Conductor のエージェントを下ろす launchctl は拒否", () => {
    for (const command of [
      "launchctl bootout gui/501/org.nixos.quartetto-conductor",
      "launchctl bootout gui/501/io.quartetto.1234.conductor",
      "launchctl bootout gui/501/io.quartetto.host-lse_x gui/501/org.nixos.quartetto-conductor",
      "launchctl unload ~/Library/LaunchAgents/org.nixos.quartetto-conductor.plist",
      "launchctl remove org.nixos.quartetto-conductor",
      "launchctl bootout gui/501/org.nixos.quartetto-conductor-watch",
      "launchctl bootout gui/501/org.nixos.quartetto-relay-agent",
      'for a in $agents; do launchctl bootout "gui/$uid/$a"; done',
      "launchctl unload ~/Library/LaunchAgents/$label.plist",
    ]) {
      expect(checkG16(bash(command))?.action, command).toBe("deny");
    }
  });
  it("quartetto のエージェントを下ろす中身のスクリプトは、書くのも拒否", () => {
    const script =
      'agents="org.nixos.quartetto-conductor-watch org.nixos.quartetto-conductor"\nfor agent in $agents; do\n  launchctl bootout "gui/$uid/$agent" 2>/dev/null\ndone\n';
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
  it("Conductor 本体への kickstart は、変数のラベル・ssh 越しでも拒否し、予約の道具を案内する", () => {
    for (const command of [
      "launchctl kickstart -k gui/501/org.nixos.quartetto-conductor",
      "launchctl kickstart -k gui/501/io.quartetto.1234.conductor",
      "launchctl kickstart -k gui/$UID/org.nixos.quartetto-conductor",
      "launchctl kickstart -k gui/$(id -u)/org.nixos.quartetto-conductor",
      'launchctl kickstart -k "gui/$uid/$label"',
      "ssh somehost 'launchctl kickstart -k gui/501/org.nixos.quartetto-conductor'",
      'ssh somehost "launchctl kickstart -k gui/$UID/$label"',
    ]) {
      const decision = checkG16(bash(command));
      expect(decision?.action, command).toBe("deny");
      if (decision?.action === "deny") {
        expect(decision.reason, command).toContain("qt_conductor_restart_request");
      }
    }
  });
  it("Conductor 本体を kickstart する中身のスクリプトは、書くのも拒否", () => {
    const script = "#!/bin/sh\nlaunchctl kickstart -k gui/501/org.nixos.quartetto-conductor\n";
    expect(
      checkG16({ tool: "Write", input: { file_path: "/r/scripts/restart.sh", content: script } })
        ?.action,
    ).toBe("deny");
    expect(
      checkG16({
        tool: "Edit",
        input: { file_path: "/r/scripts/x.sh", old_string: "a", new_string: script },
      })?.action,
    ).toBe("deny");
    expect(
      checkG16({
        tool: "Bash",
        input: { command: `cat > /tmp/restart.sh <<'EOF'\n${script}EOF` },
      })?.action,
    ).toBe("deny");
    expect(
      checkG16({ tool: "Write", input: { file_path: "/r/docs/operations.md", content: script } }),
    ).toBeNull();
  });
  it("作るだけの darwin-rebuild、別のラベルへの kickstart、別のエージェント、当てる道具は通す", () => {
    for (const command of [
      "darwin-rebuild build --flake .#server",
      "launchctl kickstart -k gui/501/org.nixos.quartetto-conductor-watch",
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

describe("G-17: Claude の Worker は 理由を確認する", () => {
  const start = (input: Record<string, unknown>) => ({
    tool: "mcp__quartetto-conductor__qt_exec_start",
    input,
  });
  const claude = ctx({ claudeAgentIds: ["mac-a", "mac-b", "win-a"] });
  it("明示指定の Claude に理由を求め、自動割り当ては通す", () => {
    expect(checkG17(start({ agent_id: "mac-a" }), claude)?.action).toBe("deny");
    expect(checkG17(start({}), claude)).toBeNull();
    expect(checkG17(start({ agent_id: "win-a", claude_reason: "  " }), claude)?.action).toBe(
      "deny",
    );
  });
  it("Muse への開始と、理由を書いた Claude の Worker の開始は通す", () => {
    expect(checkG17(start({ agent_id: "muse" }), claude)).toBeNull();
    expect(
      checkG17(
        start({ agent_id: "win-a", claude_reason: "UE のエディタは win-a でしか動かない" }),
        claude,
      ),
    ).toBeNull();
    expect(checkG17({ tool: "Bash", input: { command: "ls" } }, claude)).toBeNull();
  });
});

describe("G-18: Conductor の裏のエージェントは会話を引き継がず軽いモデルで走らせる", () => {
  const agent = (input: Record<string, unknown>) => ({ tool: "Agent", input });
  it("fork と、model を省いた・重いモデルの呼び出しは拒否", () => {
    expect(checkG18(agent({ subagent_type: "fork", prompt: "x" }))?.action).toBe("deny");
    expect(checkG18(agent({ subagent_type: "fork", model: "sonnet" }))?.action).toBe("deny");
    expect(checkG18(agent({ prompt: "x" }))?.action).toBe("deny");
    expect(checkG18(agent({ model: "opus" }))?.action).toBe("deny");
  });
  it("sonnet・haiku の新しいエージェントと、Agent 以外は通す", () => {
    expect(checkG18(agent({ subagent_type: "Explore", model: "sonnet" }))).toBeNull();
    expect(checkG18(agent({ model: "haiku" }))).toBeNull();
    expect(checkG18({ tool: "Bash", input: { command: "ls" } })).toBeNull();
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

describe("G-20: Console の画面と道具の直しは Worker に任せる", () => {
  const root = ctx({ sessionRoot: "/repo" });
  const write = (file_path: string) => ({ tool: "Write", input: { file_path } });

  it("apps/console/ と tools/ の下への Edit・Write・NotebookEdit は拒否し、渡し先を示す", () => {
    for (const call of [
      { tool: "Edit", input: { file_path: "/repo/apps/console/src/App.tsx" } },
      write("/repo/apps/console/src/App.tsx"),
      write("/repo/tools/qt-muse/run.sh"),
      { tool: "Edit", input: { file_path: "/repo/tools/console-smoke/run.sh" } },
      { tool: "NotebookEdit", input: { notebook_path: "/repo/apps/console/note.ipynb" } },
      { tool: "NotebookEdit", input: { notebook_path: "/repo/tools/note.ipynb" } },
      // repo の根からの相対パスと、".." で対象へ入るパスも見る
      write("apps/console/src/App.tsx"),
      write("tools/qt-muse/run.sh"),
      write("/repo/docs/../tools/qt-muse/run.sh"),
      write("/repo/apps/console/../console/src/App.tsx"),
    ]) {
      const decision = checkG20(call, root);
      expect(decision?.action, JSON.stringify(call)).toBe("deny");
      if (decision?.action === "deny") {
        expect(decision.reason).toContain("qt_exec_start で自動割り当てに任せる");
      }
      expect(checkToolCallSync(call, root).action, JSON.stringify(call)).toBe("deny");
    }
  });

  it("packages/core・mods・apps/hub・docs の下と repo の外への Edit・Write は通す", () => {
    for (const call of [
      write("/repo/packages/core/src/pure/usage.ts"),
      { tool: "Edit", input: { file_path: "/repo/mods/conductor/src/guards.ts" } },
      write("/repo/apps/hub/src/index.ts"),
      write("/repo/docs/operations.md"),
      write("/other/apps/console/src/App.tsx"),
      write("/other/tools/qt-muse/run.sh"),
      write("/tmp/tools/x.sh"),
      write("../outside/apps/console/src/App.tsx"),
      // 対象のフォルダから ".." で出るものと、名前が似ただけのフォルダは対象外
      write("/repo/apps/console/../hub/src/index.ts"),
      write("/repo/apps/console-tools/x.ts"),
      write("/repo/toolshed/x.sh"),
    ]) {
      expect(checkG20(call, root), JSON.stringify(call)).toBeNull();
      expect(checkToolCallSync(call, root).action, JSON.stringify(call)).toBe("allow");
    }
  });

  it("対象の道具以外 (Read) は止めない", () => {
    expect(
      checkG20({ tool: "Read", input: { file_path: "/repo/apps/console/src/App.tsx" } }, root),
    ).toBeNull();
  });

  it("Bash で apps/console/ と tools/ の下へ書くコマンドは拒否し、渡し先を示す", () => {
    for (const command of [
      "sed -i 's/a/b/' apps/console/src/x.tsx",
      "sed -i '' s/a/b/ apps/console/src/App.tsx",
      "perl -i -pe 's/a/b/' tools/qt-muse/src/a.ts",
      "echo x > tools/qt-muse/src/a.ts",
      "echo x >> apps/console/src/x.tsx",
      "echo x 2> tools/log.txt",
      "cp /tmp/a apps/console/b",
      "mv /tmp/a tools/b",
      "rsync -a /tmp/a/ apps/console/b/",
      "install -m 755 /tmp/a tools/b",
      "cd /repo && tee tools/x < /tmp/y",
      "tee -a apps/console/x < /tmp/y",
      "rm -rf tools/qt-muse",
      "touch apps/console/src/new.ts",
      "truncate -s 0 tools/x",
      "patch tools/x < /tmp/y.patch",
      "echo x > 'tools/with space.ts'",
    ]) {
      const decision = checkG20(bash(command), root);
      expect(decision?.action, command).toBe("deny");
      if (decision?.action === "deny") {
        expect(decision.reason).toContain("qt_exec_start で自動割り当てに任せる");
      }
      expect(checkToolCallSync(bash(command), root).action, command).toBe("deny");
    }
    const userRoot = ctx({ sessionRoot: "/Users/u/repo" });
    for (const command of [
      "cat <<'EOF' > /Users/u/repo/apps/console/a.ts\nx\nEOF",
      "cd /Users/u/repo && tee tools/x < /tmp/y",
    ]) {
      expect(checkG20(bash(command), userRoot)?.action, command).toBe("deny");
    }
  });

  it("読むだけの Bash コマンドは止めない", () => {
    for (const command of [
      "cat apps/console/x > /tmp/y",
      "grep -r foo tools/",
      "git diff -- apps/console/",
      "pnpm -s deploy:console",
      "pnpm -s build:mods",
      "cd apps/console && pnpm test",
      "grep foo tools/x 2>&1",
      "echo x > /dev/null",
      "sed 's/a/b/' apps/console/src/x.tsx > /tmp/y",
      "cp apps/console/x /tmp/y",
      "echo 'x > tools/y'",
      "cat <<'EOF' > /tmp/y\necho x > tools/z\nEOF",
    ]) {
      expect(checkG20(bash(command), root), command).toBeNull();
      expect(checkToolCallSync(bash(command), root).action, command).toBe("allow");
    }
  });

  it("sessionRoot の外への Bash の書き込みは通す", () => {
    for (const command of [
      "echo x > /other/apps/console/a.ts",
      "sed -i 's/a/b/' /other/tools/x",
      "cp /tmp/a /other/tools/b",
      "cd /other/repo && tee apps/console/x < /tmp/y",
      "cd /other/repo && echo x > tools/y",
    ]) {
      expect(checkG20(bash(command), root), command).toBeNull();
    }
  });
});
