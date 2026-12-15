import {
  type GuardContext,
  type ToolCallLike,
  isMergeCall,
  isPrCreateCall,
  pushDeployDirs,
} from "@quartetto/core/pure/guards";
import { githubRepository } from "@quartetto/core/pure/operations";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { fetchMergeGrant } from "./merge-grant.js";
import { state } from "./state.js";
import { usageGuardContext } from "./usage.js";
import { runCiVerify } from "./verify-ci.js";

interface GuardRuntime {
  root: string | null;
  remote?: (path: string) => Promise<string | null>;
  verifyStarted?: Map<string, number>;
  lookupOnly?: boolean;
}

async function destinations(caps: Caps, call: ToolCallLike, runtime: GuardRuntime) {
  const repositories = new Map<string, string>();
  const nonQuartettoDirs = new Set<string>();
  const command = call.tool === "Bash" ? call.input.command : "";
  const dirs = typeof command === "string" && command ? pushDeployDirs(command) : [];
  let home = "";
  if (dirs.some((d) => d.startsWith("~"))) {
    const result = await caps.processRun(["printenv", "HOME"]).catch(() => null);
    if (result?.exitCode === 0) home = result.stdout.trim();
  }
  for (const dir of dirs) {
    let abs = dir;
    if (dir === "~" || dir.startsWith("~/")) abs = home ? home + dir.slice(1) : "";
    else if (!dir.startsWith("/")) abs = runtime.root ? `${runtime.root}/${dir}` : "";
    if (!abs.startsWith("/")) continue;
    try {
      const remote = runtime.remote
        ? await runtime.remote(abs)
        : (await caps.vcsDetect({ path: abs }))?.remote;
      const repo = remote && githubRepository(remote);
      if (!repo) continue;
      repositories.set(dir, repo);
      if (repo !== state.operations?.repository) nonQuartettoDirs.add(dir);
    } catch {
      // remote が不明な作業場所では運用リポジトリへの制限を外さない。
    }
  }
  return { repositories, nonQuartettoDirs };
}

async function branchPolicies(caps: Caps, hubUrl: string) {
  const result = (await hubGet(caps.fetch, hubUrl, "/v1/conductor/branch-policies").catch(
    () => null,
  )) as { policies?: GuardContext["projectPolicies"] } | null;
  return result?.policies ?? null;
}

export async function runtimeGuardContext(
  caps: Caps,
  hubUrl: string,
  call: ToolCallLike,
  runtime: GuardRuntime,
): Promise<GuardContext> {
  const repository = state.operations?.repository;
  const [targets, usage, mergeGrant, projectPolicies] = await Promise.all([
    destinations(caps, call, runtime),
    usageGuardContext(caps, hubUrl, call),
    isMergeCall(call) ? fetchMergeGrant(caps.fetch, hubUrl) : null,
    isPrCreateCall(call) ? branchPolicies(caps, hubUrl) : undefined,
  ]);
  return {
    operationRepository: repository,
    sessionRoot: runtime.root,
    projectPolicies,
    mergeGrant,
    ...targets,
    ...usage,
    runVerify: (rev) =>
      runCiVerify({
        run: caps.processRun,
        fetch: caps.fetch,
        hubUrl,
        cwd: runtime.root ?? undefined,
        started: runtime.verifyStarted,
        rev,
        repository,
        lookupOnly: runtime.lookupOnly,
      }),
  };
}
