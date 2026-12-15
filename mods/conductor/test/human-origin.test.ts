import { describe, expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import { humanMessageIdsOf, humanOriginRefusal } from "../src/human-origin.js";

const HUB = "https://hub.example";
const TASK = "tsk_0123456789abcdef";
const ASKED = "con_00000000000000aa";

const json = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function hubWith(task: Record<string, unknown>, messages: string[]): HubFetch {
  return (async (url: string) => {
    if (url.endsWith(`/v1/tasks/${TASK}`)) return json(200, { id: TASK, ...task });
    const m = /\/v1\/console\/messages\/(con_[0-9a-f]{16})$/.exec(url);
    if (m?.[1] && messages.includes(m[1])) return json(200, { id: m[1] });
    return json(404, { error: { code: "not_found", message: url } });
  }) as HubFetch;
}

describe("人間が頼んだ作業にだけ Worker を付ける (human-origin)", () => {
  it("quartetto の改善は人間の発言が無くても通す", async () => {
    expect(await humanOriginRefusal(hubWith({}, []), HUB, "quartetto", null)).toBeNull();
  });

  it("quartetto 以外は、タスクが無いか、人間の発言に結びつかなければ断る", async () => {
    expect(await humanOriginRefusal(hubWith({}, []), HUB, "ultrarealfps", null)).toContain(
      "人間が頼んだ作業",
    );
    const fromMemory = { notes: "記憶（mem_ea81720cd46a49ff）から Conductor が作った" };
    expect(
      await humanOriginRefusal(hubWith(fromMemory, [ASKED]), HUB, "my-unity-template", TASK),
    ).toContain("con_");
  });

  it("Hub に無い発言の id を書いても通さない", async () => {
    const fake = { notes: "人間の言葉（con_00000000000000ff）" };
    expect(await humanOriginRefusal(hubWith(fake, [ASKED]), HUB, "ultrarealfps", TASK)).not.toBe(
      null,
    );
  });

  it("notes・data.human_message_id・症状の出どころのどれかが Hub の発言なら通す", async () => {
    for (const task of [
      { notes: `人間の言葉（${ASKED}）：「直して」` },
      { data: { human_message_id: ASKED } },
      { symptoms: [{ message_id: ASKED }] },
    ]) {
      expect(
        await humanOriginRefusal(hubWith(task, [ASKED]), HUB, "ultrarealfps", TASK),
      ).toBeNull();
    }
  });

  it("発言の id を notes・data・症状から重ねずに集める", () => {
    expect(
      humanMessageIdsOf({
        notes: `${ASKED} と ${ASKED}`,
        data: { human_message_id: ASKED },
        symptoms: [{ message_id: "con_00000000000000bb" }],
      }),
    ).toEqual([ASKED, "con_00000000000000bb"]);
  });
});

it("Hub が返す起動判定を使い、終了済みや別プロジェクトは再割り当ての前に止める", async () => {
  const ok = hubWith({ project_id: "game", worker_start: { allowed: true } }, []);
  expect(await humanOriginRefusal(ok, HUB, "game", TASK)).toBeNull();
  await expect(humanOriginRefusal(ok, HUB, "other", TASK)).rejects.toMatchObject({
    code: "stale_base",
  });
  const ended = hubWith(
    {
      project_id: "quartetto",
      worker_start: { allowed: false, code: "stale_base", message: "終了済み" },
    },
    [],
  );
  await expect(humanOriginRefusal(ended, HUB, "quartetto", TASK)).rejects.toThrow("終了済み");
});
