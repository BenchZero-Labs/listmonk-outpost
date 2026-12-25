import { site, type Env } from "../config";
import { field, readForm } from "../http";
import { alreadyConfirmed, confirmByToken } from "../services/signups";
import { now, sha256Hex } from "../util";
import * as pages from "../views/pages";

const TOKEN_RE = /^[A-Za-z0-9_-]{20,100}$/;

// GET shows a button, POST confirms, so link scanners can't confirm.
export function confirmPage(url: URL, env: Env): Response {
  const t = url.searchParams.get("t") ?? "";
  return TOKEN_RE.test(t) ? pages.confirmForm(site(env), t) : pages.linkExpired(site(env));
}

export async function confirm(req: Request, env: Env): Promise<Response> {
  const s = site(env);
  const form = await readForm(req);
  if (!form) return pages.tooLarge(s);
  const t = field(form, "t");
  if (!TOKEN_RE.test(t)) return pages.linkExpired(s);
  const hash = await sha256Hex(t);
  // A double click finds it already confirmed: that's a success too.
  if ((await confirmByToken(env, hash, now())) || (await alreadyConfirmed(env, hash))) return pages.subscribed(s);
  return pages.linkExpired(s);
}
