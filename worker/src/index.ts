// The outpost: the public side of a Listmonk install that stays on a home network. Routing only; the work is in
// routes/ (one file per URL), services/ (D1, the mail provider, Turnstile, limits) and views/ (pages and the email).
import { site, type Env } from "./config";
import { confirm, confirmPage } from "./routes/confirm";
import { lettermintHook } from "./routes/lettermint";
import { resendHook } from "./routes/resend";
import { subscribe } from "./routes/subscribe";
import { syncApi } from "./routes/sync";
import { unsubscribe } from "./routes/unsubscribe";
import { purge, retrySends } from "./services/delivery";
import * as pages from "./views/pages";

export type { Env } from "./config";

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/subscribe" && req.method === "POST") return await subscribe(req, env, ctx);
      if (path === "/confirm" && req.method === "GET") return confirmPage(url, env);
      if (path === "/confirm" && req.method === "POST") return await confirm(req, env);
      if (path === "/hooks/lettermint" && req.method === "POST") return await lettermintHook(req, env);
      if (path === "/hooks/resend" && req.method === "POST") return await resendHook(req, env);
      return (await unsubscribe(req, path, env)) ?? (await syncApi(req, path, env)) ?? pages.notFound(site(env));
    } catch (err) {
      console.error(err);
      return pages.serverError(site(env));
    }
  },

  // Every 15 minutes: retry confirmation emails that didn't go, then purge expired rows. The purge runs every time
  // (a few cheap deletes), so a missed cron run or a failed retry can't skip it.
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    let failed: unknown = null;
    try {
      await retrySends(env);
    } catch (e) {
      failed = e;
      console.error("retrying confirmation emails failed:", e);
    }
    await purge(env);
    if (failed) throw failed;
  },
} satisfies ExportedHandler<Env>;
