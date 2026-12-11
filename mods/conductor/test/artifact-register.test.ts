import { describe, expect, it } from "vitest";
import {
  checkPublishedArtifactsRegistered,
  isArtifactPublishCall,
  notePublishedArtifacts,
  takePublishedArtifacts,
} from "../src/artifact-register.js";
import type { HubFetch } from "../src/caps.js";
import { state } from "../src/state.js";

function fakeFetch(registered: string[]) {
  const urls: string[] = [];
  const fetch = (async (url: string) => {
    urls.push(url);
    const prefix = new URL(url).searchParams.get("ref_prefix") ?? "";
    const items = registered.filter((r) => r.startsWith(prefix)).map((ref) => ({ ref }));
    return { ok: true, status: 200, headers: {}, text: JSON.stringify({ items }) };
  }) as unknown as HubFetch;
  return { fetch, urls };
}

describe("publish した Artifact の成果物への登録", () => {
  it("publish の呼び出しを見分ける", () => {
    expect(isArtifactPublishCall("Artifact", { action: "publish" })).toBe(true);
    expect(isArtifactPublishCall("Artifact", { action: "read" })).toBe(false);
    expect(isArtifactPublishCall("mcp__claude-artifacts__publish_files", {})).toBe(true);
    expect(isArtifactPublishCall("mcp__claude-artifacts__read_artifact", {})).toBe(false);
  });

  it("結果の URL を控え、Hub に無いものだけを要対応として積む", async () => {
    takePublishedArtifacts();
    state.wakeQueue.items = [];
    notePublishedArtifacts(
      "Published ~/Documents/claude-artifacts/a.html at https://claude.ai/artifact/2StZ9acNcHp5S2UY6g5DYu (Version 3)",
    );
    notePublishedArtifacts({ url: "https://claude.ai/artifact/BEArRQ2Poec1u8UTxXoh5F" });
    const published = takePublishedArtifacts();
    expect(published.map((p) => p.slug)).toEqual([
      "2StZ9acNcHp5S2UY6g5DYu",
      "BEArRQ2Poec1u8UTxXoh5F",
    ]);
    const { fetch, urls } = fakeFetch([
      "https://claude.ai/artifact/BEArRQ2Poec1u8UTxXoh5F#clip-178",
    ]);
    const missing = await checkPublishedArtifactsRegistered(
      { fetch },
      "https://hub.example",
      published,
      1,
    );
    expect(missing).toEqual(["https://claude.ai/artifact/2StZ9acNcHp5S2UY6g5DYu"]);
    expect(urls.every((u) => u.includes("kind=doc"))).toBe(true);
    const item = state.wakeQueue.items.find(
      (i) => i.ref === "artifact-register:2StZ9acNcHp5S2UY6g5DYu",
    );
    expect(item?.category).toBe("attention");
    expect(takePublishedArtifacts()).toEqual([]);
  });

  it("publish の無いターンは Hub を引かない", async () => {
    const { fetch, urls } = fakeFetch([]);
    expect(await checkPublishedArtifactsRegistered({ fetch }, "https://hub.example", [])).toEqual(
      [],
    );
    expect(urls).toHaveLength(0);
  });
});
