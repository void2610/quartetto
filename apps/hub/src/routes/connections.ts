import { CONNECTION_ROLES } from "@quartetto/core/pure/connection";
import { SLUG_RE } from "@quartetto/core/pure/ids";
import { Hono } from "hono";
import { z } from "zod";
import { inviteDevice, listDevices, redeemDevice, revokeDevice } from "../connection-keys.js";
import type { Env, HubVariables } from "../env.js";
import { ApiError } from "../errors.js";
import { changeRunner, confirmRunner, runnerDevices, runnerPlan } from "../runner-devices.js";
import { authorizedRunners, runnerKeyMatches } from "../runner-hosts.js";
import { inviteRunner, registerRunner, runnerBundle } from "../runner-invitations.js";

const invitation = z
  .object({ role: z.enum(CONNECTION_ROLES), device: z.string().regex(SLUG_RE) })
  .strict();

export function invitationRoutes() {
  const app = new Hono<{ Bindings: Env }>();
  app.post("/connections/installer", async (c) => {
    c.header("Cache-Control", "no-store");
    const token = c.req.header("Authorization")?.match(/^Bearer ([a-z0-9_]+)$/)?.[1] ?? "";
    return c.json(await runnerBundle(c.env, token));
  });
  app.post("/connections/enroll", async (c) => {
    c.header("Cache-Control", "no-store");
    const token = c.req.header("Authorization")?.match(/^Bearer ([0-9a-f]{32})$/)?.[1] ?? "";
    return c.json(await registerRunner(c.env, token, await c.req.json().catch(() => null)), 201);
  });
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
    const principal = c.get("principal");
    if (
      c.req.path === "/v1/connections/runner" &&
      principal.kind === "connection_key" &&
      principal.role === "runner"
    ) {
      if (c.req.method === "GET") return c.json(await runnerPlan(c.env, principal));
      if (c.req.method === "POST")
        return c.json(await confirmRunner(c.env, principal, await c.req.json().catch(() => null)));
    }
    if (c.req.path !== "/v1/connections/self" && c.get("principal")?.kind !== "hub_token")
      throw new ApiError("forbidden", "端末の鍵の管理には Hub の管理用トークンが必要です");
    return next();
  });
  app.post("/connections/runner-invite", async (c) => {
    const { host } = z
      .object({ host: z.string() })
      .strict()
      .parse(await c.req.json().catch(() => null));
    return c.json(await inviteRunner(c.env, host), 201);
  });
  app.get("/connections/runners", async (c) => c.json(await runnerDevices(c.env)));
  app.post("/connections/runners", async (c) =>
    c.json(await changeRunner(c.env, await c.req.json().catch(() => null))),
  );
  app.get("/connections/self", async (c) => {
    const user = c.get("principal");
    if (user.kind === "connection_key")
      return c.json({
        role: user.role,
        id: user.id,
        device: user.device,
        runner_host:
          user.role === "runner" && (await runnerKeyMatches(c.env, user.device, user.id, true))
            ? user.device
            : undefined,
      });
    if (user.kind === "relay_token")
      return c.json({
        role: "relay",
        device: user.host,
        legacy: true,
        runner_host: (await runnerKeyMatches(c.env, user.host, null)) ? user.host : undefined,
      });
    if (user.kind === "request_token") return c.json({ role: "request", legacy: true });
    const hosts = await authorizedRunners(c.env);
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
