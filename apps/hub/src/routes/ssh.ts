// SSH 証明書の発行 (6.8, 6.13, H-08)。CA の秘密鍵は Workers のシークレット (12.1)。
import { relayHostOf } from "@quartetto/core";
import { Hono } from "hono";
import { z } from "zod";
import { addEvent, parseJson } from "../db/helpers.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError } from "../errors.js";
import { loadCaKey, parseOpenSshPublicKey, signUserCert, sshFingerprint } from "../ssh-keys.js";

const certRequestSchema = z.object({
  public_key: z.string().min(1),
  host: z.string().min(1),
});

const CERT_TTL_SECONDS = 3600; // 有効期限1時間 (6.8)
const RATE_LIMIT_PER_MINUTE = 5; // 発行は1分に5回まで (H-08)

export function sshRoutes(): Hono<{ Bindings: Env; Variables: HubVariables }> {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();

  app.post("/ssh/cert", async (c) => {
    if (!c.env.SSH_CA_PRIVATE_KEY) {
      throw new ApiError("ca_not_configured", "SSH_CA_PRIVATE_KEY が設定されていません");
    }
    const body = certRequestSchema.parse(await c.req.json().catch(() => null));
    const principal = c.get("principal");
    if (principal?.kind === "muse_key" && !principal.hosts.includes(body.host)) {
      throw new ApiError("forbidden", `この鍵では host ${body.host} の証明書を出せません`);
    }

    // host の executor の ssh_user を principal にする (6.8)。止めた executor も引く (止めるのは Worker の配り先から外すためで、その Mac へ設定を当てる道は残す)
    const executors = await c.env.DB.prepare(
      "SELECT config FROM executors ORDER BY enabled DESC",
    ).all<{
      config: string;
    }>();
    let sshUser: string | null = null;
    for (const row of executors.results) {
      const config = parseJson<Record<string, unknown>>(row.config, {});
      if (relayHostOf(config) === body.host && typeof config.ssh_user === "string") {
        sshUser = config.ssh_user;
        break;
      }
    }
    if (!sshUser) {
      throw new ApiError("not_found", `host ${body.host} の executor がありません`);
    }

    const windowStart = new Date(Date.now() - 60_000).toISOString();
    const recent = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE type = 'ssh.cert_issued' AND created_at > ?",
    )
      .bind(windowStart)
      .first<{ n: number }>();
    if ((recent?.n ?? 0) >= RATE_LIMIT_PER_MINUTE) {
      throw new ApiError("rate_limited", "証明書の発行が速すぎます。1分に5回までです");
    }

    let userKey: ReturnType<typeof parseOpenSshPublicKey>;
    try {
      userKey = parseOpenSshPublicKey(body.public_key);
    } catch {
      throw new ApiError("validation_failed", "public_key が ssh-ed25519 の公開鍵ではありません");
    }
    const ca = await loadCaKey(c.env.SSH_CA_PRIVATE_KEY).catch(() => null);
    if (!ca) {
      throw new ApiError("ca_not_configured", "SSH_CA_PRIVATE_KEY を読めませんでした");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const validAfter = nowSec - 300;
    const validBefore = nowSec + CERT_TTL_SECONDS;
    const fingerprint = await sshFingerprint(userKey.blob);
    // Key ID には発行時刻を含める (FIX-14)。lease やセッションは Hub 側のこの要求には
    // 含まれないため、時刻と乱数で発行を一意にする
    const keyIdSuffix = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const certificate = await signUserCert({
      caKey: ca.key,
      caPublicRaw: ca.publicRaw,
      userPublicRaw: userKey.raw,
      keyId: `quartetto-${body.host}-${new Date(nowSec * 1000).toISOString()}-${keyIdSuffix}`,
      principals: [sshUser],
      validAfter,
      validBefore,
    });
    const validBeforeIso = new Date(validBefore * 1000).toISOString();
    await addEvent(c.env.DB, {}, "ssh.cert_issued", {
      fingerprint,
      host: body.host,
      valid_before: validBeforeIso,
      ...(principal?.kind === "muse_key" ? { muse_key_id: principal.id } : {}),
    });
    c.header("Cache-Control", "no-store");
    return c.json({ certificate, valid_before: validBeforeIso });
  });

  return app;
}
