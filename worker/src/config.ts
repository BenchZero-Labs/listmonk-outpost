export interface Env {
  DB: D1Database;
  PUBLIC_URL: string;
  SITE_URL: string;
  BRAND_NAME?: string; // shown on pages and emails; defaults to the site's host name
  LOGO_URL?: string; // optional https image for the page header
  LISTS: string;
  MAILER: string;
  MAILER_API_KEY?: string;
  MAILER_ROUTE?: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET: string;
  SYNC_TOKEN: string;
  IP_SALT: string;
  TURNSTILE_VERIFY_URL?: string; // override only for local testing; refused on an https PUBLIC_URL
  LETTERMINT_WEBHOOK_SECRET?: string; // whsec_... from the broadcast route's webhook
  RESEND_WEBHOOK_SECRET?: string; // whsec_... from Resend's webhook page
  CONFIRM_LIMIT_HOUR?: string; // most confirmation emails in an hour, across everyone (default 20)
  CONFIRM_LIMIT_DAY?: string; // and in a UTC day (default 50)
  CONFIRM_LIMIT_MONTH?: string; // and in a UTC calendar month (default 150)
}

export interface ListConfig {
  name: string;
  from: string;
}

export interface Site {
  url: string; // the main website, no trailing slash
  name: string; // brand name shown on pages and emails
  logo?: string; // optional https image URL for the page header
}

export const PENDING_TTL = 7 * 24 * 3600; // unconfirmed signups, and each confirmation link, expire after 7 days
export const KEEP = 30 * 24 * 3600; // confirmed signups and bounces the home sync never collects are deleted after 30 days

let listCache: { raw: string; cfg: Record<string, ListConfig> } | null = null;

// Own keys only, so names like "constructor" or "toString" aren't lists. Parsed once per isolate.
function lists(env: Env): Record<string, ListConfig> {
  if (listCache?.raw === env.LISTS) return listCache.cfg;
  const parsed = JSON.parse(env.LISTS) as Record<string, unknown>;
  const cfg: Record<string, ListConfig> = Object.create(null);
  for (const [key, v] of Object.entries(parsed)) {
    const l = v as Partial<ListConfig> | null;
    if (!/^[a-z0-9_-]{1,32}$/.test(key) || typeof l?.name !== "string" || typeof l?.from !== "string") {
      throw new Error(`LISTS: bad entry '${key}' (needs name and from)`);
    }
    cfg[key] = { name: l.name, from: l.from };
  }
  listCache = { raw: env.LISTS, cfg };
  return cfg;
}

export function list(env: Env, key: string): ListConfig | undefined {
  const cfg = lists(env);
  return Object.hasOwn(cfg, key) ? cfg[key] : undefined;
}

export function site(env: Env): Site {
  const url = env.SITE_URL.replace(/\/+$/, "");
  return { url, name: env.BRAND_NAME || new URL(url).hostname, logo: env.LOGO_URL || undefined };
}

/** A whole number from a var, or the fallback if it's missing or not one. */
export function intVar(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return v && Number.isInteger(n) && n >= 0 ? n : fallback;
}
