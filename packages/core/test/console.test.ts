import { describe, expect, it } from "vitest";
import {
  agendaCreateSchema,
  buildConversation,
  conductorStateUpdateSchema,
  consoleChatMessageCreateSchema,
  consoleCounts,
  consoleMessageCreateSchema,
  consoleReplyCreateSchema,
  generateId,
  isConductorStale,
  isStalled,
  isValidId,
  isWaitingOnHuman,
  parseAgendaOptions,
  truncateLines,
  validateAgendaOptions,
  validateConductorStateUpdate,
  validateConsoleChatMessageCreate,
  validateConsoleMessageCreate,
  validateConsoleMessageSource,
  validateConsoleReplyCreate,
} from "../src/index.js";
import type { ConsoleSnapshot } from "../src/pure/console.js";

describe("console_messages の ID (CN-07)", () => {
  it("con_ + 16進16桁を生成する", () => {
    const id = generateId("console");
    expect(id.startsWith("con_")).toBe(true);
    expect(isValidId("console", id)).toBe(true);
  });
});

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
});

describe("Console の伝言の検証 (CN-06)", () => {
  it("正しい形を受け付ける (pure と zod で同じ)", () => {
    const ok = [
      { action: "answer", ref: "agd_0123456789abcdef", text: "A" },
      { action: "go", ref: "tsk_0123456789abcdef" },
      { action: "stop", ref: "sample-team/demo#1" },
      { action: "retry", ref: "tsk_0123456789abcdef", text: "もう一度" },
      { action: "note", text: "自由な一言" },
    ];
    for (const input of ok) {
      expect(validateConsoleMessageCreate(input)).toEqual([]);
      expect(consoleMessageCreateSchema.safeParse(input).success).toBe(true);
    }
  });
  it("action が違えば弾く", () => {
    expect(validateConsoleMessageCreate({ action: "delete", ref: "x" })).not.toEqual([]);
    expect(consoleMessageCreateSchema.safeParse({ action: "delete" }).success).toBe(false);
  });
  it("answer には ref と text、note には text、go には ref が要る", () => {
    expect(validateConsoleMessageCreate({ action: "answer", text: "A" })).not.toEqual([]);
    expect(validateConsoleMessageCreate({ action: "answer", ref: "agd_x" })).not.toEqual([]);
    expect(validateConsoleMessageCreate({ action: "note" })).not.toEqual([]);
    expect(validateConsoleMessageCreate({ action: "go" })).not.toEqual([]);
    expect(consoleMessageCreateSchema.safeParse({ action: "answer", text: "A" }).success).toBe(
      false,
    );
    expect(consoleMessageCreateSchema.safeParse({ action: "note" }).success).toBe(false);
  });
});

describe("FIX-39: source / 返事 / 様子の型と検証 (CN-13, CN-15, CN-16, CN-18)", () => {
  it("cor_ + 16進16桁の返事 ID を生成する", () => {
    const id = generateId("reply");
    expect(id.startsWith("cor_")).toBe(true);
    expect(isValidId("reply", id)).toBe(true);
  });
  it("source は console / chat だけを受け付ける", () => {
    expect(validateConsoleMessageSource("console")).toEqual([]);
    expect(validateConsoleMessageSource("chat")).toEqual([]);
    expect(validateConsoleMessageSource("mail")).not.toEqual([]);
  });
  it("返事は text が要り、in_reply_to は con_ の形だけ (pure と zod で同じ)", () => {
    const ok = { text: "返事です", in_reply_to: "con_0123456789abcdef", turn_id: "t1" };
    expect(validateConsoleReplyCreate(ok)).toEqual([]);
    expect(consoleReplyCreateSchema.safeParse(ok).success).toBe(true);
    expect(validateConsoleReplyCreate({ text: "" })).not.toEqual([]);
    expect(
      validateConsoleReplyCreate({ text: "x", in_reply_to: "tsk_0123456789abcdef" }),
    ).not.toEqual([]);
    expect(consoleReplyCreateSchema.safeParse({ text: "" }).success).toBe(false);
    expect(consoleReplyCreateSchema.safeParse({ text: "x", in_reply_to: "bad" }).success).toBe(
      false,
    );
  });
  it("chat 発言は source: chat と text が要る (pure と zod で同じ)", () => {
    expect(validateConsoleChatMessageCreate({ source: "chat", text: "アプリから" })).toEqual([]);
    expect(consoleChatMessageCreateSchema.safeParse({ source: "chat", text: "x" }).success).toBe(
      true,
    );
    expect(validateConsoleChatMessageCreate({ source: "console", text: "x" })).not.toEqual([]);
    expect(validateConsoleChatMessageCreate({ source: "chat" })).not.toEqual([]);
    expect(consoleChatMessageCreateSchema.safeParse({ source: "console", text: "x" }).success).toBe(
      false,
    );
  });
  it("様子は working / idle だけを受け付ける (pure と zod で同じ)", () => {
    const ok = { state: "working", session_id: "s1", heartbeat_at: "2026-11-29T00:00:00.000Z" };
    expect(validateConductorStateUpdate(ok)).toEqual([]);
    expect(conductorStateUpdateSchema.safeParse(ok).success).toBe(true);
    expect(validateConductorStateUpdate({ state: "sleeping" })).not.toEqual([]);
    expect(conductorStateUpdateSchema.safeParse({ state: "sleeping" }).success).toBe(false);
  });
  it("会話は messages と replies を時刻順に混ぜ、直近の件数だけ残す (CN-14)", () => {
    const msg = (id: string, at: string) => ({
      id,
      action: "note" as const,
      ref: null,
      text: id,
      created_at: at,
      picked_at: null,
      source: "console" as const,
    });
    const reply = (id: string, at: string) => ({
      id,
      text: id,
      in_reply_to: null,
      turn_id: null,
      created_at: at,
    });
    const items = buildConversation(
      [
        msg("con_0000000000000002", "2026-11-29T02:00:00.000Z"),
        msg("con_0000000000000001", "2026-11-29T01:00:00.000Z"),
      ],
      [reply("cor_0000000000000001", "2026-11-29T01:30:00.000Z")],
    );
    expect(items.map((i) => i.id)).toEqual([
      "con_0000000000000001",
      "cor_0000000000000001",
      "con_0000000000000002",
    ]);
    expect(items[1]?.kind).toBe("reply");
    expect(
      buildConversation(
        [msg("con_0000000000000001", "2026-11-29T01:00:00.000Z")],
        [reply("cor_0000000000000001", "2026-11-29T01:30:00.000Z")],
        1,
      ).map((i) => i.id),
    ).toEqual(["cor_0000000000000001"]);
  });
  it("truncateLines は20行を超えたら先頭20行だけにする", () => {
    const text = Array.from({ length: 25 }, (_, i) => `行${i + 1}`).join("\n");
    const cut = truncateLines(text, 20);
    expect(cut.truncated).toBe(true);
    expect(cut.text.split("\n")).toHaveLength(20);
    expect(cut.text).not.toContain("行21");
    expect(truncateLines("a\nb", 20)).toEqual({ text: "a\nb", truncated: false });
  });
  it("heartbeat_at が5分より古いと止まっている (CN-15)", () => {
    const now = new Date("2026-11-29T03:00:00.000Z");
    const base = {
      id: "conductor" as const,
      state: "idle" as const,
      session_id: "s",
      turn_started_at: null,
      turn_completed_at: null,
      updated_at: now.toISOString(),
    };
    expect(
      isConductorStale(
        { ...base, heartbeat_at: new Date(now.getTime() - 5 * 60_000 - 1).toISOString() },
        now,
      ),
    ).toBe(true);
    expect(
      isConductorStale(
        { ...base, heartbeat_at: new Date(now.getTime() - 5 * 60_000).toISOString() },
        now,
      ),
    ).toBe(false);
    expect(
      isConductorStale(
        { ...base, heartbeat_at: new Date(now.getTime() - 60_000).toISOString() },
        now,
      ),
    ).toBe(false);
    expect(isConductorStale(null, now)).toBe(false);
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
  conversation: [],
  conductor: null,
  ...over,
});

describe("画面の数と止まっている判定 (CN-04)", () => {
  const now = new Date("2026-11-29T03:00:00.000Z");
  it("判断待ちは質問 + approved の PR + human 待ちタスク", () => {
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
    expect(consoleCounts(s, now)).toEqual({ waiting: 3, running: 1, stalled: 1 });
    const task = s.tasks[0];
    expect(task && isWaitingOnHuman(task)).toBe(true);
  });
  it("30分未満は止まっていない", () => {
    expect(isStalled(new Date(now.getTime() - 29 * 60_000).toISOString(), now)).toBe(false);
    expect(isStalled(new Date(now.getTime() - 30 * 60_000).toISOString(), now)).toBe(true);
  });
});
