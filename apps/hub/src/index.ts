// Worker の入口。workerd は名前付き export をハンドラや Durable Object とみなすため、
// ここでは default (fetch + scheduled ハンドラ) と RelayHub だけを公開する。本体は app.ts。
import { app } from "./app.js";
import { scheduled } from "./scheduled.js";

export { RelayHub } from "./relay.js";
export { ConsoleInbox } from "./console-inbox.js";
export { MediaStore } from "./media-store.js";
export { ConsoleApi } from "./console-api.js";
export default { fetch: app.fetch, scheduled };
