// Worker の入口。workerd は名前付き export をハンドラや Durable Object とみなすため、
// ここでは default (fetch + scheduled ハンドラ) と RelayHub だけを公開する。本体は app.ts。
import { app } from "./app.js";
import { handleDreamingScheduled } from "./dreaming.js";
import { handleScheduled } from "./routes/github.js";

export { RelayHub } from "./relay.js";
export { ConsoleInbox } from "./console-inbox.js";
export { MediaStore } from "./media-store.js";
export { ConsoleApi } from "./console-api.js";
const scheduled = async (
  event: unknown,
  env: never,
  ctx: { waitUntil: (p: Promise<unknown>) => void },
): Promise<void> => {
  await handleScheduled(event, env as never, ctx);
  ctx.waitUntil(handleDreamingScheduled(env as never));
};
export default { fetch: app.fetch, scheduled };
