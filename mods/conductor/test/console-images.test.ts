import { describe, expect, it } from "vitest";
import type { HubFetch, ProcessRun } from "../src/caps.js";
import {
  clearViewedImagesForConsole,
  extractImageMarkers,
  forgetViewedImagesForConsole,
  loadImages,
  makeImageLoader,
  noteViewedImageForConsole,
} from "../src/console-images.js";
import { recordTurnComplete, recordTurnStepReply } from "../src/console-sync.js";
import { state } from "../src/state.js";
import { runHubTool } from "../src/tools.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

function fakeFetch(handler: (url: string, body: Record<string, unknown>) => unknown) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string, init?: { body?: string }) => {
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url, body });
    return jsonResponse(201, handler(url, body));
  }) as unknown as HubFetch;
  return { fetch, calls };
}

const tinyPngProcessRun = (async (argv: readonly string[]) => {
  if (argv[0] === "python3") {
    return {
      stdout: JSON.stringify({ mime: "image/png", data_base64: "AQIDBAU=" }),
      stderr: "",
      exitCode: 0,
    };
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}) as unknown as ProcessRun;

describe("画像の印 (Conductor からの画像)", () => {
  it("[qt-image: /abs/path] と Markdown の絶対パスを取り除いてパスを返す", () => {
    const out = extractImageMarkers(
      "説明です\n[qt-image: /tmp/shot.png]\n続き\n![拡大](/tmp/big.jpg)\n![web](https://example.com/x.png)",
    );
    expect(out.paths).toEqual(["/tmp/shot.png", "/tmp/big.jpg"]);
    expect(out.text).toContain("説明です");
    expect(out.text).toContain("https://example.com/x.png");
    expect(out.text).not.toContain("/tmp/shot.png");
  });
  it("印が無ければ本文はそのまま", () => {
    expect(extractImageMarkers("普通の返事")).toEqual({ text: "普通の返事", paths: [] });
  });
  it("相対パスと対応外の形式は読まず、失敗しても添付なしで進む", async () => {
    const loaded = await loadImages(["./rel.png", "/tmp/x.gif"], async (p) => {
      throw new Error(`読めません: ${p}`);
    });
    expect(loaded.attachments).toEqual([]);
    expect(loaded.warnings).toHaveLength(2);
    await expect(makeImageLoader(tinyPngProcessRun)("/tmp/x.gif")).rejects.toThrow();
    await expect(makeImageLoader(tinyPngProcessRun)("rel.png")).rejects.toThrow();
    await expect(makeImageLoader(tinyPngProcessRun)("/tmp/x.png")).resolves.toEqual({
      mime: "image/png",
      data_base64: "AQIDBAU=",
    });
  });
});

describe("道具からの画像", () => {
  it("qt_agenda_add は image_paths を読んで attachments として Hub へ送り、image_paths は送らない", async () => {
    const { fetch, calls } = fakeFetch(() => ({ id: "agd_0123456789abcdef" }));
    const out = await runHubTool(
      fetch,
      "https://hub.example",
      "qt_agenda_add",
      {
        kind: "question_to_human",
        content: "この説明欄で合っていますか",
        options: ["合っている", "違う"],
        image_paths: ["/tmp/shot.png"],
      },
      "tu_img",
      tinyPngProcessRun,
    );
    expect(out).toEqual({ id: "agd_0123456789abcdef" });
    const body = calls[0]?.body as { attachments?: unknown; image_paths?: unknown };
    expect(body.attachments).toEqual([{ mime: "image/png", data_base64: "AQIDBAU=" }]);
    expect(body.image_paths).toBeUndefined();
  });
  it("qt_console_reply は返事に画像を付けて finalized で送る", async () => {
    const { fetch, calls } = fakeFetch(() => ({ id: "cor_0123456789abcdef" }));
    await runHubTool(
      fetch,
      "https://hub.example",
      "qt_console_reply",
      { text: "画面はこれです", image_paths: ["/tmp/shot.png"] },
      "tu_reply",
      tinyPngProcessRun,
    );
    expect(calls[0]?.url).toContain("/v1/conductor/session/output");
    expect(calls[0]?.body).toMatchObject({
      text: "画面はこれです",
      finalized: true,
      attachments: [{ mime: "image/png", data_base64: "AQIDBAU=" }],
    });
  });
  it("qt_console_reply は本文の [qt-image] の印を画像にして本文から除く", async () => {
    const { fetch, calls } = fakeFetch(() => ({ id: "cor_0123456789abcdef" }));
    await runHubTool(
      fetch,
      "https://hub.example",
      "qt_console_reply",
      { text: "画面はこれです\n[qt-image: /tmp/shot.png]" },
      "tu_mark",
      tinyPngProcessRun,
    );
    const body = calls[0]?.body as { text: string; attachments?: unknown };
    expect(body.text).toBe("画面はこれです");
    expect(body.attachments).toEqual([{ mime: "image/png", data_base64: "AQIDBAU=" }]);
  });
  it("読めない画像でも agenda は作り、image_warnings で知らせる", async () => {
    const { fetch, calls } = fakeFetch(() => ({ id: "agd_0123456789abcdef" }));
    const failing = (async () => ({
      stdout: "",
      stderr: "no",
      exitCode: 1,
    })) as unknown as ProcessRun;
    const out = (await runHubTool(
      fetch,
      "https://hub.example",
      "qt_agenda_add",
      { kind: "followup", content: "あとで", image_paths: ["/tmp/missing.png"] },
      "tu_warn",
      failing,
    )) as { image_warnings?: string[] };
    expect(out.image_warnings).toHaveLength(1);
    expect((calls[0]?.body as { attachments?: unknown }).attachments).toBeUndefined();
  });
});

describe("返事の印の同期", () => {
  it("turn.complete の返事は印を除いて attachments 付きで記録される", async () => {
    state.pendingConsoleReplyTo = null;
    const { fetch, calls } = fakeFetch((url) => {
      if (url.includes("/finalize")) return { finalized: false };
      return {};
    });
    const done = await recordTurnComplete(
      fetch,
      "https://hub.example",
      { answer: "画面はこれです\n[qt-image: /tmp/shot.png]", turnId: "turn-marker-1" },
      tinyPngProcessRun,
    );
    expect(done).toBe(true);
    const replyCall = calls.find(
      (c) => c.url.includes("/v1/conductor/session/output") && !c.url.includes("finalize"),
    );
    expect(replyCall?.body.text).toBe("画面はこれです");
    expect(replyCall?.body.attachments).toEqual([{ mime: "image/png", data_base64: "AQIDBAU=" }]);
  });
});

describe("Conductor が開いた画像を返事に付ける", () => {
  const replyPosts = (calls: { url: string; body: Record<string, unknown> }[]) =>
    calls.filter(
      (c) => c.url.includes("/v1/conductor/session/output") && !c.url.includes("finalize"),
    );
  const loadedPaths: string[] = [];
  const recordingRun = (async (argv: readonly string[]) => {
    loadedPaths.push(String(argv[3]));
    return {
      stdout: JSON.stringify({ mime: "image/jpeg", data_base64: "AQIDBAU=" }),
      stderr: "",
      exitCode: 0,
    };
  }) as unknown as ProcessRun;

  it("Read で開いた画像は、次の文のある step の返事に付き、同じ画像は二重に付かない", async () => {
    clearViewedImagesForConsole();
    loadedPaths.length = 0;
    noteViewedImageForConsole("/tmp/sp/fire_hip.jpg");
    noteViewedImageForConsole("/tmp/sp/fire_hip.jpg");
    noteViewedImageForConsole("/tmp/sp/curve.png");
    const { fetch, calls } = fakeFetch(() => ({}));
    await recordTurnStepReply(
      fetch,
      "https://hub.example",
      { text: "帯を見ました", turnId: "turn-v1" },
      recordingRun,
    );
    await recordTurnStepReply(
      fetch,
      "https://hub.example",
      { text: "続けます", turnId: "turn-v1" },
      recordingRun,
    );
    const posts = replyPosts(calls);
    expect(posts[0]?.body.attachments).toHaveLength(2);
    expect(loadedPaths).toEqual(["/tmp/sp/fire_hip.jpg", "/tmp/sp/curve.png"]);
    expect(posts[1]?.body.attachments).toBeUndefined();
  });

  it("Muse の診断・設定の画像と、画像でないファイルは付けない", async () => {
    clearViewedImagesForConsole();
    loadedPaths.length = 0;
    noteViewedImageForConsole("/Users/x/.local/share/qt-muse/diagnostics/a-cancel.png");
    noteViewedImageForConsole("/Users/x/.config/quartetto/shot.png");
    noteViewedImageForConsole("/tmp/sp/notes.md");
    noteViewedImageForConsole("relative.png");
    const { fetch, calls } = fakeFetch(() => ({}));
    await recordTurnStepReply(
      fetch,
      "https://hub.example",
      { text: "見ました", turnId: "turn-v2" },
      recordingRun,
    );
    expect(replyPosts(calls)[0]?.body.attachments).toBeUndefined();
    expect(loadedPaths).toEqual([]);
  });

  it("qt_console_reply で付けた画像は外し、印で付けた画像は重ねない", async () => {
    clearViewedImagesForConsole();
    loadedPaths.length = 0;
    noteViewedImageForConsole("/tmp/sp/a.jpg");
    noteViewedImageForConsole("/tmp/sp/b.jpg");
    noteViewedImageForConsole("/tmp/sp/c.jpg");
    forgetViewedImagesForConsole(["/tmp/sp/a.jpg"]);
    const { fetch, calls } = fakeFetch(() => ({}));
    await recordTurnStepReply(
      fetch,
      "https://hub.example",
      { text: "比べます\n[qt-image: /tmp/sp/b.jpg]", turnId: "turn-v3" },
      recordingRun,
    );
    expect(loadedPaths).toEqual(["/tmp/sp/b.jpg", "/tmp/sp/c.jpg"]);
    expect(replyPosts(calls)[0]?.body.attachments).toHaveLength(2);
  });

  it("1 件の返事は 4 枚までで、残りは次の返事に回り、ターンの終わりで持ち越さない", async () => {
    clearViewedImagesForConsole();
    loadedPaths.length = 0;
    for (const n of [1, 2, 3, 4, 5]) noteViewedImageForConsole(`/tmp/sp/${n}.png`);
    const { fetch, calls } = fakeFetch((url) =>
      url.includes("/finalize") ? { finalized: true } : {},
    );
    await recordTurnStepReply(
      fetch,
      "https://hub.example",
      { text: "一つ目", turnId: "turn-v4" },
      recordingRun,
    );
    expect(replyPosts(calls)[0]?.body.attachments).toHaveLength(4);
    noteViewedImageForConsole("/tmp/sp/6.png");
    await recordTurnComplete(
      fetch,
      "https://hub.example",
      { answer: "終わり", turnId: "turn-v4" },
      recordingRun,
    );
    await recordTurnStepReply(
      fetch,
      "https://hub.example",
      { text: "次のターン", turnId: "turn-v5" },
      recordingRun,
    );
    expect(replyPosts(calls).at(-1)?.body.attachments).toBeUndefined();
  });
});
