type Config = Record<string, unknown> | null | undefined;
export type ProjectLocal = { host: string; path: string };

export function projectLocalsOf(config: Config): ProjectLocal[] {
  const raw = config?.local;
  return (Array.isArray(raw) ? raw : [raw]).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const { host, path } = item as Record<string, unknown>;
    if (typeof host !== "string" || !host || typeof path !== "string" || !path) return [];
    return [{ host, path: path.replace(/\/+$/, "") || "/" }];
  });
}

export function projectLocalOf(config: Config, host?: string | null): ProjectLocal | null {
  const locals = projectLocalsOf(config);
  return locals.find((local) => local.host === host) ?? locals[0] ?? null;
}

export function repoDirName(repo: string | null | undefined): string {
  if (!repo) throw new Error("project に repo がありません");
  const trimmed = repo.replace(/\/+$/, "").replace(/\.git$/, "");
  const name = trimmed.split(/[/:]/).pop() ?? "";
  if (!name || name === "." || name === "..")
    throw new Error(`repo からフォルダ名を決められません: ${repo}`);
  return name;
}

// 既存のシェル実行経路でも文字列の展開やパスの遡及が起きない範囲だけ受け取る。
export function workspacePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1024 || value !== value.trim()) return null;
  if (!/^(?:~)?\/[^/]/u.test(value) || /[\p{Cc}"'$`\\<>|;&!*?{}\[\]()]/u.test(value)) return null;
  const normalized = value.replace(/\/+$/, "");
  return normalized.split("/").some((part) => part === "." || part === "..") ? null : normalized;
}

export function workspaceOverride(config: Config, id: string) {
  const paths = config?.repo_paths;
  return paths && typeof paths === "object" && !Array.isArray(paths) && Object.hasOwn(paths, id)
    ? workspacePath((paths as Record<string, unknown>)[id])
    : null;
}

export function workspaceFor(
  host: { id: string; config: Config },
  project: { repo?: string | null; config: Config },
): string | null {
  const ssh = host.config?.ssh_host;
  const fixed = projectLocalOf(project.config, typeof ssh === "string" ? ssh : null);
  if (fixed && fixed.host !== ssh) return null;
  const path = workspaceOverride(project.config, host.id) ?? fixed?.path;
  if (path) return path;
  const root = host.config?.repo_root;
  if (!project.repo || typeof root !== "string" || !root) return null;
  try {
    return `${root.replace(/\/+$/, "")}/${repoDirName(project.repo)}`;
  } catch {
    return null;
  }
}
