// Access の期限が切れると、edge が API へ 302 でログイン画面へ飛ばす。fetch が自動で追うと CORS で落ちて
// 画面が黙って止まるため、リダイレクトは追わず、検知したらページを読み直してログインへ戻す。

export class SessionExpiredError extends Error {}

const RELOAD_KEY = "qt-access-reload-at";
const RELOAD_GUARD_MS = 60_000;

export interface SessionDeps {
  fetchFn?: typeof fetch;
  reload?: () => void;
  now?: () => number;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** 期限切れの応答か。リダイレクトを追わない fetch ではログインへの 302 が opaqueredirect で返る */
export function isSessionExpired(res: Response): boolean {
  return res.type === "opaqueredirect" || res.status === 401 || res.status === 403;
}

/** 読み直しは 60 秒に1回まで。ログインが済まず戻ってきても無限に読み直さない */
function reloadOnce(deps: SessionDeps): void {
  const now = (deps.now ?? Date.now)();
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  try {
    const last = Number(storage?.getItem(RELOAD_KEY) ?? 0);
    if (now - last < RELOAD_GUARD_MS) return;
    storage?.setItem(RELOAD_KEY, String(now));
  } catch {
    // storage が使えなければ、ガード無しで読み直さない
    return;
  }
  (deps.reload ?? (() => location.reload()))();
}

export async function apiFetch(
  input: string,
  init?: RequestInit,
  deps: SessionDeps = {},
): Promise<Response> {
  const res = await (deps.fetchFn ?? fetch)(input, { ...init, redirect: "manual" });
  if (isSessionExpired(res)) {
    reloadOnce(deps);
    throw new SessionExpiredError("ログインの期限が切れました。ログインし直します");
  }
  return res;
}
