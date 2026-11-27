// Worker の入口。workerd は名前付き export をハンドラや Durable Object とみなすため、
// ここでは default (fetch ハンドラ) と RelayHub だけを公開する。本体は app.ts。
import { app } from "./app.js";

export { RelayHub } from "./relay.js";
export default app;
