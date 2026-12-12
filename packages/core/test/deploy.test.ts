import { describe, expect, it } from "vitest";
import { DEPLOY_SURFACES, surfacesForPaths } from "../src/pure/deploy.js";

describe("デプロイの面とパスの対応", () => {
  it("面は hub と console で、packages/core は両面に入る", () => {
    expect(DEPLOY_SURFACES.map((s) => [s.name, s.paths])).toEqual([
      ["hub", ["apps/hub", "packages/core"]],
      ["console", ["apps/console", "packages/core"]],
    ]);
  });

  it("変わったパスから出し直しが要る面を決める", () => {
    expect(surfacesForPaths(["apps/console/src/ui.tsx"])).toEqual(["console"]);
    expect(surfacesForPaths(["apps/hub/src/routes/tasks.ts"])).toEqual(["hub"]);
    expect(surfacesForPaths(["packages/core/src/pure/task-state.ts"])).toEqual(["hub", "console"]);
    expect(
      surfacesForPaths(["apps/console/src/ui.tsx", "apps/hub/src/console-service.ts"]),
    ).toEqual(["hub", "console"]);
  });

  it("mods/・docs/・tools/ の変更は面に含めない。似た名前のフォルダも含めない", () => {
    expect(
      surfacesForPaths([
        "mods/conductor/src/wake.ts",
        "docs/design/task-state.md",
        "tools/record-deployed/record.mjs",
        "apps/console-old/src/ui.tsx",
        "packages/core-extra/src/index.ts",
      ]),
    ).toEqual([]);
  });
});
