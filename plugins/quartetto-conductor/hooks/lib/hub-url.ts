// Hub の URL (CM-02 / FIX-25)。userConfig は使わない。
// claude.ai とクラウドのセッションでは userConfig の値を入れる場所が文書化されておらず、
// 人間に設定作業をさせないため (R-34)、mod が既定値を持ち、環境変数だけで上書きできるようにする。
export const DEFAULT_HUB_URL = "https://quartetto-hub.void2610.workers.dev";

/** 環境変数 QT_HUB_URL の値から Hub の URL を決める。未設定・空・空白だけなら既定値 */
export function resolveHubUrl(envValue: string | null | undefined): string {
  const trimmed = (envValue ?? "").trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_HUB_URL;
}
