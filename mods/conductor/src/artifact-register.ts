// Conductor が publish した Artifact は、その場でタスクの成果物 (kind: doc) に登録する (CLAUDE.md)。人間は Console の流れではなくタスクの成果物から読み返すので、登録の無いまま終わったターンは次の起こしで直させる
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { enqueue } from "./wake-queue.js";

const PUBLISH_TOOL_RE = /^mcp__claude-artifacts__(publish_files|publish_version|edit_version)$/;
const ARTIFACT_URL_RE = /https:\/\/claude\.ai\/artifact\/([A-Za-z0-9]{16,24})\b/g;

const publishedThisTurn = new Map<string, string>();

export function isArtifactPublishCall(tool: string, input: Record<string, unknown>): boolean {
  return PUBLISH_TOOL_RE.test(tool) || (tool === "Artifact" && input.action === "publish");
}

/** publish の結果に出た Artifact の URL を、このターンに出したものとして控える */
export function notePublishedArtifacts(result: unknown): void {
  const text = typeof result === "string" ? result : JSON.stringify(result ?? "");
  for (const m of text.matchAll(ARTIFACT_URL_RE)) {
    const slug = m[1] as string;
    if (!publishedThisTurn.has(slug))
      publishedThisTurn.set(slug, `https://claude.ai/artifact/${slug}`);
  }
}

export function takePublishedArtifacts(): { slug: string; url: string }[] {
  const out = [...publishedThisTurn].map(([slug, url]) => ({ slug, url }));
  publishedThisTurn.clear();
  return out;
}

/** このターンに publish した Artifact のうち、Hub の成果物に無いものを要対応として起こしに積む */
export async function checkPublishedArtifactsRegistered(
  caps: Pick<Caps, "fetch">,
  hubUrl: string,
  published: { slug: string; url: string }[],
  now: number = Date.now(),
): Promise<string[]> {
  const missing: string[] = [];
  for (const p of published) {
    const out = (await hubGet(caps.fetch, hubUrl, "/v1/artifacts", {
      kind: "doc",
      ref_prefix: p.url,
      limit: "1",
    })) as { items?: unknown[] };
    if ((out.items ?? []).length > 0) continue;
    missing.push(p.url);
    enqueue(
      {
        kind: "conductor",
        ref: `artifact-register:${p.slug}`,
        action: "register",
        category: "attention",
        text: `publish した Artifact ${p.url} が Hub の成果物にありません。対応するタスクに qt_artifact_upsert（kind: doc、task_id 付き、data.title に題）で登録してください。タスクが無ければ作ってから登録し、どのタスクにも属さない常設の文書（設計の正典など）は task_id を付けずに登録します`,
        dedupe: `artifact-register:${p.slug}`,
      },
      now,
    );
  }
  return missing;
}
