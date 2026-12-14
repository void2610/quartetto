import { describe, expect, it } from "vitest";
import {
  type LeaseWithContext,
  adapterKindOf,
  branchPolicyOf,
  buildBrief,
  extractQtReportRaw,
  generateId,
  isTaskStatusLabel,
  isValidId,
  leaseConfigNullable,
  leaseConfigString,
  parseBriefHeaders,
  parseQtReport,
  projectPutSchema,
  requireBranchPolicy,
  satisfies,
  satisfiesAll,
  validateQtReport,
  workerConfigNullable,
  workerConfigProblems,
  workerConfigString,
  workerHostConfigOf,
  workerLabels,
} from "../src/index.js";

describe("指示書 (9.1, FIX-11, FIX-22)", () => {
  it("報告の形式を指示書自体に埋め込み、QT-BRANCH を入れる", () => {
    const brief = buildBrief({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "work/tsk_0123456789abcdef",
      goal: "目的",
      acceptance: ["条件"],
    });
    expect(brief).toContain("QT-BRANCH: work/tsk_0123456789abcdef");
    expect(brief).toContain("```qt-report");
    expect(brief).toContain('"lease_id": "lse_0123456789abcdef"');
    expect(brief).toContain('"branch": "work/tsk_0123456789abcdef"');
    expect(brief).toContain("最大2回まで報告のやり直しを求められる");
    expect(brief).toContain(
      "返事は send_message で送らず、最後の応答に書く。Conductor はセッションのログを読む",
    );
    expect(brief).not.toContain("qt/<task_id>-<slug>");
  });

  it("FIX-26: QT-PR の見出し (既定は open、direct は none) と parse の往復", () => {
    const base = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "main",
      goal: "目的",
      acceptance: ["条件"],
    };
    expect(buildBrief(base)).toContain("QT-PR: open");
    const none = buildBrief({ ...base, pr: "none" });
    expect(none).toContain("QT-BRANCH: main");
    expect(none).toContain("QT-PR: none");
    expect(none).toContain("none なら PR を作らず、push の前に git pull --rebase する");
    expect(parseBriefHeaders(none).pr).toBe("none");
    expect(parseBriefHeaders(buildBrief(base)).pr).toBe("open");
    // 下書きで PR を出していた頃の指示書も、PR を作る指示として読む
    expect(parseBriefHeaders("QT-PR: draft\n本文").pr).toBe("open");
    expect(parseBriefHeaders("QT-LEASE: lse_x\n本文").pr).toBeNull();
  });

  it("コード作業でない指示書は、既定の制約と成果物の URL の求めを外せる", () => {
    const brief = buildBrief({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "main",
      pr: "none",
      goal: "目的",
      acceptance: ["条件"],
      constraints: ["コミット・push・PR をしない"],
      replaceDefaultConstraints: true,
      deliverableOptional: true,
    });
    expect(brief).toContain("QT-BRANCH: main");
    expect(brief).toContain("QT-PR: none");
    expect(brief).toContain("- コミット・push・PR をしない");
    expect(brief).not.toContain("ほかのブランチには push しない");
    expect(brief).not.toContain("pre-commit");
    expect(brief).toContain('"pr": null');
    expect(brief).toContain("artifacts は空でよい");
    expect(brief).not.toContain("成果物の URL を artifacts に必ず入れる");
  });

  it("send_message で <cross-session-message> に包まれ字下げされた指示書も読む", () => {
    const base = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      branch: "work/tsk_0123456789abcdef",
      goal: "目的",
      acceptance: ["条件"],
    };
    const wrapped = `<cross-session-message from-session="session_x">\nThe following was sent...\n\n${buildBrief(
      { ...base, pr: "none" },
    )
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n")}\n</cross-session-message>`;
    const h = parseBriefHeaders(wrapped);
    expect(h.lease_id).toBe(base.lease_id);
    expect(h.task_id).toBe(base.task_id);
    expect(h.branch).toBe(base.branch);
    expect(h.pr).toBe("none");
  });
});

describe("branch_policy (PJ-04, FIX-26)", () => {
  it("branchPolicyOf は正しい形だけを読む", () => {
    expect(branchPolicyOf({ branch_policy: { mode: "direct", base: "main" } })).toEqual({
      mode: "direct",
      base: "main",
    });
    expect(branchPolicyOf({ branch_policy: { mode: "pr", base: "develop" } })).toEqual({
      mode: "pr",
      base: "develop",
    });
    expect(branchPolicyOf({})).toBeNull();
    expect(branchPolicyOf(null)).toBeNull();
    expect(branchPolicyOf({ branch_policy: { mode: "other", base: "main" } })).toBeNull();
    expect(branchPolicyOf({ branch_policy: { mode: "direct", base: "" } })).toBeNull();
    expect(branchPolicyOf({ branch_policy: "direct" })).toBeNull();
  });

  const fullProject = {
    name: "demo",
    repo: "o/demo",
    config: { branch_policy: { mode: "direct", base: "main" }, default_requires: [] },
    status: "active",
  };
  const missingPaths = (input: unknown): string[] => {
    const r = projectPutSchema.safeParse(input);
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  it("projectPutSchema は branch_policy・default_requires・repo・status を必須にする (補わない)", () => {
    expect(projectPutSchema.safeParse(fullProject).success).toBe(true);
    // 他の鍵はそのまま通す
    expect(
      projectPutSchema.safeParse({
        ...fullProject,
        config: { ...fullProject.config, ci_ignore_workflows: ["x"] },
      }).success,
    ).toBe(true);
    expect(missingPaths({ name: "demo" })).toEqual(
      expect.arrayContaining(["repo", "config", "status"]),
    );
    expect(missingPaths({ ...fullProject, config: { default_requires: [] } })).toEqual([
      "config.branch_policy",
    ]);
    expect(
      missingPaths({ ...fullProject, config: { branch_policy: { mode: "pr", base: "main" } } }),
    ).toEqual(["config.default_requires"]);
    expect(
      missingPaths({
        ...fullProject,
        config: { branch_policy: { mode: "sometimes", base: "main" }, default_requires: [] },
      }),
    ).toEqual(["config.branch_policy.mode"]);
    expect(
      missingPaths({
        ...fullProject,
        config: { branch_policy: { mode: "pr" }, default_requires: [] },
      }),
    ).toEqual(["config.branch_policy.base"]);
    // repo は null で「無し」を明示できる
    expect(projectPutSchema.safeParse({ ...fullProject, repo: null }).success).toBe(true);
  });

  it("requireBranchPolicy は無いときに補わずに投げる", () => {
    expect(requireBranchPolicy({ branch_policy: { mode: "pr", base: "main" } }, "p")).toEqual({
      mode: "pr",
      base: "main",
    });
    expect(() => requireBranchPolicy({}, "demo")).toThrow(/demo の config.branch_policy/);
  });
});

describe("agent の config の必須の鍵", () => {
  it("kind ごとの欠けを鍵の名前で返す", () => {
    expect(
      workerConfigProblems("claude-local", {
        ssh_host: "mac-a",
        platform: "darwin",
        repo_root: "~/Documents/GitHub",
        one_lease_per_project: false,
      }),
    ).toEqual([]);
    expect(workerConfigProblems("claude-local", { ssh_host: "mac-a" })).toEqual([
      "config.one_lease_per_project",
      "config.platform",
      "config.repo_root",
    ]);
    expect(
      workerConfigProblems("claude-local", {
        ssh_host: "mac-a",
        platform: "windows",
        repo_root: "~/x",
        one_lease_per_project: true,
      }),
    ).toEqual(["config.platform"]);
    // null で「無し」を明示できる鍵と、鍵そのものの欠けを分ける
    const muse = {
      ssh_host: "mac-a",
      repo_root: "~/Documents/GitHub",
      one_lease_per_project: false,
    };
    expect(workerConfigProblems("muse", { ...muse, mac_access: null })).toEqual([]);
    expect(workerConfigProblems("muse", muse)).toEqual(["config.mac_access"]);
    expect(workerConfigProblems("unknown-kind", {})).toEqual(["kind"]);
    expect(
      workerConfigProblems("conductor", { relay_host: "mac-a", one_lease_per_project: false }),
    ).toEqual([]);
    expect(workerConfigProblems("conductor", { one_lease_per_project: false })).toEqual([
      "config.relay_host",
    ]);
  });

  it("workerConfigString / workerConfigNullable は無いときに投げる", () => {
    const ex = { id: "mac-a-muse", config: { ssh_host: "mac-a", mac_access: null } };
    expect(workerConfigString(ex, "ssh_host")).toBe("mac-a");
    expect(workerConfigNullable(ex, "mac_access")).toBeNull();
    expect(() => workerConfigString(ex, "repo_root")).toThrow(/mac-a-muse の config.repo_root/);
    expect(() => workerConfigNullable(ex, "model")).toThrow(/config.model/);
  });
});

describe("Worker の設定はエージェントと台の行から引く (docs/design/agents-hosts.md)", () => {
  const base = {
    lease: { id: "lse_x", agent_id: "old-row", task_id: null, external_ref: null },
    worker: {
      id: "old-row",
      kind: "claude-local",
      capabilities: [],
      config: { ssh_host: "old" },
    },
    project: { id: "p", repo: null, config: {} },
  };
  const relay = {
    id: "mac-b",
    access_policy: null,
    start: "relay",
    config: { ssh_host: "mac-b", platform: "darwin", repo_root: "~/r" },
  };
  const withAgent = (
    agent: { id: string; kind: string; config?: Record<string, unknown> },
    host?: LeaseWithContext["host"],
    controlHost?: LeaseWithContext["controlHost"],
  ): LeaseWithContext => ({ ...base, agent, host, controlHost });

  it("アダプターはエージェントの種類で選び、Claude は台の起こし方で手元か入れ物かを分ける", () => {
    expect(adapterKindOf(withAgent({ id: "claude", kind: "claude" }, relay))).toBe("claude-local");
    const container = { id: "cloud", access_policy: null, start: "container", config: {} };
    expect(adapterKindOf(withAgent({ id: "claude", kind: "claude" }, container))).toBe(
      "claude-cloud",
    );
    expect(adapterKindOf(withAgent({ id: "claude-api", kind: "claude-api" }, relay))).toBe(
      "claude-api",
    );
    expect(adapterKindOf(base)).toBe("claude-local");
  });

  it("つながりは台の行、鍵とモデルは提供先の行から読む", () => {
    const ctx: LeaseWithContext = {
      ...withAgent({ id: "claude-api", kind: "claude-api", config: {} }, relay),
      provider: {
        id: "anthropic",
        base_url: null,
        auth_env: "ANTHROPIC_API_KEY",
        api_key_file: "anthropic-api",
        model: null,
      },
    };
    expect(leaseConfigString(ctx, "ssh_host")).toBe("mac-b");
    expect(leaseConfigString(ctx, "api_key_file")).toBe("anthropic-api");
    expect(leaseConfigNullable(ctx, "model")).toBeNull();
    expect(workerHostConfigOf(ctx).platform).toBe("darwin");
    expect(() => leaseConfigString(ctx, "cli_path")).toThrow(/agent claude-api の config.cli_path/);
  });

  it("Muse のつながりは、入る台ではなく操作するブラウザの台から読む", () => {
    const control = { id: "mac-a", config: { ssh_host: "mac-a", repo_root: "~/src" } };
    const ctx = withAgent(
      {
        id: "muse",
        kind: "muse",
        config: { control_host: "mac-a", mac_access: "mac-a に入ってよい" },
      },
      relay,
      control,
    );
    expect(leaseConfigString(ctx, "ssh_host")).toBe("mac-a");
    expect(leaseConfigString(ctx, "repo_root")).toBe("~/src");
    // 台の決まらない lease の mac_access はエージェントの行が持つ (旧 executors の行は読まない)
    expect(leaseConfigNullable(ctx, "mac_access")).toBe("mac-a に入ってよい");
  });

  it("設定が無いときの文言は、いまある登録の道具を指す", () => {
    const ctx = withAgent(
      { id: "muse", kind: "muse", config: { control_host: "mac-a" } },
      undefined,
      { id: "mac-a", config: {} },
    );
    expect(() => leaseConfigNullable(ctx, "mac_access")).toThrow(
      "agent muse の config.mac_access がありません。qt_agent_put で登録する",
    );
    expect(() => leaseConfigString(ctx, "ssh_host")).toThrow(
      "host mac-a の config.ssh_host がありません。qt_host_put で登録する",
    );
  });

  it("エージェントの無い古い lease はエージェントの行から読む", () => {
    expect(leaseConfigString(base, "ssh_host")).toBe("old");
  });
});

describe("ids (6.2)", () => {
  it("prefix + 16進16桁の ID を生成する", () => {
    for (const kind of ["task", "lease", "artifact", "memory", "agenda", "utterance"] as const) {
      const id = generateId(kind);
      expect(isValidId(kind, id)).toBe(true);
    }
  });
});

describe("labels (6.7 M-01)", () => {
  it("完全一致と接頭辞で満たす", () => {
    expect(satisfies("unity:6000.0", "unity")).toBe(true);
    expect(satisfies("unity", "unity")).toBe(true);
    expect(satisfies("unityx", "unity")).toBe(false);
    expect(satisfies("os:macos", "unity")).toBe(false);
  });
  it("requires をすべて満たすときだけ true", () => {
    expect(satisfiesAll(["os:macos", "unity:6000.0"], ["os:macos", "unity"])).toBe(true);
    expect(satisfiesAll(["os:macos"], ["os:macos", "unity"])).toBe(false);
    expect(satisfiesAll([], [])).toBe(true);
  });
  it("Worker が出すものは、エージェントのできることと台のラベルを重ねずに合わせる", () => {
    const agent = { abilities: ["coding", "agent:muse"] };
    expect(workerLabels(agent, { labels: ["os:macos", "tool:unity", "coding"] })).toEqual([
      "coding",
      "agent:muse",
      "os:macos",
      "tool:unity",
    ]);
    expect(workerLabels(agent, null)).toEqual(["coding", "agent:muse"]);
  });
});

describe("task status label (6.2)", () => {
  it("自由なラベルを受け付け、形式だけを検証する", () => {
    expect(isTaskStatusLabel("open")).toBe(true);
    expect(isTaskStatusLabel("in_progress")).toBe(true);
    expect(isTaskStatusLabel("waiting-human")).toBe(true);
    expect(isTaskStatusLabel("Open")).toBe(false);
    expect(isTaskStatusLabel("")).toBe(false);
    expect(isTaskStatusLabel("a".repeat(33))).toBe(false);
  });
});

describe("qt-report (8.1)", () => {
  it("ブロックを抽出して検証する", () => {
    const text = [
      "作業が終わりました。",
      "```qt-report",
      JSON.stringify({
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        status: "done",
        summary: "実装しました",
        pr: "sample-team/example#1",
        branch: "qt/tsk_0123456789abcdef-work",
        questions: [],
        artifacts: [],
      }),
      "```",
    ].join("\n");
    const report = parseQtReport(text);
    expect(report?.status).toBe("done");
    expect(report?.pr).toBe("sample-team/example#1");
  });
  it("成果物が文字列だけでも報告を捨てず、URL とファイルに分けて読む", () => {
    const report = validateQtReport({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "実装しました",
      artifacts: ["https://github.com/o/r/pull/1", "Docs/pr/shot.png"],
    });
    expect(report?.artifacts).toEqual([
      { kind: "url", ref: "https://github.com/o/r/pull/1" },
      { kind: "file", ref: "Docs/pr/shot.png" },
    ]);
  });
  it("成果物に kind が無くても報告を捨てず、url や ref から種類を決めて読む", () => {
    // Muse が実際に書いた形 (kind を付けず url だけ)
    const text = [
      "コミット 0a09967 を main へ push 済みです。",
      "qt-report",
      "{",
      "",
      '  "lease_id": "lse_0123456789abcdef",',
      "",
      '  "task_id": "tsk_0123456789abcdef",',
      "",
      '  "status": "done",',
      "",
      '  "summary": "実装しました",',
      "",
      '  "branch": "main",',
      "",
      '  "questions": [],',
      "",
      '  "artifacts": [{"url": "https://github.com/o/r/commit/0a09967"}]',
      "",
      "}",
    ].join("\n");
    expect(parseQtReport(text)?.artifacts).toEqual([
      { kind: "url", ref: "https://github.com/o/r/commit/0a09967" },
    ]);
    const report = validateQtReport({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "done",
      summary: "実装しました",
      artifacts: [{ ref: "Docs/pr/shot.png" }, { kind: "", ref: "https://example.com/a" }],
    });
    expect(report?.artifacts).toEqual([
      { kind: "file", ref: "Docs/pr/shot.png" },
      { kind: "url", ref: "https://example.com/a" },
    ]);
  });
  it("成果物が ref ではなく path で書かれていても報告を捨てず、path を ref として読む", () => {
    // Muse が実際に書いた形 (録画と画像を path で書く)
    const report = validateQtReport({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "needs_input",
      summary: "計測しました",
      artifacts: [
        { kind: "commit", url: "https://example.com/commit/198" },
        { kind: "video", path: "/Users/u/Saved/after.mp4" },
      ],
      questions: ["次の段の指示を待っています"],
    });
    expect(report?.artifacts).toEqual([
      { kind: "commit", ref: "https://example.com/commit/198" },
      { kind: "video", ref: "/Users/u/Saved/after.mp4" },
    ]);
  });
  it("FIX-44: 画面の形 (囲みが崩れ、キーの間に空行) からも取り出す", () => {
    const text = [
      "作業が終わりました。",
      "qt-report",
      "{",
      '  "lease_id": "lse_0123456789abcdef",',
      "",
      '  "task_id": "tsk_0123456789abcdef",',
      "",
      '  "status": "done",',
      "",
      '  "summary": "実装しました",',
      "",
      '  "pr": null,',
      "",
      '  "branch": "main",',
      "",
      '  "questions": [],',
      "",
      '  "artifacts": []',
      "}",
    ].join("\n");
    const report = parseQtReport(text);
    expect(report?.status).toBe("done");
    expect(report?.summary).toBe("実装しました");
    expect(extractQtReportRaw(text)).toContain('"lease_id"');
  });
  it("「キー: 値」と「- 項目」の行で書かれた報告も読む", () => {
    // Muse が実際に書いた形 (短いキー名、キーの間に空行、一覧は字下げした「- 」)
    const text = [
      "ここで止めて判断を仰ぎます。",
      "",
      "qt-report",
      "status: needs_input",
      "",
      "task: tsk_0123456789abcdef",
      "",
      "lease: lse_0123456789abcdef",
      "",
      "summary: 腰だめ姿勢を目標範囲へ入れ dv.commit.157 にコミット。銃口x/yは0.010/0.005の外れ",
      "",
      "artifacts:",
      "",
      "  - dv.commit.157",
      "",
      "  - sbs_hip_after_v1.mp4（本スレッド添付）",
      "",
      "questions:",
      "",
      "  - 傾き量の残差（実装−19°・手本−35°）を許容しますか。",
    ].join("\n");
    const report = parseQtReport(text);
    expect(report).toMatchObject({
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "needs_input",
      summary: "腰だめ姿勢を目標範囲へ入れ dv.commit.157 にコミット。銃口x/yは0.010/0.005の外れ",
      pr: null,
      questions: ["傾き量の残差（実装−19°・手本−35°）を許容しますか。"],
    });
    expect(report?.artifacts.map((a) => a.ref)).toEqual([
      "dv.commit.157",
      "sbs_hip_after_v1.mp4（本スレッド添付）",
    ]);
    const fenced =
      "```qt-report\nlease_id: lse_0123456789abcdef\ntask_id: tsk_0123456789abcdef\nstatus: done\nsummary: 済み\npr: none\nquestions: []\n```";
    expect(parseQtReport(fenced)).toMatchObject({ status: "done", pr: null, questions: [] });
  });
  it("行の形でも lease・task・status が欠けていれば null", () => {
    expect(parseQtReport("qt-report\nstatus: done\nsummary: 済み")).toBeNull();
    expect(parseQtReport("qt-report\nsummary: 済み")).toBeNull();
  });
  it("ブロックが無ければ null", () => {
    expect(parseQtReport("報告なし")).toBeNull();
  });
  it("形式が壊れていれば null", () => {
    expect(parseQtReport("```qt-report\n{bad json}\n```")).toBeNull();
  });
});

import { buildDreamingProposals } from "../src/pure/dreaming.js";
describe("dreaming の提案 (conductor-memory)", () => {
  const base = {
    scope: "global",
    kind: "fact",
    source_kind: "human" as const,
    created_at: "2026-12-01T00:00:00Z",
    last_used_at: null,
  };
  it("正規化して一致する重複は自動統合の提案になる", () => {
    const proposals = buildDreamingProposals([
      { ...base, id: "mem_a", content: "同じ事実です", updated_at: "2026-12-01T00:00:00Z" },
      { ...base, id: "mem_b", content: "同じ事実です。", updated_at: "2026-12-02T00:00:00Z" },
    ]);
    const merges = proposals.filter((p) => p.type === "merge_duplicate");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({ auto: true, keepId: "mem_b", dropId: "mem_a" });
  });
  const conflictsOf = (contents: string[]) =>
    buildDreamingProposals(
      contents.map((content, i) => ({
        ...base,
        kind: "decision",
        id: `mem_c${i}`,
        content,
        updated_at: "2026-12-02T00:00:00Z",
      })),
    ).filter((p) => p.type === "conflict");
  it("関係の無い決定どうしは語が重なっても矛盾にならない (2026-12-02 の4組)", () => {
    const pairs: [string, string][] = [
      ["セッションを変えない", "成果物の最後の関門"],
      ["Muse の催促", "Muse の作業の取り込み"],
      ["使用量が尽きそうなら Muse に任せる", "上限の手前では返事と振り分けだけ"],
      ["Console はリアルタイムのチャット", "Console の見た目は手本に従う"],
    ];
    for (const pair of pairs) {
      expect(conflictsOf(pair), pair.join(" / ")).toHaveLength(0);
    }
    // 4組を全部並べても矛盾は出ない
    expect(conflictsOf(pairs.flat())).toHaveLength(0);
  });
  it("同じ行為の担い手が逆の組は矛盾になり、理由と出典・日付が1行で付く", () => {
    const conflicts = conflictsOf(["マージは人間が行う", "Conductor がマージする"]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ auto: false, ids: ["mem_c0", "mem_c1"] });
    if (conflicts[0]?.type === "conflict") {
      expect(conflicts[0].reason).toContain("マージ");
      expect(conflicts[0].reason).toContain("人間");
      expect(conflicts[0].reason).toContain("Conductor");
      expect(conflicts[0].detail).toContain(conflicts[0].reason);
      expect(conflicts[0].detail).toContain("2026-12-02");
      expect(conflicts[0].detail).toContain("human");
    }
  });
  it("同じ対象への肯定と否定は矛盾になる", () => {
    expect(conflictsOf(["セッションは変える", "セッションは変えない"])).toHaveLength(1);
  });
  it("同じ対象への反対語は矛盾になるが、対象が違えばならない", () => {
    expect(conflictsOf(["マージは自動で行う", "マージは手動で行う"])).toHaveLength(1);
    expect(conflictsOf(["マージは自動で行う", "デプロイは手動で行う"])).toHaveLength(0);
  });
  it("lesson は昇格候補として承認制で出る", () => {
    const proposals = buildDreamingProposals([
      {
        ...base,
        id: "mem_l",
        kind: "lesson",
        content: "教訓です",
        updated_at: "2026-12-02T00:00:00Z",
      },
    ]);
    expect(proposals.some((p) => p.type === "promotion_candidate" && !p.auto)).toBe(true);
  });
  it("昇格候補は前回の提案より後に作られた・変わった lesson だけ。前回が無ければすべて", () => {
    const lesson = (id: string, updated_at: string) => ({
      ...base,
      id,
      kind: "lesson",
      content: `教訓${id}`,
      created_at: "2026-11-01T00:00:00Z",
      updated_at,
    });
    const mems = [
      lesson("mem_old", "2026-12-01T00:00:00Z"),
      lesson("mem_new", "2026-12-03T00:00:00Z"),
    ];
    const ids = (since?: string | null) =>
      buildDreamingProposals(mems, { since }).flatMap((p) =>
        p.type === "promotion_candidate" ? [p.memoryId] : [],
      );
    expect(ids("2026-12-02T00:00:00Z")).toEqual(["mem_new"]);
    expect(ids(null)).toEqual(["mem_old", "mem_new"]);
    expect(ids()).toEqual(["mem_old", "mem_new"]);
  });
});
