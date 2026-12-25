import { list, site, type Env } from "../config";
import { clientIp, field, readForm } from "../http";
import { mayResend } from "../rules";
import { deliver } from "../services/delivery";
import { countHeld, takeSendCap, underIpDayLimit, underIpLimit } from "../services/ratelimit";
import { findSignup, holdForCap, insertSignup, renewSignup } from "../services/signups";
import { turnstileOk } from "../services/turnstile";
import { cleanName, normaliseEmail, now, randomToken, sha256Hex } from "../util";
import * as pages from "../views/pages";

const IP_LIMIT = 10; // signups per connection per hour
const IP_DAY_LIMIT = 20; // and per UTC day, so that one connection can't use up the overall cap on its own

export async function subscribe(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const s = site(env);
  const form = await readForm(req);
  if (!form) return pages.tooLarge(s);

  // Honeypot: bots fill every field. Pretend it worked.
  if (field(form, "website") !== "") return pages.checkInbox(s);

  const listKey = field(form, "list");
  const cfg = list(env, listKey);
  const email = normaliseEmail(field(form, "email"));
  if (!cfg || !email) return pages.badEmail(s);

  const ip = clientIp(req);
  if (!(await turnstileOk(env, field(form, "cf-turnstile-response"), ip))) return pages.spamCheckFailed(s);
  if (!(await underIpLimit(env, ip, "signup", IP_LIMIT))) return pages.tooMany(s, "signups");
  if (!(await underIpDayLimit(env, ip, "signup", IP_DAY_LIMIT))) return pages.tooManyToday(s);

  const t = now();
  const existing = await findSignup(env, listKey, email);
  // From here on the reader always sees "check your inbox", so the form can't be used to find out who's subscribed.
  if (existing && !mayResend(existing, t)) return pages.checkInbox(s);

  // Claim the send round before anything is counted or sent. The claim is a single statement, so of several
  // requests for the same address at the same moment only one goes on to send an email.
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const id = existing?.id ?? crypto.randomUUID();
  const claimed = existing
    ? await renewSignup(env, id, tokenHash, t)
    : await insertSignup(env, id, listKey, email, cleanName(field(form, "name")), tokenHash, t);
  if (!claimed) return pages.checkInbox(s);

  // Overall brake: a captcha farm on rotating IPs could otherwise make this domain mail strangers by the thousand
  // (and use up the mail provider's quota, which the newsletters share). Over the cap the signup is kept and its
  // email waits: the cron sends it once the cap allows, and the sync job reports how many are waiting.
  const cap = await takeSendCap(env);
  if (!cap) {
    await holdForCap(env, id, t);
    if (existing?.send_status !== "retry") await countHeld(env);
    return pages.checkInbox(s);
  }

  ctx.waitUntil(deliver(env, id, cfg, email, token, cap).catch((e) => console.error(e)));
  return pages.checkInbox(s);
}
