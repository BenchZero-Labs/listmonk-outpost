import type { Env } from "../config";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT = 10_000;

export async function turnstileOk(env: Env, token: string, ip: string): Promise<boolean> {
  if (!token) return false;
  if (env.TURNSTILE_VERIFY_URL && env.PUBLIC_URL.startsWith("https://")) {
    console.error("TURNSTILE_VERIFY_URL is for local testing and is refused on a live address; signups are blocked until it's removed");
    return false;
  }
  const body = new FormData();
  body.append("secret", env.TURNSTILE_SECRET);
  body.append("response", token);
  if (ip) body.append("remoteip", ip);
  const res = await fetch(env.TURNSTILE_VERIFY_URL || VERIFY_URL, { method: "POST", body, signal: AbortSignal.timeout(TIMEOUT) });
  const out = (await res.json()) as { success?: boolean; hostname?: string };
  // The token must come from a widget on our own site, not one copied onto another page.
  return out.success === true && (!!env.TURNSTILE_VERIFY_URL || out.hostname === new URL(env.SITE_URL).hostname);
}
