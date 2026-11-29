import { describe, expect, it } from "vitest";
import {
  agendaCreateSchema,
  consoleCounts,
  consoleMessageCreateSchema,
  generateId,
  isStalled,
  isValidId,
  isWaitingOnHuman,
  parseAgendaOptions,
  validateAgendaOptions,
  validateConsoleMessageCreate,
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
