import type { ConnectionKeyInfo } from "@quartetto/core/pure/connection";
import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionKeys } from "../src/connection-keys.js";

const now = new Date("2026-12-12T00:05:00Z");
const ticket: ConnectionKeyInfo = {
  id: "dev_0123456789abcdef",
  device: "mac-a",
  role: "runner",
  created_at: "2026-12-12T00:00:00Z",
  invitation_expires_at: "2026-12-12T00:15:00Z",
  revoked_at: null,
  redeemed_at: null,
};
afterEach(() => vi.unstubAllGlobals());

it("一覧を開いた時だけ読み込み、時刻が進むと招待の期限を更新する", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetcher = vi.fn().mockImplementation(async () => Response.json([ticket]));
  vi.stubGlobal("fetch", fetcher);
  const { getByRole, findByText, getByText, rerender } = render(<ConnectionKeys now={now} />);
  const button = getByRole("button", { name: "接続用の鍵" });
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(button);
  await findByText("招待中");
  expect(fetcher).toHaveBeenCalledWith(
    "/api/connections",
    expect.objectContaining({ cache: "no-store" }),
  );
  rerender(<ConnectionKeys now={new Date(ticket.invitation_expires_at)} />);
  expect(getByText("期限切れ")).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  fireEvent.click(getByRole("button", { name: /鍵 ID をコピー/ }));
  expect(writeText).toHaveBeenCalledWith(ticket.id);
  fireEvent.click(button);
  fetcher.mockResolvedValueOnce(Response.json([{ ...ticket, redeemed_at: now.toISOString() }]));
  fireEvent.click(button);
  await findByText("有効");
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("閉じた一覧の応答は捨て、失敗した場合は再読込できる", async () => {
  let resolve!: (response: Response) => void;
  const fetcher = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", fetcher);
  const { getByRole, findByRole, findByText, queryByText } = render(<ConnectionKeys now={now} />);
  const button = getByRole("button", { name: "接続用の鍵" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(fetcher.mock.calls[0]?.[1].signal.aborted).toBe(true);
  fireEvent.click(button);
  await findByRole("alert");
  fireEvent.click(getByRole("button", { name: "再読み込み" }));
  await findByText("端末ごとに発行した鍵はありません");
  await act(async () => resolve(Response.json([ticket])));
  expect(queryByText("mac-a")).toBeNull();
});
