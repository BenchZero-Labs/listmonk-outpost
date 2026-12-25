import { list, site, type Env } from "../config";
import { clientIp, FORM_MAX, readBody } from "../http";
import { recordUnsubscribe } from "../services/events";
import { underIpLimit } from "../services/ratelimit";
import { UUID_RE } from "../util";
import * as pages from "../views/pages";

const PATH_RE = /^\/u\/([a-z0-9_-]{1,32})\/(\d{1,10})\/([0-9a-fA-F-]{36})$/;
const MAX_ID = 2_147_483_647; // Listmonk's subscriber ids are 32-bit, so a bigger number is a made-up link
// Unsubscribe requests per connection per hour. Kept high on purpose: Gmail and Yahoo send one-click unsubscribes
// for all their users from a handful of addresses, and a refused one leaves that reader subscribed.
const IP_LIMIT = 200;

/** /u/{list}/{listmonk subscriber id}/{subscriber uuid}: GET shows a button, POST (the button, or RFC 8058 one-click) records it. */
export async function unsubscribe(req: Request, path: string, env: Env): Promise<Response | null> {
  const m = path.match(PATH_RE);
  if (!m) return null;
  const [, listKey, id, uuid] = m;
  const s = site(env);
  const cfg = list(env, listKey);
  const lmId = Number(id);
  if (!cfg || !UUID_RE.test(uuid) || lmId < 1 || lmId > MAX_ID) return pages.notFound(s);
  if (req.method === "GET") return pages.unsubscribeForm(s, cfg.name, path);
  if (req.method !== "POST") return pages.notFound(s);

  if (!(await underIpLimit(env, clientIp(req), "unsub", IP_LIMIT))) return pages.tooMany(s, "requests");
  // One-click posts carry "List-Unsubscribe=One-Click"; nothing in the body is needed, but cap it.
  if ((await readBody(req, FORM_MAX)) === null) return pages.tooLarge(s);
  // Only Listmonk's id and uuid are stored; the home sync checks they belong together before unsubscribing anyone.
  await recordUnsubscribe(env, listKey, lmId, uuid.toLowerCase());
  return pages.unsubscribed(s, cfg.name);
}
