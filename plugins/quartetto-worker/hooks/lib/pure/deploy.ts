// デプロイの面 (hub / console) と、その面を変えるパスの対応。ここ1か所だけに置く。
// コミットがどの面を変えたかは git を持つ側 (mod) がパスから決めて Hub に渡し、
// Hub は git を持たないのでこの表で判定し直さない

export type DeploySurface = "hub" | "console";

export interface DeploySurfaceDef {
  name: DeploySurface;
  label: string;
  /** このフォルダの下が変われば、その面の出し直しが要る */
  paths: readonly string[];
  /** デプロイのコマンドに含まれる印 (package.json の deploy:hub / deploy:console) */
  commandRe: RegExp;
}

export const DEPLOY_SURFACES: readonly DeploySurfaceDef[] = [
  { name: "hub", label: "Hub", paths: ["apps/hub", "packages/core"], commandRe: /\bdeploy:hub\b/ },
  {
    name: "console",
    label: "Console",
    paths: ["apps/console", "packages/core"],
    commandRe: /\bdeploy:console\b/,
  },
];

export const DEPLOY_SURFACE_NAMES: readonly DeploySurface[] = DEPLOY_SURFACES.map((s) => s.name);

export function isDeploySurface(v: unknown): v is DeploySurface {
  return v === "hub" || v === "console";
}

export function deploySurfaceLabel(name: string): string {
  return DEPLOY_SURFACES.find((s) => s.name === name)?.label ?? name;
}

/** 変わったファイルのパスから、出し直しが要る面を決める。mods/・docs/ は面に含めない */
export function surfacesForPaths(paths: readonly string[]): DeploySurface[] {
  return DEPLOY_SURFACES.filter((s) =>
    paths.some((p) => s.paths.some((prefix) => p === prefix || p.startsWith(`${prefix}/`))),
  ).map((s) => s.name);
}
