import type { ConnectionKeyInfo } from "@quartetto/core/pure/connection";
import { fireEvent, render } from "@testing-library/react";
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

it("鍵の一覧を読み込み、時刻が進むと招待の期限を更新する", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const fetcher = vi.fn().mockImplementation(async () => Response.json([ticket]));
  vi.stubGlobal("fetch", fetcher);
  const { getByRole, findByText, getByText, rerender } = render(<ConnectionKeys now={now} />);
  await findByText("招待中");
  expect(fetcher).toHaveBeenCalledWith(
    "/api/connections",
    expect.objectContaining({ cache: "no-store" }),
  );
  rerender(<ConnectionKeys now={new Date(ticket.invitation_expires_at)} />);
  expect(getByText("期限切れ")).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(1);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  fireEvent.click(getByRole("button", { name: /キー ID をコピー/ }));
  expect(writeText).toHaveBeenCalledWith(ticket.id);
});

it("読み込めなかったときは、その場で読み直せる", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json([]));
  vi.stubGlobal("fetch", fetcher);
  const { getByRole, findByRole, findByText } = render(<ConnectionKeys now={now} />);
  await findByRole("alert");
  fireEvent.click(getByRole("button", { name: "再読み込み" }));
  await findByText("マシンごとに発行したキーはありません");
});
