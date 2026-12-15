import { CONNECTION_ROLES } from "@quartetto/core/pure/connection";
import { SLUG_RE } from "@quartetto/core/pure/ids";
import { Hono } from "hono";
import { z } from "zod";
import { inviteDevice, listDevices, redeemDevice, revokeDevice } from "../connection-keys.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError } from "../errors.js";
import { runnerHosts } from "../runner-hosts.js";

const invitation = z
  .object({ role: z.enum(CONNECTION_ROLES), device: z.string().regex(SLUG_RE) })
  .strict();

export function invitationRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/connections/redeem", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(
      await redeemDevice(c.env, c.req.header("Authorization"), new URL(c.req.url).origin),
    );
  });
  return app;
}

export function connectionRoutes() {
  const app = new Hono<{ Bindings: Env; Variables: HubVariables }>();
  app.use("/connections/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (c.req.path !== "/v1/connections/self" && c.get("principal")?.kind !== "hub_token")
      throw new ApiError("forbidden", "端末の鍵の管理には Hub の管理用トークンが必要です");
    return next();
  });
  app.get("/connections/self", (c) => {
    const user = c.get("principal");
    const hosts = runnerHosts(c.env);
    if (user.kind === "connection_key")
      return c.json({
        role: user.role,
        id: user.id,
        device: user.device,
        runner_host:
          user.role === "runner" && hosts.includes(user.device) ? user.device : undefined,
      });
    if (user.kind === "relay_token")
      return c.json({
        role: "relay",
        device: user.host,
        legacy: true,
        runner_host: hosts.includes(user.host) ? user.host : undefined,
      });
    if (user.kind === "request_token") return c.json({ role: "request", legacy: true });
    if (user.kind === "hub_token")
      return c.json({
        role: "hub",
        admin: true,
        runner_host: hosts[0],
        ...(hosts.length > 1 ? { runner_hosts: hosts } : {}),
      });
    throw new ApiError("forbidden", "接続用の鍵ではありません");
  });
  app.get("/connections/keys", async (c) => c.json({ items: await listDevices(c.env.DB) }));
  app.post("/connections/invite", async (c) => {
    const { role, device } = invitation.parse(await c.req.json().catch(() => null));
    return c.json(await inviteDevice(c.env, role, device), 201);
  });
  app.post("/connections/keys/:id/revoke", async (c) =>
    c.json(await revokeDevice(c.env, c.req.param("id"))),
  );
  return app;
}
