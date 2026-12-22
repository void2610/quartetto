import { describe, expect, it } from "vitest";
import {
  activityLine,
  agendaCreateSchema,
  base64ByteLength,
  closeBareUrls,
  consoleCounts,
  describeRecentEvent,
  filterConsoleEvents,
  formatEventPayload,
  generateId,
  isLeaseActivityStale,
  isStalled,
  isTaskStalled,
  isValidId,
  isWaitingOnHuman,
  parseAgendaOptions,
  parseRoute,
  routeHash,
  splitBareUrls,
  taskHumanAction,
  taskHumanWhereLabel,
  taskNowLine,
  taskStatusLabel,
  truncateLines,
  validateAgendaOptions,
  validateHumanAction,
  validateHumanQuestion,
  validateQuestionOptions,
  validateTaskWaitingSummary,
  waitingOnHumanTasks,
  withCurrentStatusRow,
  workerStatusLabel,
} from "../src/index.js";
import type { ConsoleSnapshot } from "../src/pure/console.js";
import { leaseActivityFor } from "../src/pure/worker-progress.js";

describe("agenda の options (CN-07)", () => {
  it("zod スキーマは options を受け付け、空文字列を弾く", () => {
    expect(
      agendaCreateSchema.safeParse({
        kind: "question_to_human",
        content: "どちらにしますか",
        options: ["A", "B"],
      }).success,
    ).toBe(true);
    expect(
      agendaCreateSchema.safeParse({
        kind: "question_to_human",
        content: "どちらにしますか",
        options: [""],
      }).success,
    ).toBe(false);
    expect(agendaCreateSchema.safeParse({ kind: "followup", content: "x" }).success).toBe(true);
  });
  it("pure の検証と parse が揃う", () => {
    expect(validateAgendaOptions(["A", "B"])).toEqual([]);
    expect(validateAgendaOptions("A")).toHaveLength(1);
    expect(validateAgendaOptions([1])).toHaveLength(1);
    expect(parseAgendaOptions(["A"])).toEqual(["A"]);
    expect(parseAgendaOptions("A")).toEqual([]);
    expect(parseAgendaOptions(undefined)).toEqual([]);
  });
  it("CN-29: question_to_human は選択肢が2〜4個要る", () => {
    expect(validateQuestionOptions("question_to_human", undefined)).toHaveLength(1);
    expect(validateQuestionOptions("question_to_human", ["だけ"])).toHaveLength(1);
    expect(validateQuestionOptions("question_to_human", ["1", "2", "3", "4", "5"])).toHaveLength(1);
    expect(validateQuestionOptions("question_to_human", ["A", "B"])).toEqual([]);
    expect(validateQuestionOptions("question_to_human", ["A", "B", "C", "D"])).toEqual([]);
    expect(validateQuestionOptions("followup", undefined)).toEqual([]);
    expect(
      agendaCreateSchema.safeParse({ kind: "question_to_human", content: "x", options: ["だけ"] })
        .success,
    ).toBe(false);
    expect(
      agendaCreateSchema.safeParse({
        kind: "question_to_human",
        content: "x",
        options: ["A", "B"],
      }).success,
    ).toBe(true);
  });
});

const snapshot = (over: Partial<ConsoleSnapshot> = {}): ConsoleSnapshot => ({
  summary: {
    tasks_by_status: {},
    active_leases: [],
    pools: [],
    prs_needing_attention: [],
    agenda: { open_questions: 0, due: [] },
  },
  agenda: [],
  tasks: [],
  leases: [],
  prs: [],
  events: [],
  projects: [],
  agents: [],
  pools: [],
  ...over,
});

describe("画面の数と停止中判定 (CN-04)", () => {
  const now = new Date("2026-11-29T03:00:00.000Z");
  it("判断待ちは質問 + human 待ちタスクで、マージ可の PR は数えない", () => {
    const s = snapshot({
      agenda: [
        {
          id: "agd_0123456789abcdef",
          kind: "question_to_human",
          content: "q",
          ref: null,
          due_at: null,
          status: "open",
          options: [],
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
          resolved_at: null,
        },
      ],
      prs: [
        {
          id: "art_0123456789abcdef",
          ref: "sample-team/demo#1",
          state: "approved",
          task_id: null,
          lease_id: null,
          task_title: null,
          project_id: "demo",
          project_repo: "sample-team/demo",
          updated_at: now.toISOString(),
          title: "PR の題",
          url: "https://github.com/sample-team/demo/pull/1",
          draft: false,
          ci: "passed",
        },
      ],
      tasks: [
        {
          id: "tsk_0123456789abcdef",
          project_id: "demo",
          parent_id: null,
          title: "t",
          status: "waiting",
          notes: "",
          data: { waiting_on: "human" },
          created_at: now.toISOString(),
          updated_at: new Date(now.getTime() - 40 * 60_000).toISOString(),
        },
      ],
    });
    // CN-19: lease の無い waiting タスクは止まっておらず、稼働中は active な lease の数 (0)
    expect(consoleCounts(s)).toEqual({ waiting: 2, running: 0 });
    const task = s.tasks[0];
    expect(task && isWaitingOnHuman(task)).toBe(true);
  });
  it("返事や承認を待つ担当を要対応に数え、返した担当は数えない", () => {
    const lease = {
      id: "lse_0123456789abcdef",
      agent_id: "codex",
      project_id: "demo",
      task_id: null,
      status: "active",
      external_ref: {},
      acquired_at: now.toISOString(),
      updated_at: now.toISOString(),
      latest_worker_status: null,
      latest_worker_status_at: null,
      activity_text: null,
      last_activity_at: null,
    };
    const asking = { kind: "input" as const, text: "どちらにしますか" };
    const s = snapshot({
      leases: [
        lease,
        { ...lease, id: "lse_1123456789abcdef", asking },
        { ...lease, id: "lse_2123456789abcdef", asking, status: "released" },
      ],
    });
    expect(consoleCounts(s)).toEqual({ waiting: 1, running: 2 });
  });
  it("parent_id を持つ human 待ちタスクも、要対応の作業と数に入る", () => {
    const parent = {
      id: "tsk_parent0000000000",
      project_id: "demo",
      parent_id: null,
      title: "親の作業",
      status: "in_progress",
      notes: "",
      data: {},
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const child = {
      id: "tsk_child00000000000",
      project_id: "demo",
      parent_id: parent.id,
      title: "codex にログイン",
      status: "waiting",
      notes: "",
      data: {
        waiting_on: "human",
        human_action: "作業機 で codex のログインを通してください",
        why_human: "認証は人の手でしか通せないため",
        human_where: "browser",
      },
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const s = snapshot({ tasks: [parent, child] });
    // 一覧と数は同じ waitingOnHumanTasks で選ぶ。親子で絞らない
    expect(waitingOnHumanTasks(s.tasks).map((t) => t.id)).toEqual([child.id]);
    expect(consoleCounts(s)).toEqual({ waiting: 1, running: 0 });
    expect(consoleCounts(s).waiting).toBe(waitingOnHumanTasks(s.tasks).length);
    // human_where のチップは、作業の文の場所と出し方を並べる。無ければ出さない
    expect(taskHumanWhereLabel(child.data, child.data.human_action)).toBe(
      "作業機・ ブラウザ／SSH で",
    );
    expect(taskHumanWhereLabel({ human_where: "machine" }, "実機で聞いてください")).toBe(
      "マシンの前で",
    );
    expect(taskHumanWhereLabel({}, "作業機 で通してください")).toBeNull();
  });
  it("30分未満は止まっていない", () => {
    expect(isStalled(new Date(now.getTime() - 29 * 60_000).toISOString(), now)).toBe(false);
    expect(isStalled(new Date(now.getTime() - 30 * 60_000).toISOString(), now)).toBe(true);
  });
});

describe("判断待ちの要約 (CN-21, FIX-50)", () => {
  it("waiting_on を human にするなら human_action が要り、マージを待つだけのものは通らない", () => {
    expect(validateHumanAction({ waiting_on: "human", summary: "s" })).not.toEqual([]);
    expect(validateHumanAction({ waiting_on: "human", human_action: "  " })).not.toEqual([]);
    expect(validateHumanAction({ waiting_on: "human", human_action: "1行目\n2行目" })).not.toEqual(
      [],
    );
    expect(
      validateHumanAction({ waiting_on: "human", human_action: "PR #377 をマージしてください" }),
    ).not.toEqual([]);
    expect(
      validateHumanAction({ waiting_on: "human", human_action: "実機で音が出るか聞いてください" }),
    ).not.toEqual([]);
    expect(
      validateHumanAction({
        waiting_on: "human",
        human_action: "実機で音が出るか聞いてください",
        why_human: "実機の音は人が耳で聞くしかない",
      }),
    ).toEqual([]);
    expect(
      validateHumanAction({
        waiting_on: "human",
        human_action: "実機で直し方の効きを聞いてください",
        why_human: "実機の音は人が耳で聞くしかない",
        summary: "A がおすすめ",
      }),
    ).toEqual([]);
    // 判断 (選ぶ・可否を返す) は作業待ちにせず、判断のカードで聞く
    for (const action of [
      "直し方を A・B・C から選ぶ",
      "この形で入れてよいか返事をする",
      "デザインの案を承認する",
    ]) {
      expect(
        validateHumanAction({ waiting_on: "human", human_action: action, why_human: "人が決める" }),
      ).not.toEqual([]);
    }
    expect(
      validateHumanQuestion({
        kind: "question_to_human",
        content: "どれにしますか",
        options: ["A（おすすめ）", "B"],
      }),
    ).toEqual([]);
    expect(
      validateHumanQuestion({
        kind: "question_to_human",
        content: "どれにしますか",
        options: ["A", " A "],
      }),
    ).not.toEqual([]);
    expect(validateHumanAction({ waiting_on: "worker" })).toEqual([]);
    expect(validateHumanAction(undefined)).toEqual([]);
    expect(taskHumanAction({ human_action: "聞いてください" })).toBe("聞いてください");
    expect(taskHumanAction({})).toBeNull();
  });
  it("作業場所を検査し、実機とブラウザのいずれでも依頼できる", () => {
    const machine = {
      waiting_on: "human",
      human_action: "win-a のランチャーでエンジンを入れる",
      why_human: "ランチャーの画面でしか入れられない",
    };
    expect(validateHumanAction(machine)).toEqual([]);
    expect(validateHumanAction({ ...machine, human_where: "machine" })).toEqual([]);
    expect(validateHumanAction({ ...machine, human_where: "browser" })).toEqual([]);
    expect(validateHumanAction({ ...machine, human_where: "desk" })).not.toEqual([]);
  });
  it("waiting_on が human のタスクは summary が無い・空・100 字超だと通らない", () => {
    expect(validateTaskWaitingSummary({ data: { waiting_on: "human" } })).not.toEqual([]);
    expect(validateTaskWaitingSummary({ data: { waiting_on: "human", summary: "" } })).not.toEqual(
      [],
    );
    expect(
      validateTaskWaitingSummary({ data: { waiting_on: "human", summary: "  " } }),
    ).not.toEqual([]);
    expect(
      validateTaskWaitingSummary({ data: { waiting_on: "human", summary: "あ".repeat(101) } }),
    ).not.toEqual([]);
    expect(
      validateTaskWaitingSummary({ data: { waiting_on: "human", summary: "あ".repeat(100) } }),
    ).toEqual([]);
    expect(
      validateTaskWaitingSummary({
        data: { waiting_on: "human", summary: "進めてよいか決めてください" },
      }),
    ).toEqual([]);
  });
  it("ほかのタスクは summary 無しで通る", () => {
    expect(validateTaskWaitingSummary({ data: {} })).toEqual([]);
    expect(validateTaskWaitingSummary({ data: { waiting_on: "worker" } })).toEqual([]);
    expect(validateTaskWaitingSummary({})).toEqual([]);
  });
});

describe("FIX-42: 停止中・文言・出来事・# (CN-19〜CN-23)", () => {
  const now = new Date("2026-11-29T03:00:00.000Z");
  const task = (over: Record<string, unknown> = {}) => ({
    id: "tsk_0123456789abcdef",
    project_id: "demo",
    parent_id: null,
    title: "t",
    status: "in_progress",
    notes: "",
    data: {},
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    ...over,
  });
  const lease = (over: Record<string, unknown> = {}) => ({
    id: "lse_0123456789abcdef",
    agent_id: "mac-a",
    project_id: "demo",
    task_id: "tsk_0123456789abcdef",
    status: "active",
    external_ref: {},
    acquired_at: now.toISOString(),
    updated_at: now.toISOString(),
    latest_worker_status: "working",
    latest_worker_status_at: now.toISOString(),
    activity_text: null,
    last_activity_at: null,
    ...over,
  });
  it("lease の無い open / waiting のタスクに「停止中」は付かない (CN-19)", () => {
    expect(
      isTaskStalled(
        task({ status: "open", updated_at: new Date(now.getTime() - 90 * 60_000).toISOString() }),
        [],
        now,
      ),
    ).toBe(false);
    expect(isTaskStalled(task({ status: "waiting" }), [], now)).toBe(false);
  });
  it("lease があって最新の worker.status から30分以上変化が無ければ付く (CN-19)", () => {
    const old = lease({
      latest_worker_status_at: new Date(now.getTime() - 30 * 60_000).toISOString(),
    });
    expect(isTaskStalled(task(), [old], now)).toBe(true);
    const fresh = lease({
      latest_worker_status_at: new Date(now.getTime() - 29 * 60_000).toISOString(),
    });
    expect(isTaskStalled(task(), [fresh], now)).toBe(false);
    const s = snapshot({ tasks: [task()], leases: [old] });
    expect(consoleCounts(s)).toEqual({ waiting: 0, running: 1 });
  });
  it("状態が変わらなくても、いまの作業の1行が30分以内に動いていれば止まっていない", () => {
    const waitingCi = lease({
      latest_worker_status_at: new Date(now.getTime() - 90 * 60_000).toISOString(),
      last_activity_at: new Date(now.getTime() - 5 * 60_000).toISOString(),
    });
    expect(isTaskStalled(task(), [waitingCi], now)).toBe(false);
  });
  it("完了報告の書き出しで直前の進捗や時刻を上書きしない", () => {
    const prev = { activityText: "検証中", lastActivityAt: "2026-12-10T02:00:00Z" };
    for (const note of [
      "```qt-report",
      'qt-report\n{"status":"done"}',
      "Muse のスレッド: ```qt-report",
    ]) {
      expect(leaseActivityFor({ state: "working", note }, prev, new Date())).toEqual({
        activity_text: prev.activityText,
        last_activity_at: prev.lastActivityAt,
      });
    }
    expect(activityLine("qt-report の内容を検証中です")).toBe("qt-report の内容を検証中です");
  });

  it("activityLine は先頭の行を1行に寄せ、Muse の接頭辞を外し、120字で切る", () => {
    expect(activityLine("Muse のスレッド: テストを  書いています\n次の行")).toBe(
      "テストを 書いています",
    );
    expect(activityLine("  \n  最初の行です")).toBe("最初の行です");
    expect(activityLine("")).toBeNull();
    expect(activityLine(null)).toBeNull();
    for (const line of [
      "Authorization: Bearer example",
      "qtd_abc123",
      "export QT_HUB_TOKEN=example",
      "API_KEY=example",
      "ghp_example",
    ]) {
      expect(activityLine(line)).toBe("認証情報を含む操作");
    }
    expect(activityLine("あ".repeat(130))).toHaveLength(120);
  });
  it("最後の動きから15分を超えたら stale、15分ちょうどはまだ stale ではない", () => {
    const at = (min: number) => ({
      last_activity_at: new Date(now.getTime() - min * 60_000).toISOString(),
    });
    expect(isLeaseActivityStale(at(14), now)).toBe(false);
    expect(isLeaseActivityStale(at(15), now)).toBe(false);
    // 閉じた lease は止まっていても目立たせない
    expect(isLeaseActivityStale({ ...at(60), status: "released" }, now)).toBe(false);
    expect(isLeaseActivityStale({ ...at(60), status: "active" }, now)).toBe(true);
    expect(isLeaseActivityStale(at(16), now)).toBe(true);
    expect(isLeaseActivityStale({ last_activity_at: null }, now)).toBe(false);
  });
  it("状態の値は日本語の名前で出し、表に無い値はそのまま出す (CN-20)", () => {
    expect(taskStatusLabel("open")).toBe("未着手");
    expect(taskStatusLabel("in_progress")).toBe("進行中");
    expect(taskStatusLabel("waiting")).toBe("待ち");
    expect(taskStatusLabel("review")).toBe("レビュー");
    expect(taskStatusLabel("deploy_waiting")).toBe("デプロイ待ち");
    expect(taskStatusLabel("done")).toBe("完了");
    expect(taskStatusLabel("cancelled")).toBe("取り消し");
    expect(taskStatusLabel("unknown_state")).toBe("unknown_state");
    expect(workerStatusLabel("working")).toBe("作業中");
    expect(workerStatusLabel("needs_input")).toBe("入力待ち");
    expect(workerStatusLabel("usage_limited")).toBe("使用量の上限");
    expect(workerStatusLabel("finished")).toBe("完了");
    expect(workerStatusLabel("failed")).toBe("失敗");
    expect(workerStatusLabel("running")).toBe("running");
  });
  it("relay.* と ssh.* と直前と同じ worker.status は出さない (CN-22)", () => {
    const ev = (seq: number, type: string, payload: Record<string, unknown> = {}) => ({
      seq,
      task_id: null,
      lease_id: null,
      type,
      payload,
      created_at: now.toISOString(),
    });
    const filtered = filterConsoleEvents([
      ev(5, "worker.status", { state: "working" }),
      ev(4, "worker.status", { state: "working" }),
      ev(3, "relay.open", { host: "mac-a" }),
      ev(2, "ssh.session", {}),
      ev(1, "worker.status", { state: "failed" }),
    ]);
    expect(filtered.map((e) => e.seq)).toEqual([5, 1]);
  });
  it("「最近」の出来事は種類でなく人間の文になる (CN-22)", () => {
    const s = snapshot({
      tasks: [
        {
          id: "tsk_0123456789abcdef",
          project_id: "demo",
          parent_id: null,
          title: "請求書の確認",
          status: "in_progress",
          notes: "",
          data: {},
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
      leases: [
        {
          id: "lse_0123456789abcdef",
          agent_id: "mac-a",
          project_id: "demo",
          task_id: "tsk_0123456789abcdef",
          status: "active",
          external_ref: {},
          acquired_at: now.toISOString(),
          updated_at: now.toISOString(),
          latest_worker_status: null,
          latest_worker_status_at: null,
          activity_text: null,
          last_activity_at: null,
        },
      ],
      agents: [
        {
          id: "mac-a",
          sort_order: 10,
          kind: "claude",
          name: "mac-a の Claude",
          pool_id: null,
          needs: [],
          abilities: [],
          max_concurrency: null,
          config: {},
          enabled: true,
          fit_host_ids: [],
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
          active: 1,
        },
      ],
    });
    const ev = (type: string, payload: Record<string, unknown> = {}, over = {}) => ({
      seq: 1,
      task_id: "tsk_0123456789abcdef",
      lease_id: "lse_0123456789abcdef",
      type,
      payload,
      created_at: now.toISOString(),
      ...over,
    });
    const api = {
      ...s,
      leases: s.leases.map((l) => ({ ...l, provider_id: "sample" })),
      providers: [
        {
          id: "sample",
          name: "Sample",
          pool_id: null,
          enabled: true,
          sort_order: 1,
          max_concurrency: null,
          model: null,
          active: 1,
          key_host_count: 1,
          last_used_at: null,
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
      ],
    };
    const progress = ev("worker.activity", { text: "動作を確認" });
    expect(describeRecentEvent(progress, api, { withinTask: true }).title).toBe("Sample");
    const label = (name: string) =>
      describeRecentEvent(
        progress,
        { ...api, providers: api.providers.map((p) => ({ ...p, name })) },
        { withinTask: true },
      ).title;
    expect(label("mac-a の Claude（Sample）")).toBe("Sample");
    expect(label("mac-a の Claude (Sample)")).toBe("Sample");
    expect(label("別の名前（Sample）")).toBe("別の名前（Sample）");
    expect(
      describeRecentEvent(progress, { ...api, providers: [] }, { withinTask: true }).title,
    ).toBe("mac-a の Claude");
    // worker.status は payload.state を読み、タスク名とエージェントを付ける
    expect(describeRecentEvent(ev("worker.status", { state: "finished" }), s)).toMatchObject({
      tone: "green",
      icon: "check",
      title: "「請求書の確認」完了",
      desc: "mac-a の Claude",
      taskId: "tsk_0123456789abcdef",
      projectId: "demo",
    });
    expect(describeRecentEvent(ev("worker.status", { state: "failed" }), s).tone).toBe("red");
    expect(describeRecentEvent(ev("worker.status", { state: "needs_input" }), s).title).toContain(
      "入力待ち",
    );
    // 手を止めただけの報告 (needs_input・blocked) は、Worker の状態が finished でも完了と出さない
    for (const report_status of ["needs_input", "blocked"]) {
      const view = describeRecentEvent(
        ev("worker.status", { state: "finished", report_status }),
        s,
      );
      expect(view.title).toContain("入力待ち");
      expect(view.tone).toBe("amber");
    }
    expect(
      describeRecentEvent(ev("worker.status", { state: "finished", report_status: "done" }), s)
        .title,
    ).toBe("「請求書の確認」完了");
    expect(describeRecentEvent(ev("lease.acquired", { agent_id: "mac-a" }), s).title).toBe(
      "「請求書の確認」開始",
    );
    expect(describeRecentEvent(ev("lease.released", { reason: "終わったため" }), s).desc).toBe(
      "理由: 終わったため",
    );
    expect(describeRecentEvent(ev("lease.released", { reason: "closed" }), s)).toMatchObject({
      title: "「請求書の確認」閉じた",
      desc: "作業を終えて閉じました",
    });
    expect(
      describeRecentEvent(ev("start.external", { status: "accepted", request_id: "private" }), s),
    ).toMatchObject({
      title: "起動依頼を受け付けました",
      desc: "請求書の確認",
    });
    expect(
      describeRecentEvent(ev("task.human_answered", {}), s, { withinTask: true }),
    ).toMatchObject({
      title: "確認が終わりました",
      desc: null,
    });
    // タスクの画面の経過ではタスク名を繰り返さず、担当の名前で始める
    expect(
      describeRecentEvent(ev("worker.status", { state: "finished" }), s, { withinTask: true }),
    ).toMatchObject({ title: "mac-a の Claude が完了", desc: null });
    expect(
      describeRecentEvent(ev("lease.released", { reason: "closed" }), s, { withinTask: true })
        .title,
    ).toBe("mac-a の Claude を閉じた");
    expect(
      describeRecentEvent(
        ev(
          "project.repo_changed",
          { from: "a/old", to: "a/new", project_id: "demo" },
          { task_id: null, lease_id: null },
        ),
        s,
      ).title,
    ).toBe("リポジトリ変更");
    // artifact (PR) は状態ごとの文になり、プロジェクトは ref の repo からも引く
    const withRepo = snapshot({
      projects: [
        {
          id: "demo",
          name: "Demo",
          repo: "sample-team/demo",
          config: {},
          status: "active",
          created_at: now.toISOString(),
          updated_at: now.toISOString(),
          emoji: null,
          display_name: null,
          sort_order: 0,
        },
      ],
    });
    const prEv = (to: string, from: string | null = null) => ({
      seq: 1,
      task_id: null,
      lease_id: null,
      type: "artifact",
      payload: { kind: "pr", ref: "sample-team/demo#12", from, to },
      created_at: now.toISOString(),
    });
    expect(describeRecentEvent(prEv("merged"), withRepo)).toMatchObject({
      tone: "violet",
      icon: "pr",
      title: "PR #12 マージ",
      projectId: "demo",
      href: "https://github.com/sample-team/demo/pull/12",
    });
    expect(describeRecentEvent(prEv("approved", "open"), withRepo).title).toBe("PR #12 承認");
    expect(describeRecentEvent(prEv("open"), withRepo).title).toBe("PR #12 作成");
    expect(describeRecentEvent(prEv("changes_requested", "open"), withRepo).tone).toBe("amber");
    expect(
      describeRecentEvent(
        {
          ...prEv("open"),
          type: "pr.ci",
          payload: { ref: "sample-team/demo#12", ci: "passed", state: "open" },
        },
        withRepo,
      ),
    ).toMatchObject({ tone: "green", icon: "check", title: "PR #12 CI 通過", projectId: "demo" });
    // 未知の種類は payload の文を優先し、無ければ種類をそのまま出す
    expect(
      describeRecentEvent(ev("hub.deployed", { text: "Hub をデプロイしました" }), s),
    ).toMatchObject({
      title: "デプロイ",
      desc: "Hub をデプロイしました",
    });
    expect(describeRecentEvent(ev("something.new", {}), s).title).toBe("something.new");
    // タスクが引けない場合は名前なしの文になる
    expect(
      describeRecentEvent(ev("worker.status", { state: "finished" }, { task_id: "tsk_missing" }), s)
        .title,
    ).toBe("タスク完了");
  });
  it("長い payload は120字で切られる (CN-22)", () => {
    const text = formatEventPayload({ state: "x".repeat(200) });
    expect(text.length).toBe(120);
    expect(formatEventPayload({ a: 1 })).toBe('{"a":1}');
  });
  it("# で開くものが決まり、往復で保たれる (CN-23)", () => {
    expect(parseRoute("")).toEqual({ kind: "overview" });
    expect(parseRoute("#/tasks/%ZZ")).toEqual({ kind: "overview" });
    expect(parseRoute("#/projects/demo")).toEqual({ kind: "project", projectId: "demo" });
    expect(parseRoute("#/projects/none")).toEqual({ kind: "project-none" });
    expect(parseRoute("#/tasks/tsk_0123456789abcdef")).toEqual({
      kind: "task",
      taskId: "tsk_0123456789abcdef",
    });
    expect(parseRoute("#/resources")).toEqual({ kind: "resources" });
    expect(parseRoute("#/resources/mac-a")).toEqual({ kind: "overview" });
    expect(parseRoute("#/resources/agents/claude")).toEqual({
      kind: "agent",
      agentId: "claude",
    });
    expect(parseRoute("#/resources/hosts/mac-a")).toEqual({ kind: "host", hostId: "mac-a" });
    for (const r of [
      { kind: "overview" } as const,
      { kind: "project", projectId: "demo" } as const,
      { kind: "project-none" } as const,
      { kind: "task", taskId: "tsk_x" } as const,
      { kind: "resources" } as const,
      { kind: "agent", agentId: "claude" } as const,
      { kind: "host", hostId: "mac-a" } as const,
      { kind: "memory" } as const,
      { kind: "agenda" } as const,
      { kind: "artifacts" } as const,
    ]) {
      expect(parseRoute(routeHash(r))).toEqual(r);
    }
  });
});

describe("タスクがいま何を待っているか", () => {
  const pr = (ref: string, state: string | null = "open") => ({ kind: "pr", ref, state });
  it("レビューは PR の番号と、Worker の作業が済んだかを言葉にする", () => {
    expect(
      taskNowLine(
        { status: "review", data: {} },
        [{ status: "released" }],
        [
          pr("sample-team-org/color-journal#419"),
          pr("sample-team-org/color-journal#402", "merged"),
        ],
        null,
      ),
    ).toBe("PR #419 のマージ待ちです（Worker の作業は済み）");
    expect(taskNowLine({ status: "review", data: {} }, [], [], null)).toBe(
      "あなたのレビュー待ちです",
    );
  });
  it("待ちは人間にしてほしいことを出し、動いている Worker は名前で出す", () => {
    expect(
      taskNowLine(
        { status: "waiting", data: { human_action: "win-a で claude にログインする" } },
        [],
        [],
        null,
      ),
    ).toBe("要対応: win-a で claude にログインする");
    for (const [state, message] of [
      ["usage_limited", "利用上限に達しました"],
      ["needs_input", "返事を待っています"],
      ["held", "作業を保留しています"],
      ["failed", "作業が失敗しました"],
      ["finished", "作業を終えました"],
    ] as const) {
      expect(
        taskNowLine(
          { status: "in_progress", data: {} },
          [{ status: "active", latest_worker_status: state }],
          [],
          "担当",
        ),
      ).toContain(message);
    }
    expect(
      taskNowLine({ status: "in_progress", data: {} }, [{ status: "active" }], [], "Muse"),
    ).toBe("Muse が作業しています");
    expect(
      taskNowLine({ status: "in_progress", data: {} }, [{ status: "released" }], [], null),
    ).toBe("担当の Worker はいません（閉じています）");
    expect(taskNowLine({ status: "deploy_waiting", data: {} }, [], [], null)).toBe(
      "本番へのデプロイ待ちです",
    );
  });
});

describe("経過のいちばん上を全体の状態に揃える", () => {
  const evAt = (type: string, payload: Record<string, unknown>, at: string) => ({
    seq: 1,
    task_id: "tsk_1",
    lease_id: null,
    type,
    payload,
    created_at: at,
  });
  const task = (status: string) => ({
    id: "tsk_1",
    status,
    updated_at: "2026-12-03T01:00:00.000Z",
  });
  it("最新が閉じた出来事のレビューのタスクには、いまの状態の行を上に足す", () => {
    const events = [evAt("lease.released", { reason: "closed" }, "2026-12-03T01:39:00.000Z")];
    const out = withCurrentStatusRow(task("review"), events);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      type: "task.status",
      payload: { to: "review" },
      created_at: "2026-12-03T01:39:00.000Z",
    });
  });
  it("最新がすでに同じ状態への変化なら足さず、進行中は足さない", () => {
    const changed = [
      evAt("task.status", { from: "in_progress", to: "review" }, "2026-12-03T01:00:00.000Z"),
    ];
    expect(withCurrentStatusRow(task("review"), changed)).toBe(changed);
    const working = [evAt("worker.status", { state: "working" }, "2026-12-03T01:00:00.000Z")];
    expect(withCurrentStatusRow(task("in_progress"), working)).toBe(working);
  });
});

describe("状態の変化の出来事", () => {
  const snap = { tasks: [], leases: [], agents: [], projects: [] } as unknown as ConsoleSnapshot;
  const ev = (payload: Record<string, unknown>) => ({
    seq: 1,
    task_id: null,
    lease_id: null,
    type: "task.status",
    payload,
    created_at: "2026-12-03T00:00:00.000Z",
  });
  it("タスクの画面では「〇〇」になった、と前の状態からの変化を出す", () => {
    expect(
      describeRecentEvent(ev({ from: "in_progress", to: "review" }), snap, { withinTask: true }),
    ).toMatchObject({ title: "「レビュー」になった", desc: "進行中 → レビュー", tone: "violet" });
  });
});

describe("closeBareUrls", () => {
  it("URL の直後に全角の文字が続くと、その境目で <> で閉じる", () => {
    expect(closeBareUrls("（https://a.example/?x=1）を開いてください")).toBe(
      "（<https://a.example/?x=1>）を開いてください",
    );
    expect(closeBareUrls("https://a.example/path、次へ")).toBe("<https://a.example/path>、次へ");
    expect(closeBareUrls("**https://a.example/**です")).toBe("**<https://a.example/>**です");
  });

  it("空白で終わる URL・リンクの記法・コードの中は変えない", () => {
    const same = [
      "https://a.example/ を開く",
      "[開く](https://a.example/)です",
      "<https://a.example/>です",
      "`https://a.example/`です",
      "```\nhttps://a.example/です\n```",
    ];
    for (const t of same) expect(closeBareUrls(t)).toBe(t);
  });
});

describe("splitBareUrls", () => {
  it("文の中の URL を切り出し、後ろの全角の文字・句読点・対の無い括弧は文に残す", () => {
    expect(splitBareUrls("手本（https://a.example/x 、9 枚）でよいですか。")).toEqual([
      { kind: "text", text: "手本（", start: 0 },
      { kind: "url", text: "https://a.example/x", start: 3 },
      { kind: "text", text: " 、9 枚）でよいですか。", start: 22 },
    ]);
    expect(splitBareUrls("(see https://a.example/p).")).toEqual([
      { kind: "text", text: "(see ", start: 0 },
      { kind: "url", text: "https://a.example/p", start: 5 },
      { kind: "text", text: ").", start: 24 },
    ]);
  });

  it("URL が無ければ文を 1 つだけ返す", () => {
    expect(splitBareUrls("決めてください")).toEqual([
      { kind: "text", text: "決めてください", start: 0 },
    ]);
  });
});
