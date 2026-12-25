// Resend's webhook: bounces and spam complaints. Listmonk is internal, so these come in here and the home sync
// collects them. Resend adds no unsubscribe link of its own to email sent over SMTP or its API, so there is no
// unsubscribe event to handle, and its events don't carry the email's headers, so there is no campaign id either.
import type { Env } from "../config";
import { HOOK_MAX, json, readBody } from "../http";
import { recordBounce } from "../services/events";
import { hmacSha256, normaliseEmail, now, timingSafeEqual } from "../util";

const TOLERANCE = 300; // seconds, as the Svix libraries use

interface ResendEvent {
  type?: string;
  created_at?: string;
  data?: { message_id?: string; to?: string[]; bounce?: { type?: string } };
}

function bounceType(ev: ResendEvent): "hard" | "soft" | "complaint" | null {
  if (ev.type === "email.complained") return "complaint";
  if (ev.type === "email.bounced") return ev.data?.bounce?.type === "Permanent" ? "hard" : "soft";
  return null;
}

// Anything but a 2xx is retried by Resend, for about a day.
export async function resendHook(req: Request, env: Env): Promise<Response> {
  if (!env.RESEND_WEBHOOK_SECRET) return json({ error: "not configured" }, 503);
  const raw = await readBody(req, HOOK_MAX);
  if (raw === null) return json({ error: "too large" }, 413);
  const eventId = req.headers.get("svix-id") ?? ""; // the same on every delivery of one event
  if (!(await signatureOk(req, eventId, raw, env.RESEND_WEBHOOK_SECRET))) return json({ error: "bad signature" }, 400);

  let ev: ResendEvent;
  try {
    ev = JSON.parse(raw);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  const type = bounceType(ev);
  if (!type) return json({ ok: true, ignored: ev.type ?? null });
  const email = normaliseEmail(String(ev.data?.to?.[0] ?? ""));
  if (!email) return json({ ok: true, ignored: "no recipient" });
  await recordBounce(env, {
    source: "resend",
    eventId,
    email,
    type,
    campaignUuid: null,
    event: ev.type!,
    messageId: ev.data?.message_id ?? null,
    occurredAt: Math.floor(Date.parse(ev.created_at ?? "") / 1000) || now(),
  });
  return json({ ok: true });
}

// https://docs.svix.com/receiving/verifying-payloads/how-manual: base64 HMAC-SHA256 of "<id>.<timestamp>.<raw body>",
// keyed with the base64-decoded secret after "whsec_". The header lists several signatures while a secret is rotated.
async function signatureOk(req: Request, id: string, raw: string, secret: string): Promise<boolean> {
  const t = req.headers.get("svix-timestamp") ?? "";
  if (!id || !/^\d+$/.test(t) || Math.abs(now() - Number(t)) > TOLERANCE) return false;
  const key = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const expected = "v1," + btoa(String.fromCharCode(...(await hmacSha256(key, `${id}.${t}.${raw}`))));
  return (req.headers.get("svix-signature") ?? "").split(" ").some((s) => timingSafeEqual(s, expected));
}
