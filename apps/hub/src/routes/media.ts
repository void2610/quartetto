// Worker の録画・画像の置き場の入口。実体は MediaStore (Durable Object) に置く (docs/design/worker-recordings.md)。
import { generateId } from "@quartetto/core";
import { Hono } from "hono";
import type { Env } from "../env.js";
import { ApiError } from "../errors.js";

const MEDIA_ID = /^med_[0-9a-f]{16}$/;

export function mediaStub(env: Env): DurableObjectStub {
  if (!env.MEDIA_STORE) throw new ApiError("internal", "MEDIA_STORE is not configured");
  return env.MEDIA_STORE.getByName("media");
}

export function mediaRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // 本体は録画・画像のバイト列そのもの。題と task_id は URL の query で渡す
  app.post("/media", async (c) => {
    const id = generateId("media");
    const url = new URL(c.req.url);
    const target = new URL(`https://media/${id}`);
    for (const key of ["name", "task_id"]) {
      const v = url.searchParams.get(key);
      if (v) target.searchParams.set(key, v);
    }
    const res = await mediaStub(c.env).fetch(target.toString(), {
      method: "PUT",
      headers: { "Content-Type": c.req.header("Content-Type") ?? "" },
      body: c.req.raw.body,
    });
    return new Response(res.body, { status: res.status, headers: res.headers });
  });
  app.get("/media/:id", async (c) => {
    const id = c.req.param("id");
    if (!MEDIA_ID.test(id))
      throw new ApiError("validation_failed", "録画・画像の id の形が違います");
    const range = c.req.header("Range");
    return mediaStub(c.env).fetch(`https://media/${id}`, {
      headers: range ? { Range: range } : {},
    });
  });
  return app;
}
