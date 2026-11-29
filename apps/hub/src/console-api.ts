// Hub が export する ConsoleApi (CN-03)。サービスバインディングの RPC だけで呼ばれ、
// 外には公開されない。本体は console-service.ts。
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ConsoleMessage, ConsoleMessageCreate } from "@quartetto/core/pure/console";
import { createConsoleService } from "./console-service.js";
import type { Env } from "./env.js";

export class ConsoleApi extends WorkerEntrypoint<Env> {
  private service() {
    return createConsoleService(this.env.DB);
  }
  async summary() {
    return this.service().summary();
  }
  async agenda() {
    return this.service().agenda();
  }
  async tasks() {
    return this.service().tasks();
  }
  async leases() {
    return this.service().leases();
  }
  async prs() {
    return this.service().prs();
  }
  async events() {
    return this.service().events();
  }
  async snapshot() {
    return this.service().snapshot();
  }
  async postMessage(input: ConsoleMessageCreate): Promise<ConsoleMessage> {
    return this.service().postMessage(input);
  }
}
