import { expect, it } from "vitest";
import { museLaunchIssue } from "../src/muse-launch.js";

const notSent = (code: string) =>
  museLaunchIssue({
    kind: "muse",
    status: "failed",
    reason: `muse_not_sent:${code}`,
    result: { launch: "not_submitted", failure_code: code },
  });

it("送れなかった理由ごとに、待って送り直すか端末の対応が要るかを返す", () => {
  expect(notSent("new_side_chat")).toMatchObject({ next_action: "resend_later" });
  expect(notSent("profile_busy")).toMatchObject({ next_action: "resend_later" });
  expect(notSent("sign_in_required")).toMatchObject({ next_action: "host_action" });
  expect(notSent("browser_start")).toMatchObject({ next_action: "host_action" });
  expect(
    museLaunchIssue({ kind: "muse", status: "failed", reason: "unity_slots_full: 2/2" }),
  ).toMatchObject({ next_action: "other_host_or_wait" });
});

it("送れたか分からないときと送信後の照会の失敗は、再送させず待たせる", () => {
  expect(
    museLaunchIssue({ kind: "muse", status: "held", reason: "muse_delivery_unconfirmed" }),
  ).toMatchObject({ delivery_status: "unknown", next_action: "wait" });
  expect(
    museLaunchIssue({
      kind: "muse",
      status: "held",
      reason: "muse_empty_output",
      external_ref: { task_url: "https://muse.ai/thread/abc" },
    }),
  ).toMatchObject({ delivery_status: "confirmed", next_action: "wait" });
});
