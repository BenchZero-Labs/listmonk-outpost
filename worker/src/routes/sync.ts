// The home sync's API: it pulls events and acknowledges what it applied. Nothing here ever calls home.
import type { Env } from "../config";
import { clientIp, json, readBody, SYNC_MAX } from "../http";
import { acknowledge, pendingEvents } from "../services/events";
import { ipCount, underIpLimit } from "../services/ratelimit";
import { timingSafeEqual, UUID_RE } from "../util";

const MIN_TOKEN = 32;
const AUTH_FAIL_LIMIT = 10; // wrong tokens per connection per hour before further wrong ones are just answered with 429

export async function syncApi(req: Request, path: string, env: Env): Promise<Response | null> {
  if (!path.startsWith("/sync/")) return null;
  if (!env.SYNC_TOKEN || env.SYNC_TOKEN.length < MIN_TOKEN) {
    console.error(`SYNC_TOKEN is missing or shorter than ${MIN_TOKEN} characters; the sync API is off`);
    return json({ error: "sync token not configured" }, 503);
  }
  // The right token always gets in, so nobody sharing the sync job's address can lock it out with bad guesses.
  const auth = req.headers.get("authorization") ?? "";
  if (!(auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7), env.SYNC_TOKEN))) {
    const ip = clientIp(req);
    if ((await ipCount(env, ip, "syncauth")) >= AUTH_FAIL_LIMIT) return json({ error: "too many attempts" }, 429);
    await underIpLimit(env, ip, "syncauth", AUTH_FAIL_LIMIT);
    return json({ error: "unauthorised" }, 401);
  }

  if (path === "/sync/events" && req.method === "GET") return json(await pendingEvents(env));
  if (path === "/sync/ack" && req.method === "POST") {
    const text = await readBody(req, SYNC_MAX);
    if (text === null) return json({ error: "too large" }, 413);
    const body = parse(text);
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && UUID_RE.test(x)) : []);
    const ack = {
      signups: ids(body?.signups),
      unsubscribes: ids(body?.unsubscribes),
      bounces: ids(body?.bounces),
      relay_unsubscribes: ids(body?.relay_unsubscribes),
    };
    await acknowledge(env, ack);
    return json({
      acked: { signups: ack.signups.length, unsubscribes: ack.unsubscribes.length, bounces: ack.bounces.length, relay_unsubscribes: ack.relay_unsubscribes.length },
    });
  }
  return json({ error: "not found" }, 404);
}

function parse(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}
