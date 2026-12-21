import type {
  ConsoleLeaseItem,
  ConsoleSnapshot,
  ConsoleTaskDetail,
} from "@quartetto/core/pure/console";
import type { InstructionInput, WorkerInstruction } from "@quartetto/core/pure/worker-instruction";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CtxMenuHost } from "../src/context-menu.js";
import { TaskDetailView } from "../src/task-detail.js";

const ts = "2026-01-01T00:00:00Z";
const task = {
  id: "tsk_task",
  project_id: "project",
  parent_id: null,
  title: "設定画面の配色",
  status: "in_progress",
  notes: "",
  data: {},
  created_at: ts,
  updated_at: ts,
};
const lease: ConsoleLeaseItem = {
  id: "lease",
  project_id: "project",
  task_id: task.id,
  agent_id: "codex",
  host_id: "host",
  status: "active",
  acquired_at: ts,
  updated_at: ts,
  latest_worker_status: "working",
  latest_worker_status_at: ts,
  activity_text: "配色を確認しています",
  last_activity_at: ts,
  external_ref: {},
  instruction_closed: false,
};
const detail: ConsoleTaskDetail = {
  task,
  leases: [lease],
  artifacts: [],
  events: [],
  instructions: [],
};
const snapshot = {
  projects: [],
  tasks: [task],
  leases: [lease],
  agenda: [],
  events: [],
  prs: [],
  agents: ["claude", "codex", "antigravity", "muse", "claude-api"].map((kind) => ({
    id: kind,
    kind,
    name: kind,
  })),
  providers: [{ id: "openrouter", name: "Claude API（OpenRouter）" }],
  hosts: [
    { id: "host", start: "relay" },
    { id: "cloud", start: "container" },
  ],
} as unknown as ConsoleSnapshot;

function result(input: InstructionInput): WorkerInstruction {
  return {
    ...input,
    state: "queued",
    timing: "after_turn",
    created_at: ts,
    updated_at: ts,
    detail: null,
  };
}

function setup(initial = detail) {
  const submit = vi.fn(async (input: InstructionInput) => result(input));
  const page = (value: ConsoleTaskDetail) => (
    <CtxMenuHost>
      <TaskDetailView
        detail={value}
        snapshot={snapshot}
        now={new Date(ts)}
        onSubmitInstruction={submit}
      />
    </CtxMenuHost>
  );
  const view = render(page(initial));
  const trigger = () =>
    view.container.querySelector<HTMLButtonElement>(".task-title-actions .nav-more");
  function open(name = "codex") {
    fireEvent.click(trigger() as HTMLButtonElement);
    const item =
      view.queryByRole("menuitem", { name: "担当に直接指示" }) ??
      view.getByRole("menuitem", { name: `${name} に直接指示` });
    fireEvent.click(item);
    return view.getByRole("textbox", { name: `${name} への指示を書く` }) as HTMLTextAreaElement;
  }
  return {
    ...view,
    submit,
    trigger,
    open,
    update: (value: ConsoleTaskDetail) => view.rerender(page(value)),
  };
}

it.each(Object.entries(WORKER_PROFILES))(
  "%s の今の作業と受け渡すタイミングを同じ操作で確認できる",
  (kind, profile) => {
    const agent_id = kind.startsWith("claude-") && kind !== "claude-api" ? "claude" : kind;
    const v = setup({
      ...detail,
      leases: [{ ...lease, agent_id, host_id: kind === "claude-cloud" ? "cloud" : "host" }],
    });
    expect(v.getByText(lease.activity_text ?? "")).toBeTruthy();
    expect(v.queryByRole("textbox")).toBeNull();
    expect(v.queryByRole("button", { name: /直接指示/ })).toBeNull();
    const field = v.open(agent_id);
    expect(document.activeElement).toBe(field);
    expect(
      v.getByText(profile.send === "midway" ? /作業中の会話に送ります/ : /今の応答が終わったら/),
    ).toBeTruthy();
    expect((v.getByRole("button", { name: "送信" }) as HTMLButtonElement).disabled).toBe(true);
  },
);

it("変換中は送らず、通信に失敗しても下書きと ID を保持する。再取得で履歴は重複しない", async () => {
  const v = setup();
  const field = v.open();
  const text = "スマホの表示も確認してください";
  fireEvent.change(field, { target: { value: `  ${text}  ` } });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true, isComposing: true });
  fireEvent.keyDown(field, { key: "Enter", metaKey: true, keyCode: 229 });
  fireEvent.keyDown(field, { key: "Enter", metaKey: true, shiftKey: true });
  expect(v.submit).not.toHaveBeenCalled();
  v.submit.mockRejectedValueOnce(new Error("通信エラー"));
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  await v.findByText("通信エラー");
  const sent = v.submit.mock.calls[0]?.[0] as InstructionInput;
  expect(sent).toEqual({
    request_id: expect.any(String),
    task_id: task.id,
    lease_id: lease.id,
    text,
  });
  expect(field.value.trim()).toBe(text);
  const retry = v.getByRole("button", { name: "送信" });
  fireEvent.click(retry);
  fireEvent.click(retry);
  await v.findByText(/の次のターン待ち/);
  expect(v.submit.mock.calls).toEqual([[sent], [sent]]);
  v.update({ ...detail, instructions: [{ ...result(sent), state: "delivered" }] });
  expect(v.queryByText(/の次のターン待ち/)).toBeNull();
  expect(v.getAllByText("codex に指示を送信")).toHaveLength(1);
  expect(v.open().value).toBe("");
  v.update({
    ...detail,
    instructions: [result({ ...sent, request_id: "another", text: "別の指示" })],
  });
  expect(v.queryByText(text)).toBeNull();
});

it("送信後に閉じる途中では本文を保ち、次に開くときは空にする", async () => {
  const motion = document.createElement("style");
  motion.textContent = `.instruction-dialog[data-state="open"] { animation-name: qt-sheet-up }
    .instruction-dialog[data-state="closed"] { animation-name: qt-sheet-down }`;
  document.head.appendChild(motion);
  try {
    const v = setup();
    const field = v.open();
    const dialog = v.getByRole("dialog");
    const text = "長い指示でも、閉じる途中で入力欄の高さを変えない";
    fireEvent.change(field, { target: { value: text } });
    fireEvent.click(v.getByRole("button", { name: "送信" }));
    await waitFor(() => expect(dialog.dataset.state).toBe("closed"));
    expect(document.body.contains(field)).toBe(true);
    expect(field.value).toBe(text);
    fireEvent(dialog, Object.assign(new Event("animationend"), { animationName: "qt-sheet-down" }));
    await waitFor(() => expect(document.body.contains(field)).toBe(false));
    expect(v.open().value).toBe("");
  } finally {
    motion.remove();
  }
});

it("指示と作業を経過に並べ、長文を開いたまま送信状態を更新できる", () => {
  const text = "確認事項\n1行目\n2行目\n最後の行";
  const item = result({ request_id: "1", lease_id: lease.id, task_id: task.id, text });
  const activity = {
    type: "worker.activity",
    lease_id: lease.id,
    task_id: task.id,
    seq: 1,
    payload: { text: lease.activity_text },
    created_at: "2026-01-01T00:01:00Z",
  };
  const current = { ...detail, events: [activity], instructions: [item] };
  const v = setup(current);
  const history = v.getByRole("region", { name: "経過" });
  expect(v.getAllByText(lease.activity_text ?? "")).toHaveLength(1);
  expect(history.querySelector("li")?.textContent).toContain(lease.activity_text);
  expect(history.querySelectorAll("li[data-instruction]")).toHaveLength(1);
  expect(history.textContent).not.toContain("最後の行");
  const unfold = v.getByRole("button", { name: "全文を見る", expanded: false });
  expect(unfold.querySelector("svg")).toBeTruthy();
  fireEvent.click(unfold);
  v.update({ ...current, instructions: [{ ...item, state: "delivered" }] });
  expect(history.querySelectorAll("li[data-instruction]")).toHaveLength(1);
  expect(history.textContent).toContain("最後の行");
  fireEvent.click(v.getByRole("button", { name: "閉じる", expanded: true }));
  expect(history.textContent).not.toContain("最後の行");
  expect(v.getByRole("region", { name: "担当" }).textContent).not.toContain("確認事項");
});

it("同じ提供先の担当を区別し、対象に選んだ作業へだけ送る", async () => {
  const v = setup({ ...detail, leases: [lease, { ...lease, id: "second" }] });
  const input = v.open("codex（2）");
  fireEvent.change(input, { target: { value: "確認" } });
  fireEvent.click(v.getByRole("button", { name: "送信" }));
  await v.findByText(/の次のターン待ち/);
  expect(v.getByText("codex（2） の次のターン待ち")).toBeTruthy();
  expect(v.submit).toHaveBeenCalledWith(expect.objectContaining({ lease_id: "second" }));
});

it("応答がなくても同じ指示が履歴に届いたら再送させない", async () => {
  const v = setup();
  const field = v.open();
  fireEvent.change(field, { target: { value: "追加の指示" } });
  v.submit.mockRejectedValueOnce(new Error("接続が切れました"));
  fireEvent.click(v.getByRole("button", { name: "送信" }));
  await v.findByRole("alert");
  const sent = v.submit.mock.calls[0]?.[0] as InstructionInput;
  v.update({ ...detail, instructions: [result(sent)] });
  await waitFor(() => expect(v.queryByRole("textbox")).toBeNull());
  expect(v.open().value).toBe("");
  expect(v.submit).toHaveBeenCalledTimes(1);
});

it("同じタスクで複数の担当がいても、選んだ提供先だけに送り、交代した担当に下書きを渡さない", async () => {
  const api = { ...lease, id: "second", agent_id: "claude-api", provider_id: "openrouter" };
  const v = setup({
    ...detail,
    leases: [lease, api, { ...lease, id: "other", task_id: "other", agent_id: "muse" }],
  });
  fireEvent.click(v.trigger() as HTMLButtonElement);
  expect(v.queryByRole("menuitem", { name: /muse/ })).toBeNull();
  fireEvent.click(v.getByRole("menuitem", { name: "codex に直接指示" }));
  fireEvent.change(v.getByRole("textbox"), { target: { value: "元の担当だけの指示" } });
  fireEvent.click(v.getByRole("button", { name: "やめる" }));
  const other = v.open("Claude API（OpenRouter）");
  expect(v.getAllByRole("textbox")).toHaveLength(1);
  expect(other.value).toBe("");
  expect(other.closest("form")?.querySelector(".pl-actions .pl-save")).toBeTruthy();
  fireEvent.change(other, { target: { value: "文字サイズも確認" } });
  fireEvent.keyDown(other, { key: "Enter", metaKey: true });
  await v.findByText(/の次のターン待ち/);
  expect(v.submit).toHaveBeenCalledWith(
    expect.objectContaining({ lease_id: api.id, text: "文字サイズも確認" }),
  );
  v.update({ ...detail, leases: [{ ...lease, id: "replacement" }] });
  expect(v.open().value).toBe("");
});

it("旧 CLI では次のターンに渡し、Esc で閉じたとき先ほどの担当と下書きを保つ", async () => {
  const v = setup({
    ...detail,
    leases: [{ ...lease, agent_id: "claude-api", external_ref: { run_dir: "/work" } }],
  });
  const field = v.open("claude-api");
  expect(v.getByText(/今の応答が終わったら/)).toBeTruthy();
  fireEvent.change(field, { target: { value: "元の指示" } });
  fireEvent.keyDown(field, { key: "Escape", isComposing: true });
  expect(document.activeElement).toBe(field);
  fireEvent.keyDown(field, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(v.trigger()));
  expect(v.queryByRole("textbox")).toBeNull();
  expect(v.open("claude-api").value).toBe("元の指示");
  fireEvent.click(v.getByRole("button", { name: "やめる" }));
  expect(v.submit).not.toHaveBeenCalled();
  expect(v.queryByRole("textbox")).toBeNull();
});

it("終了後の履歴は読める。受領が不明な場合は引き渡し済みと表示しない", () => {
  const item = result({ task_id: task.id, lease_id: lease.id, text: "追加", request_id: "A" });
  const v = setup({
    ...detail,
    task: { ...task, status: "done" },
    leases: [{ ...lease, status: "released" }],
    instructions: [
      { ...item, state: "unknown" },
      { ...item, request_id: "B", text: "過去の指示", state: "failed" },
    ],
  });
  fireEvent.click(v.trigger() as HTMLButtonElement);
  expect(v.queryByRole("menuitem", { name: /直接指示/ })).toBeNull();
  fireEvent.keyDown(v.getByRole("menu"), { key: "Escape" });
  const history = v.getByRole("region", { name: "経過" });
  expect(history.textContent).toContain("受領を確認できません");
  expect(history.textContent).toContain("指示を送れませんでした");
  expect(history.textContent).not.toContain("に指示を送信");
});

it("古い Hub、終了処理中、整理役、別タスクの成果物の担当に送れない", () => {
  const v = setup({ ...detail, instructions: undefined });
  for (const patch of [
    undefined,
    { instruction_closed: true },
    { external_ref: { organizer: true } },
    { task_id: "other" },
    { agent_id: "unknown" },
    { project_id: "other" },
  ]) {
    if (patch) v.update({ ...detail, leases: [{ ...lease, ...patch }] });
    fireEvent.click(v.trigger() as HTMLButtonElement);
    expect(v.queryByRole("menuitem", { name: /直接指示/ })).toBeNull();
    fireEvent.keyDown(v.getByRole("menu"), { key: "Escape" });
  }
});

it("担当欄から直接指示でき、閉じると同じボタンにフォーカスが戻る", async () => {
  const v = setup();
  const action = v.getByRole("button", { name: "codex に指示を送る" });
  fireEvent.click(action);
  const field = v.getByRole("textbox", { name: "codex への指示を書く" });
  expect(document.activeElement).toBe(field);
  fireEvent.keyDown(field, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(action));
  v.update({ ...detail, leases: [{ ...lease, instruction_closed: true }] });
  expect(v.queryByRole("button", { name: "codex に指示を送る" })).toBeNull();
});
