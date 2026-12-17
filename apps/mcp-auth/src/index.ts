import { WorkerEntrypoint } from "cloudflare:workers";
import { isOwner } from "./identity.js";
import { type AuthEnv, createAuthServer } from "./server.js";

/** This named entrypoint is available only by a Cloudflare service binding. */
export class QuartettoOAuth extends WorkerEntrypoint<AuthEnv> {
  async allowsUser(resource: string, userId: string) {
    return resource === this.env.RESOURCE && isOwner(userId, this.env.GITHUB_OWNER_IDS);
  }

  async validateToken(resource: string, token: string) {
    return createAuthServer(this.env).validateToken(resource, token);
  }
}

export default {
  fetch(request: Request, env: AuthEnv, ctx: ExecutionContext) {
    try {
      return createAuthServer(env).fetch(request, ctx);
    } catch {
      return new Response(null, { status: 404 });
    }
  },
};
