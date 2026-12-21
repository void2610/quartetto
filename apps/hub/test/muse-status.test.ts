import { expect, it } from "vitest";
import { museStatusOf } from "../src/muse-status.js";

const now = Date.parse("2026-12-22T00:00:00.000Z");
const usage = (measured_at: string) => JSON.stringify({ windows: [], level: "ok", measured_at });
const row = (fields: Partial<Parameters<typeof museStatusOf>[0] & object>) => ({
  usage: null,
  usage_failed_at: null,
  usage_failure: null,
  paused_until: null,
  ...fields,
});

it("最後の取得の後にログインを求められていれば、サインイン切れでアプリは応答している", () => {
  expect(
    museStatusOf(
      row({
        usage: usage("2026-12-21T23:00:00.000Z"),
        usage_failed_at: "2026-12-21T23:40:00.000Z",
        usage_failure: "unauthenticated",
      }),
      now,
    ),
  ).toMatchObject({
    sign_in: "signed_out",
    app: "responding",
    last_failure: { reason: "unauthenticated", since: "2026-12-21T23:40:00.000Z" },
  });
});

it("画面が開けず時間切れになっていれば、アプリが応答していない", () => {
  expect(
    museStatusOf(
      row({ usage_failed_at: "2026-12-21T23:40:00.000Z", usage_failure: "timeout" }),
      now,
    ),
  ).toMatchObject({ sign_in: "unknown", app: "not_responding" });
});

it("取得が古ければ状態を断定しない", () => {
  expect(museStatusOf(row({ usage: usage("2026-12-21T20:00:00.000Z") }), now)).toMatchObject({
    sign_in: "unknown",
    app: "unknown",
    last_failure: null,
  });
  expect(museStatusOf(null, now)).toMatchObject({ sign_in: "unknown", usage: null });
});
