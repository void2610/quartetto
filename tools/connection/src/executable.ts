import { constants, accessSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

// GUI から起動した常駐プロセスの PATH はログインシェルより短い。
export function executableDirectories(env: NodeJS.ProcessEnv, home = env.HOME ?? homedir()) {
  const user = env.USER ?? "";
  const paths = [
    ...(env.PATH ?? "").split(delimiter),
    join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".nix-profile/bin"),
    user ? `/etc/profiles/per-user/${user}/bin` : "",
    "/run/current-system/sw/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(paths.filter(isAbsolute))];
}

export function isExecutable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  home?: string,
  check = isExecutable,
) {
  if (isAbsolute(name)) return check(name) ? name : undefined;
  return executableDirectories(env, home)
    .map((dir) => join(dir, name))
    .find(check);
}
