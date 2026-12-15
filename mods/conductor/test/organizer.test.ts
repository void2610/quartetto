import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import {
  ORGANIZER_FILE,
  ORGANIZER_GATHER_MS,
  ORGANIZER_MAX_RUN_MS,
  ORGANIZER_QUIET_MS,
  noteConversation,
  organizerBrief,
  organizerRunTrigger,
  organizerState,
  organizerTick,
  resetOrganizer,
} from "../src/organizer.js";
import { state } from "../src/state.js";

const HUB = "https://hub.example.org";
// 日本時間 12/4 10:00
const T0 = Date.parse("2026-12-04T01:00:00Z");
const MIN = 60_000;

const agent = { agent_id: "claude-api", provider_id: "prov-a", host_id: "host-a" };

function world() {
  const files: Record<string, string> = {};
  let answered: number[] = [];
  let dreaming: number | null = null;
  let dreamingRef = "dreaming:x";
  let settingsStatus: number | null = null;
  const posts: { url: string; method: string; body: Record<string, unknown> }[] = [];
  const starts: Record<string, unknown>[] = [];
  const closes: { leaseId: string; mode: string }[] = [];
  let settingsAgent: Record<string, unknown> = agent;
  let candidate: Record<string, unknown> = {
    ...agent,
    kind: "claude-api",
    available: true,
    reason: null,
  };
  let status: Record<string, unknown> = { state: "working" };
  let runs: { created_at: string; data: Record<string, unknown> }[] = [];
  let startError: { error: string; code?: string } | null = null;
  let closeErrors: Partial<Record<"close" | "cancel", string>> = {};
  const caps = {
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (method !== "GET") posts.push({ url, method, body });
      if (settingsStatus && url.includes("/v1/organizer/settings")) {
        return {
          ok: false,
          status: settingsStatus,
          headers: {},
          text: JSON.stringify({ error: { message: "取得失敗" } }),
        };
      }
      const out = url.includes("/v1/organizer/settings")
        ? settingsAgent
        : url.includes("/v1/candidates")
          ? { candidates: [candidate] }
          : url.includes("/v1/artifacts") && method === "GET"
            ? { items: runs }
            : url.includes("/v1/tasks") && method === "POST"
              ? { id: "tsk_org" }
              : url.includes("/v1/leases/")
                ? { status: "active", external_ref: { organizer_token_id: "tok_1" } }
                : url.includes("/v1/memory-reviews")
                  ? { items: answered.map((t) => ({ answered_at: new Date(t).toISOString() })) }
                  : url.includes("/v1/dreaming/latest")
                    ? {
                        latest:
                          dreaming === null
                            ? null
                            : { ref: dreamingRef, created_at: new Date(dreaming).toISOString() },
                      }
                    : {};
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(out) };
    },
    toolCall: async () => {
      throw new Error("クラウドのセッションは起こさない");
    },
    processRun: async (argv: string[]) =>
      argv[0] === "printenv"
        ? { exitCode: 0, stdout: "/home/t\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    fsWrite: async (path: string, text: string) => {
      files[path] = text;
    },
    fsRead: async (path: string) => {
      if (files[path] !== undefined) return files[path];
      throw new Error("ENOENT");
    },
  } as unknown as Caps;
  const deps = {
    startLease: async (_caps: Caps, _hub: string, input: Record<string, unknown>) => {
      starts.push(input);
      if (startError) return { lease: { id: "lse_org" }, ...startError };
      return { lease: { id: "lse_org" }, external_ref: { organizer_token_id: "tok_1" } };
    },
    leaseStatus: async () => status,
    closeLease: async (_caps: Caps, _hub: string, leaseId: string, mode: "close" | "cancel") => {
      closes.push({ leaseId, mode });
      const message = closeErrors[mode];
      if (message) throw new Error(message);
      return { ok: true };
    },
  };
  return {
    caps,
    deps,
    files,
    tick: (t: number) => organizerTick(caps, HUB, t, deps),
    setAnswered: (times: number[]) => {
      answered = times;
    },
    setDreaming: (time: number | null) => {
      dreaming = time;
    },
    setDreamingRef: (ref: string) => {
      dreamingRef = ref;
    },
    setSettingsStatus: (code: number | null) => {
      settingsStatus = code;
    },
    finish: () => {
      const running = organizerState().running;
      if (!running) throw new Error("整理中の担当がありません");
      status = { state: "finished", report: { status: "done" } };
      runs = [
        {
          created_at: new Date(running.startedAt).toISOString(),
          data: { agent: running.agent, trigger: running.runTrigger },
        },
      ];
    },
    posts,
    starts,
    closes,
    setSettingsAgent: (a: Record<string, unknown>) => {
      settingsAgent = a;
    },
    setCandidate: (c: Record<string, unknown>) => {
      candidate = c;
    },
    setStatus: (s: Record<string, unknown>) => {
      status = s;
    },
    setRuns: (r: typeof runs) => {
      runs = r;
    },
    setStartError: (e: typeof startError) => {
      startError = e;
    },
    setCloseErrors: (e: typeof closeErrors) => {
      closeErrors = e;
    },
  };
}

beforeEach(() => {
  resetOrganizer();
});

describe("記憶の整理役の起動", () => {
  it("担当が未指定なら環境 ID があっても、別の契約で実行しない", async () => {
    state.operations = { repository: "team/sample", organizer_environment_id: "env_demo" };
    const w = world();
    w.setSettingsAgent({ agent_id: null, provider_id: null, host_id: null });
    expect((await w.tick(T0)).waiting).toContain("担当を選んでください");
    expect(w.starts).toHaveLength(0);
    expect(w.posts).toHaveLength(0);
  });

  it("日本時間 0:30 を過ぎたら指定された担当で日次の整理を依頼する", async () => {
    const w = world();
    await w.tick(Date.parse("2026-12-03T15:10:00Z"));
    expect(w.starts).toHaveLength(0);
    const r = await w.tick(Date.parse("2026-12-03T15:40:00Z"));
    expect(r.startedLease).toMatchObject({ leaseId: "lse_org", trigger: "daily" });
    expect(w.starts[0]).toMatchObject(agent);
    expect(w.starts[0]?.goal).toContain("# 記憶の整理役");
  });

  it.each([404, 500])("担当の読み取りが %i の間は開始せず待つ", async (status) => {
    const w = world();
    w.setSettingsStatus(status);
    const r = await w.tick(T0);
    expect(r.startedLease).toBeUndefined();
    expect(r.waiting).toContain("設定を読めません");
    expect(w.starts).toHaveLength(0);
  });

  it("同じ日のうちは、終わった後も毎日の分では起こし直さない", async () => {
    const w = world();
    await w.tick(T0);
    w.finish();
    await w.tick(T0 + 30 * MIN);
    await w.tick(T0 + 60 * MIN);
    expect(w.starts).toHaveLength(1);
  });

  it("指示が来てから5分まとめて起こし、その間に次の指示が来たら延ばす", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04" });
    w.setAnswered([T0]);
    expect((await w.tick(T0 + 2 * MIN)).startedLease).toBeUndefined();
    w.setAnswered([T0, T0 + 4 * MIN]);
    expect((await w.tick(T0 + ORGANIZER_GATHER_MS)).startedLease).toBeUndefined();
    const r = await w.tick(T0 + 4 * MIN + ORGANIZER_GATHER_MS);
    expect(r.startedLease?.trigger).toBe("instruction");
    expect(w.starts).toHaveLength(1);
  });

  it("走っている間は2つ目を起こさず、終了を確認してから、間に来た指示で起こす", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04" });
    w.setAnswered([T0]);
    await w.tick(T0 + ORGANIZER_GATHER_MS);
    expect(w.starts).toHaveLength(1);
    // 走っている間に新しい指示が来ても、2つ目は起こさない
    w.setAnswered([T0, T0 + 10 * MIN]);
    const during = await w.tick(T0 + 20 * MIN);
    expect(during.running).toBe("lse_org");
    expect(w.starts).toHaveLength(1);
    // 作業中の指示は完了を確認した次の見回りで扱う。
    w.finish();
    const after = await w.tick(T0 + 30 * MIN);
    expect(after.completed).toBe("lse_org");
    expect(w.closes).toEqual([{ leaseId: "lse_org", mode: "close" }]);
    expect((await w.tick(T0 + 31 * MIN)).startedLease?.trigger).toBe("instruction");
    // 直し終えた (起こした後に新しい答えが無い) なら、それ以上は起こさない
    w.finish();
    w.setAnswered([T0, T0 + 10 * MIN]);
    const done = await w.tick(T0 + 60 * MIN);
    expect(done.completed).toBe("lse_org");
    expect(done.startedLease).toBeUndefined();
    expect(w.starts).toHaveLength(2);
  });

  it("答えが前に起こした時刻より古ければ起こさない", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04", lastStartAt: T0 });
    w.setAnswered([T0 - 10 * MIN]);
    await w.tick(T0 + 30 * MIN);
    expect(w.starts).toHaveLength(0);
  });

  it("前に起こした後に dreaming の提案ができたら起こし、無ければ起こさず、走っている間は起こさない", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-04", lastStartAt: T0 });
    w.setDreaming(T0 - MIN);
    expect((await w.tick(T0 + MIN)).startedLease).toBeUndefined();
    w.setDreaming(T0 + 2 * MIN);
    const r = await w.tick(T0 + 3 * MIN);
    expect(r.startedLease).toMatchObject({ leaseId: "lse_org", trigger: "dreaming" });
    // 走っている間に次の提案ができても2つ目は起こさない
    w.setDreaming(T0 + 4 * MIN);
    expect((await w.tick(T0 + 5 * MIN)).running).toBe("lse_org");
    expect(w.starts).toHaveLength(1);
    // 終わった後は、起こした後にできた提案のために次の1回を起こす
    w.finish();
    const after = await w.tick(T0 + 10 * MIN);
    expect(after.completed).toBe("lse_org");
    expect((await w.tick(T0 + 11 * MIN)).startedLease?.trigger).toBe("dreaming");
    w.finish();
    // 起こした後に新しい提案が無ければ起こさない
    const done = await w.tick(T0 + 20 * MIN);
    expect(done.startedLease).toBeUndefined();
    expect(w.starts).toHaveLength(2);
  });

  it("0:30 前に cron の提案で起こしたら、同じ日の毎日の分では起こし直さない", async () => {
    const w = world();
    resetOrganizer({ lastDailyDate: "2026-12-03", lastStartAt: T0 - 24 * 60 * MIN });
    // 日本時間 12/4 0:01 に cron の提案ができた
    w.setDreaming(Date.parse("2026-12-03T15:01:00Z"));
    const r = await w.tick(Date.parse("2026-12-03T15:04:00Z"));
    expect(r.startedLease?.trigger).toBe("dreaming");
    w.finish();
    await w.tick(Date.parse("2026-12-03T15:40:00Z"));
    expect(w.starts).toHaveLength(1);
  });

  it("上限を過ぎた作業は Runner に取り消しを依頼する", async () => {
    const w = world();
    await w.tick(T0);
    await w.tick(T0 + ORGANIZER_MAX_RUN_MS + MIN);
    expect(w.closes).toEqual([{ leaseId: "lse_org", mode: "cancel" }]);
    expect(organizerState().running).toBeNull();
  });

  it("起動し直しても、処理中の担当と毎日の分を覚えている", async () => {
    const w = world();
    await w.tick(T0);
    expect(w.files[`/home/t/.local/share/quartetto/${ORGANIZER_FILE}`]).toContain("lse_org");
    resetOrganizer();
    const r = await w.tick(T0 + MIN);
    expect(r.running).toBe("lse_org");
    expect(w.starts).toHaveLength(1);
  });
});

describe("会話から取り出す起こし", () => {
  const base = { lastDailyDate: "2026-12-04", lastStartAt: T0 };

  it("前に起こした後に訂正・苦情が届き、人間の最後の発言から60分たったら起こす", async () => {
    const w = world();
    resetOrganizer(base);
    noteConversation({ humanAt: T0 + 10 * MIN, ruleAt: T0 + 11 * MIN });
    const r = await w.tick(T0 + 10 * MIN + ORGANIZER_QUIET_MS);
    expect(r.startedLease).toMatchObject({ leaseId: "lse_org", trigger: "conversation" });
  });

  it("59分では起こさない", async () => {
    const w = world();
    resetOrganizer(base);
    noteConversation({ humanAt: T0 + 10 * MIN, ruleAt: T0 + 11 * MIN });
    const r = await w.tick(T0 + 10 * MIN + 59 * MIN);
    expect(r.startedLease).toBeUndefined();
    expect(w.starts).toHaveLength(0);
  });

  it("前に起こした後に訂正・苦情が無ければ起こさない", async () => {
    const w = world();
    resetOrganizer(base);
    noteConversation({ humanAt: T0 + 10 * MIN, ruleAt: T0 - MIN });
    await w.tick(T0 + 10 * MIN + ORGANIZER_QUIET_MS);
    noteConversation({ humanAt: T0 + 20 * MIN });
    await w.tick(T0 + 20 * MIN + ORGANIZER_QUIET_MS);
    expect(w.starts).toHaveLength(0);
  });

  it("同じ分の見回りが二度来ても、起動し直しても、二度は起こさない", async () => {
    const w = world();
    resetOrganizer(base);
    noteConversation({ humanAt: T0 + 10 * MIN, ruleAt: T0 + 11 * MIN });
    const at = T0 + 10 * MIN + ORGANIZER_QUIET_MS;
    await w.tick(at);
    w.finish();
    await w.tick(at);
    resetOrganizer();
    noteConversation({ ruleAt: T0 + 11 * MIN });
    await w.tick(at + MIN);
    expect(w.starts).toHaveLength(1);
  });

  it("起動し直しても人間の最後の発言の時刻を覚えていて、60分を待つ", async () => {
    const w = world();
    resetOrganizer(base);
    noteConversation({ humanAt: T0 + 10 * MIN, ruleAt: T0 + 11 * MIN });
    await w.tick(T0 + 12 * MIN);
    resetOrganizer();
    await w.tick(T0 + 30 * MIN);
    expect(w.starts).toHaveLength(0);
    expect((await w.tick(T0 + 70 * MIN)).startedLease?.trigger).toBe("conversation");
  });
});

describe("整理役への指示書", () => {
  it("Hub の URL と、使ったことにしない読み方と、触らないものを書く", () => {
    const text = organizerBrief(`${HUB}/`, "2026-12-04");
    expect(text).toContain(`${HUB}/v1/memories?status=active&touch=false`);
    expect(text).toContain("今日は 2026-12-04");
    expect(text).toContain("POST /v1/memory-reviews/<id>/applied");
    expect(text).toContain("消すのは、人間が消す・外すと言ったときだけ");
    expect(text).toContain("content が120字を超える記憶を");
    expect(text).toContain('"source": "organizer:shorten"');
  });

  it("data.trigger の分け方: daily と cron の dreaming (ref が日付だけ) は daily、それ以外は now", () => {
    expect(organizerRunTrigger("daily")).toBe("daily");
    expect(organizerRunTrigger("dreaming", "dreaming:2026-12-04")).toBe("daily");
    expect(organizerRunTrigger("dreaming", "dreaming:2026-12-04T10:30")).toBe("now");
    expect(organizerRunTrigger("dreaming", null)).toBe("now");
    expect(organizerRunTrigger("instruction")).toBe("now");
    expect(organizerRunTrigger("conversation")).toBe("now");
  });

  it("指示書は渡された trigger を organizer_run の data.trigger にそのまま書くよう伝える", async () => {
    expect(organizerBrief(HUB, "2026-12-04", "daily")).toContain('"trigger": "daily"');
    expect(organizerBrief(HUB, "2026-12-04", "now")).toContain('"trigger": "now"');
    expect(organizerBrief(HUB, "2026-12-04")).toContain('"trigger": "now"');
    // daily で起こしたときの prompt にも daily が入る
    const w = world();
    await w.tick(T0);
    expect(String(w.starts[0]?.goal)).toContain('"trigger": "daily"');
    // 指示で起こしたときは now
    const w2 = world();
    resetOrganizer({ lastDailyDate: "2026-12-04" });
    w2.setAnswered([T0]);
    await w2.tick(T0 + ORGANIZER_GATHER_MS);
    expect(String(w2.starts[0]?.goal)).toContain('"trigger": "now"');
    // cron の dreaming の提案 (ref が日付だけ) で起こしたときは daily、ボタンの dreaming (時刻つき) は now
    const w3 = world();
    resetOrganizer({ lastDailyDate: "2026-12-04", lastStartAt: T0 });
    w3.setDreaming(T0 + 2 * MIN);
    w3.setDreamingRef("dreaming:2026-12-04");
    await w3.tick(T0 + 3 * MIN);
    expect(String(w3.starts[0]?.goal)).toContain('"trigger": "daily"');
    const w4 = world();
    resetOrganizer({ lastDailyDate: "2026-12-04", lastStartAt: T0 });
    w4.setDreaming(T0 + 2 * MIN);
    w4.setDreamingRef("dreaming:2026-12-04T10:30");
    await w4.tick(T0 + 3 * MIN);
    expect(String(w4.starts[0]?.goal)).toContain('"trigger": "now"');
  });

  it("人間が消した記憶を手本に、要らない種類を外させる (消さずに置き換え済みにする)", () => {
    const text = organizerBrief(HUB, "2026-12-04");
    expect(text).toContain("GET /v1/memories?status=deleted&touch=false");
    expect(text).toContain("## 3. 要らない記憶を外す");
    for (const kind of [
      "CLAUDE.md の写し",
      "仕組みで守られている",
      "コードで読める実装の事実",
      "一回きりの出来事・作業の進み",
      "中身の無い記録",
    ]) {
      expect(text).toContain(kind);
    }
    expect(text).toContain('`{"status": "superseded", "reason"}`');
    expect(text).toContain("`organizer:drop`");
    expect(text).toContain("`organizer:scope`");
    // 人間の記憶を自分で外すのは、写しと仕組みのときだけ。ほかは見直しに出す
    expect(text).toContain("「CLAUDE.md の写し」と「仕組みで守られている」に当たるときだけ");
    // 短くする前に外す。短くした写しを残さない
    expect(text).toContain("書き直さずに外します");
    expect(text).toContain("`drop`・`scope`（手順3）");
    expect(text).toContain("リポジトリは読むだけで、変えません");
  });

  it("前回の記録を読み、会話から取り出し、直しの既定と記録の手順を書く", () => {
    const text = organizerBrief(HUB, "2026-12-04");
    expect(text).toContain("GET /v1/artifacts?kind=organizer_run&order=created&limit=10");
    expect(text).toContain("失敗の記録は前回に数えない");
    expect(text).toContain("rule_candidate");
    expect(text).toContain("## 2. 会話から記憶を取り出す");
    expect(text).toContain('"source": "organizer:extract", "source_kind": "human"');
    expect(text).toContain("同じ種類の訂正が2回以上あれば");
    expect(text).toContain("## 5. 洗い出して直す");
    expect(text).toContain("新しいほうに合わせ、古いほうを置き換え済みにする");
    expect(text).toContain("消す（`deleted`）のは人間が答えたときだけ");
    expect(text).toContain("## 6. 記録を残す");
    expect(text).toContain('"kind": "organizer_run"');
    expect(text).toContain("記憶・見直し・organizer_run の記録より他には書きません");
  });
});

describe("整理役の担当と終了確認", () => {
  it("設定の組で lease を起こし、完了するまで日付と最後に起こした時刻を進めない", async () => {
    const w = world();
    const r = await organizerTick(w.caps, HUB, T0, w.deps);
    expect(r.startedLease).toEqual({ leaseId: "lse_org", taskId: "tsk_org", trigger: "daily" });
    expect(w.starts[0]).toMatchObject({
      project_id: "quartetto",
      task_id: "tsk_org",
      agent_id: "claude-api",
      provider_id: "prov-a",
      host_id: "host-a",
      requires: [],
    });
    const taskPost = w.posts.find((p) => p.url.endsWith("/v1/tasks"));
    expect(taskPost?.body.data).toMatchObject({ organizer: true, agent, organizer_failures: 0 });
    expect(String(w.starts[0]?.goal)).toContain("organizer-token-tsk_org");
    expect(String(w.starts[0]?.goal)).toContain('"agent": {"agent_id":"claude-api"');
    expect(organizerState().lastDailyDate).toBeNull();
    expect(organizerState().lastStartAt).toBe(0);

    w.setStatus({ state: "finished", report: { status: "done" } });
    w.setRuns([
      {
        created_at: new Date(T0 + 10 * MIN).toISOString(),
        data: { trigger: "daily", agent },
      },
    ]);
    const done = await organizerTick(w.caps, HUB, T0 + 11 * MIN, w.deps);
    expect(done.completed).toBe("lse_org");
    expect(w.closes).toEqual([{ leaseId: "lse_org", mode: "close" }]);
    expect(organizerState().lastDailyDate).toBe("2026-12-04");
    expect(organizerState().lastStartAt).toBe(T0);
    expect(organizerState().running).toBeNull();
  });

  it("Codex の組では指示書のトークンの場所がタスクごとのフォルダになり、値は書かない", async () => {
    const w = world();
    w.setCandidate({ ...agent, kind: "codex", available: true, reason: null });
    const r = await organizerTick(w.caps, HUB, T0, w.deps);
    expect(r.startedLease?.leaseId).toBe("lse_org");
    const goal = String(w.starts[0]?.goal);
    expect(goal).toContain("~/.local/share/quartetto/organizer-tokens/tsk_org/token");
    expect(goal).toContain("QT_ORGANIZER_TOKEN");
    expect(goal).toContain("Authorization: Bearer $QT_ORGANIZER_TOKEN");
    expect(goal).not.toContain("organizer-token-tsk_org");
    expect(goal).not.toContain("qto_secret_value");
  });

  it("候補に出ない回は起こさず日付を進めず、次の見回りで再試行する", async () => {
    const w = world();
    w.setCandidate({ ...agent, kind: "claude-api", available: false, reason: "capacity_exceeded" });
    const r = await organizerTick(w.caps, HUB, T0, w.deps);
    expect(r.waiting).toContain("capacity_exceeded");
    expect(w.starts).toHaveLength(0);
    expect(w.posts.filter((p) => p.url.endsWith("/v1/tasks"))).toHaveLength(0);
    expect(organizerState().lastDailyDate).toBeNull();
    w.setCandidate({ ...agent, kind: "claude-api", available: true, reason: null });
    const retry = await organizerTick(w.caps, HUB, T0 + 2 * MIN, w.deps);
    expect(retry.startedLease?.leaseId).toBe("lse_org");
  });

  it.each(["antigravity", "claude", "unknown"])(
    "整理役に対応しない %s はクラウドに切り替えず待つ",
    async (kind) => {
      const w = world();
      w.setCandidate({ ...agent, kind, available: true, reason: null });
      const r = await organizerTick(w.caps, HUB, T0, w.deps);
      expect(r.waiting).toContain("記憶の整理に対応していません");
      expect(w.starts).toHaveLength(0);
      expect(organizerState().lastDailyDate).toBeNull();
    },
  );

  it("Muse の組は台なしで lease を起こし、指示書は引換の形でトークンの値を持たない", async () => {
    const w = world();
    const museAgent = { agent_id: "muse-a", provider_id: null, host_id: null };
    w.setSettingsAgent(museAgent);
    w.setCandidate({ ...museAgent, kind: "muse", available: true, reason: null });
    const r = await organizerTick(w.caps, HUB, T0, w.deps);
    expect(r.startedLease).toEqual({ leaseId: "lse_org", taskId: "tsk_org", trigger: "daily" });
    expect(w.starts[0]).toMatchObject({ agent_id: "muse-a", requires: [] });
    expect(w.starts[0]).not.toHaveProperty("provider_id");
    expect(w.starts[0]).not.toHaveProperty("host_id");
    const goal = String(w.starts[0]?.goal);
    expect(goal).toContain("整理役のトークンの引換");
    expect(goal).toContain("POST /v1/organizer/token");
    expect(goal).toContain("QT_ORGANIZER_TOKEN");
    expect(goal).not.toContain("organizer-token-tsk_org");
    expect(goal).not.toContain("qto_");
    expect(goal).not.toContain("qtr_");
    expect(w.starts[0]?.constraints).toContain(
      "引換コード・鍵・トークンの値を表示・記録・報告に出さない",
    );
  });

  it("報告が検証を通らない回は、lease を閉じてトークンを取り消し、失敗を記録して数える", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0, w.deps);
    w.setStatus({ state: "needs_input", questions: ["qt-report がありません"] });
    const r = await organizerTick(w.caps, HUB, T0 + 5 * MIN, w.deps);
    expect(r.failed).toEqual({ leaseId: "lse_org", error: "qt-report がありません" });
    expect(w.closes).toEqual([{ leaseId: "lse_org", mode: "close" }]);
    expect(w.posts.some((p) => p.url.includes("/v1/organizer/tokens/tok_1/revoke"))).toBe(true);
    const failedRun = w.posts.find((p) => p.method === "PUT" && p.url.endsWith("/v1/artifacts"));
    expect(failedRun?.body.data).toEqual({
      status: "failed",
      error: "qt-report がありません",
      trigger: "daily",
      agent,
    });
    const taskPatch = w.posts.find(
      (p) => p.method === "PATCH" && (p.body.data as Record<string, unknown>)?.organizer_failures,
    );
    expect(taskPatch?.body.data).toMatchObject({ organizer_failures: 1 });
    expect(organizerState().lastDailyDate).toBeNull();
    expect(organizerState().lastStartAt).toBe(0);
    // 失敗の直後は起こさず、30分空けてから再試行し、連続失敗の回数を次のタスクへ引き継ぐ
    const early = await organizerTick(w.caps, HUB, T0 + 7 * MIN, w.deps);
    expect(early.startedLease).toBeUndefined();
    expect(early.waiting).toContain("30分");
    expect(w.starts).toHaveLength(1);
    const retry = await organizerTick(w.caps, HUB, T0 + 35 * MIN, w.deps);
    expect(retry.startedLease?.leaseId).toBe("lse_org");
    const taskPosts = w.posts.filter((p) => p.url.endsWith("/v1/tasks"));
    expect(taskPosts.at(-1)?.body.data).toMatchObject({ organizer_failures: 1 });
  });

  it("2時間たっても終わらない回は取り消して失敗を記録する", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0, w.deps);
    const r = await organizerTick(w.caps, HUB, T0 + ORGANIZER_MAX_RUN_MS, w.deps);
    expect(r.failed?.error).toContain("2時間");
    expect(w.closes).toEqual([{ leaseId: "lse_org", mode: "cancel" }]);
    expect(organizerState().lastDailyDate).toBeNull();
  });

  it("枠の都合で始められなかった回は失敗に数えず、次で再試行する", async () => {
    const w = world();
    w.setStartError({ error: "メモリが足りません", code: "workload_memory_full" });
    const r = await organizerTick(w.caps, HUB, T0, w.deps);
    expect(r.waiting).toBe("メモリが足りません");
    expect(r.failed).toBeUndefined();
    expect(w.posts.some((p) => p.method === "PUT")).toBe(false);
    expect(organizerState().failures).toBeNull();
    expect(organizerState().lastDailyDate).toBeNull();
  });

  it("失敗した回の close が断られたら cancel で閉じ直す", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0, w.deps);
    w.setCloseErrors({ close: "未 push の変更があります" });
    w.setStatus({ state: "needs_input", questions: ["qt-report がありません"] });
    const r = await organizerTick(w.caps, HUB, T0 + 5 * MIN, w.deps);
    expect(r.failed?.error).toBe("qt-report がありません");
    expect(w.closes).toEqual([
      { leaseId: "lse_org", mode: "close" },
      { leaseId: "lse_org", mode: "cancel" },
    ]);
  });

  it("cancel も失敗したら、その理由を失敗の organizer_run に残す", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0, w.deps);
    w.setCloseErrors({ close: "未 push の変更があります", cancel: "台に届きません" });
    w.setStatus({ state: "needs_input", questions: ["qt-report がありません"] });
    const r = await organizerTick(w.caps, HUB, T0 + 5 * MIN, w.deps);
    expect(r.failed?.error).toContain("台に届きません");
    const failedRun = w.posts.find((p) => p.method === "PUT" && p.url.endsWith("/v1/artifacts"));
    expect((failedRun?.body.data as Record<string, unknown>)?.error).toContain("台に届きません");
  });

  it("完了した回の close が断られたら cancel で閉じ直し、日付は進める", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0, w.deps);
    w.setCloseErrors({ close: "未 push の変更があります" });
    w.setStatus({ state: "finished", report: { status: "done" } });
    w.setRuns([
      { created_at: new Date(T0 + 10 * MIN).toISOString(), data: { trigger: "daily", agent } },
    ]);
    const done = await organizerTick(w.caps, HUB, T0 + 11 * MIN, w.deps);
    expect(done.completed).toBe("lse_org");
    expect(done.error).toBeUndefined();
    expect(w.closes).toEqual([
      { leaseId: "lse_org", mode: "close" },
      { leaseId: "lse_org", mode: "cancel" },
    ]);
    expect(organizerState().lastDailyDate).toBe("2026-12-04");
  });

  it("完了した回で cancel も失敗したら、理由を organizer_run に残し、日付は進める", async () => {
    const w = world();
    await organizerTick(w.caps, HUB, T0, w.deps);
    w.setCloseErrors({ close: "未 push の変更があります", cancel: "台に届きません" });
    w.setStatus({ state: "finished", report: { status: "done" } });
    w.setRuns([
      { created_at: new Date(T0 + 10 * MIN).toISOString(), data: { trigger: "daily", agent } },
    ]);
    const done = await organizerTick(w.caps, HUB, T0 + 11 * MIN, w.deps);
    expect(done.completed).toBe("lse_org");
    expect(done.error).toContain("台に届きません");
    const failedRun = w.posts.find((p) => p.method === "PUT" && p.url.endsWith("/v1/artifacts"));
    expect(failedRun?.body.data).toMatchObject({ status: "failed", trigger: "daily", agent });
    expect((failedRun?.body.data as Record<string, unknown>)?.error).toContain("台に届きません");
    expect(organizerState().lastDailyDate).toBe("2026-12-04");
  });

  it("指示書はトークンのファイルの読み方と担当の組を書き、値は書かず、前回は失敗を飛ばす", () => {
    const text = organizerBrief(HUB, "2026-12-04", "daily", { agent });
    expect(text).toContain("~/.local/share/quartetto/organizer-token");
    expect(text).toContain("QT_ORGANIZER_TOKEN");
    expect(text).toContain("Authorization: Bearer $QT_ORGANIZER_TOKEN");
    expect(text).toContain(
      '"agent": {"agent_id":"claude-api","provider_id":"prov-a","host_id":"host-a"}',
    );
    expect(text).toContain("kind=organizer_run&order=created&limit=10");
    expect(text).toContain("失敗の記録は前回に数えない");
    const redeem = organizerBrief(HUB, "2026-12-04", "daily", { agent, tokenRedeem: true });
    expect(redeem).toContain("POST /v1/organizer/token");
    expect(redeem).toContain("Authorization: Bearer $QT_ORGANIZER_TOKEN");
    expect(redeem).not.toContain("organizer-token");
    expect(redeem).not.toContain("qto_");
    expect(redeem).not.toContain("qtr_");
  });
});
