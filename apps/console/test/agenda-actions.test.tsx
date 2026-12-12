import type { ConsoleAgendaListItem } from "@quartetto/core/pure/console";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AgendaView } from "../src/agenda.js";

const now = new Date("2026-12-13T00:00:00.000Z");
const item: ConsoleAgendaListItem = {
  id: "agd_a",
  kind: "followup",
  content: "リリースを確認",
  ref: null,
  ref_title: null,
  ref_text: null,
  ref_message_id: null,
  created_at: now.toISOString(),
  updated_at: now.toISOString(),
  status: "open",
  due_at: now.toISOString(),
  resolved_at: null,
};
const version = { id: item.id, updated_at: item.updated_at };
function setup() {
  const load = vi.fn(async () => ({ items: [item], next_cursor: null }));
  const change = vi.fn(async () => {});
  const view = render(<AgendaView onLoad={load} openCount={1} now={now} onChange={change} />);
  const open = async () =>
    fireEvent.click(await view.findByRole("button", { name: "リリースを確認 の操作" }));
  return { ...view, load, change, open };
}

it("削除前に確認し、キャンセルでは変更せず、確定で一覧を取得し直す", async () => {
  const v = setup();
  await v.open();
  fireEvent.click(v.getByText("削除"));
  fireEvent.click(v.getByText("キャンセル"));
  expect(v.change).not.toHaveBeenCalled();
  await v.open();
  fireEvent.click(v.getByText("削除"));
  v.load.mockResolvedValueOnce({ items: [], next_cursor: null });
  fireEvent.click(v.getByText("削除する"));
  expect(v.change).toHaveBeenCalledWith({ ...version, action: "delete", status: "open" });
  await v.findByText("未完了の確認事項はありません");
});

it("日本時間を UTC に変換し、エラーのときは入力を保って再試行できる", async () => {
  const v = setup();
  await v.open();
  const field = v.getByLabelText("日時指定（日本時間）") as HTMLInputElement;
  fireEvent.change(field, { target: { value: "2099-02-03T08:15" } });
  v.change.mockRejectedValueOnce(new Error("更新に失敗しました"));
  fireEvent.click(v.getByText("設定"));
  await v.findByRole("alert");
  expect(field.value).toBe("2099-02-03T08:15");
  fireEvent.click(v.getByText("設定"));
  expect(v.change).toHaveBeenLastCalledWith({
    ...version,
    action: "remind",
    at: "2099-02-02T23:15:00.000Z",
  });
  await waitFor(() => expect(v.load).toHaveBeenCalledTimes(2));
});

it("未完了は今すぐの通知や解除が可能で、完了済みは削除だけを表示する", async () => {
  const v = setup();
  await v.open();
  fireEvent.click(v.getByText("今すぐ"));
  expect(v.change).toHaveBeenCalledWith({ ...version, action: "remind", at: "now" });
  await waitFor(() => expect(v.load).toHaveBeenCalledTimes(2));
  await v.open();
  fireEvent.click(v.getByText("期限を解除"));
  expect(v.change).toHaveBeenCalledWith({ ...version, action: "clear" });
  await waitFor(() => expect(v.load).toHaveBeenCalledTimes(3));
  fireEvent.click(v.getByRole("tab", { name: "完了" }));
  await v.open();
  expect(v.queryByText("今すぐ")).toBeNull();
  expect(v.getByText("削除")).toBeTruthy();
});

it("直近のリマインドを日単位や時間単位に切り上げない", async () => {
  const items = [-300000, 0, 600000].map((ms, i) => ({
    ...item,
    id: String(i),
    due_at: new Date(now.getTime() + ms).toISOString(),
  }));
  const v = render(<AgendaView now={now} onLoad={async () => ({ items, next_cursor: null })} />);
  await v.findByText("期限到来");
  const labels = Array.from(
    v.container.querySelectorAll(".agenda-chip-phone"),
    (c) => c.textContent,
  );
  expect(labels).toEqual(["5分超過", "期限到来", expect.stringContaining("あと10分")]);
});

it("操作は行の外に開き、Escape で閉じて元のボタンにフォーカスを戻す", async () => {
  const v = setup();
  await v.open();
  const menu = v.getByRole("dialog", { name: "リリースを確認 の操作" });
  expect(v.container.contains(menu)).toBe(false);
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() =>
    expect(document.activeElement).toBe(v.getByRole("button", { name: "リリースを確認 の操作" })),
  );
  expect(v.queryByRole("dialog")).toBeNull();
  expect(v.change).not.toHaveBeenCalled();
});

it("変更後の一覧を待つ間は開いている行やスクロール位置を保つ", async () => {
  const v = setup();
  const row = await v.findByRole("button", { name: /リリースを確認.*フォローアップ/ });
  fireEvent.click(row);
  await v.open();
  let complete!: () => void;
  v.load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = () => resolve({ items: [], next_cursor: null });
      }),
  );
  fireEvent.click(v.getByText("今すぐ"));
  await waitFor(() => expect(v.load).toHaveBeenCalledTimes(2));
  expect(row.isConnected).toBe(true);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(v.queryByLabelText("読み込み中")).toBeNull();
  complete();
  await v.findByText("未完了の確認事項はありません");
});
