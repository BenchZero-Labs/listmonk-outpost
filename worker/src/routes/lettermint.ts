// Lettermint's webhook: bounces, spam complaints and unsubscribes from its own link. Listmonk is internal, so these
// come in here and the home sync collects them.
import type { Env } from "../config";
import { HOOK_MAX, json, readBody } from "../http";
import { recordBounce, recordRelayUnsubscribe } from "../services/events";
import { hmacSha256Hex, normaliseEmail, now, timingSafeEqual, UUID_RE } from "../util";

const TOLERANCE = 300; // seconds, as Lettermint's SDKs use

const BOUNCE_EVENTS: Record<string, "hard" | "soft" | "complaint"> = {
  "message.hard_bounced": "hard",
  "message.soft_bounced": "soft",
  "message.spam_complaint": "complaint",
};

interface LettermintEvent {
  id?: string;
  event?: string;
  timestamp?: string;
  data?: {
    message_id?: string;
    recipient?: string | null;
    unsubscribed_at?: string;
    headers?: { name?: string; value?: string }[];
  };
}

const seconds = (iso: string | undefined) => Math.floor(Date.parse(iso ?? "") / 1000) || now();

// Signature: X-Lettermint-Signature "t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">", keyed with the whole whsec_ secret.
// 4xx responses are not retried by Lettermint, 5xx are (up to about 14 hours).
export async function lettermintHook(req: Request, env: Env): Promise<Response> {
  if (!env.LETTERMINT_WEBHOOK_SECRET) return json({ error: "not configured" }, 503);
  const raw = await readBody(req, HOOK_MAX);
  if (raw === null) return json({ error: "too large" }, 413);
  if (!(await signatureOk(req, raw, env.LETTERMINT_WEBHOOK_SECRET))) return json({ error: "bad signature" }, 400);

  let ev: LettermintEvent;
  try {
    ev = JSON.parse(raw);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  const email = normaliseEmail(String(ev.data?.recipient ?? ""));

  // Lettermint adds its own unsubscribe link and List-Unsubscribe headers to broadcast email. Someone who uses them
  // is suppressed in Lettermint; this passes it on so the home sync unsubscribes them in Listmonk too.
  if (ev.event === "message.unsubscribed") {
    if (!email || !ev.id) return json({ ok: true, ignored: "no recipient" });
    await recordRelayUnsubscribe(env, {
      source: "lettermint",
      eventId: String(ev.id), email, messageId: ev.data?.message_id ?? null, occurredAt: seconds(ev.data?.unsubscribed_at ?? ev.timestamp),
    });
    return json({ ok: true });
  }

  const type = BOUNCE_EVENTS[ev.event ?? ""];
  if (!type) return json({ ok: true, ignored: ev.event ?? null });
  if (!email || !ev.id) return json({ ok: true, ignored: "no recipient" });
  const campaign = (ev.data?.headers ?? []).find((h) => (h.name ?? "").toLowerCase() === "x-listmonk-campaign")?.value ?? null;
  await recordBounce(env, {
    source: "lettermint",
    eventId: String(ev.id),
    email,
    type,
    campaignUuid: campaign && UUID_RE.test(campaign) ? campaign : null,
    event: ev.event!,
    messageId: ev.data?.message_id ?? null,
    occurredAt: seconds(ev.timestamp),
  });
  return json({ ok: true });
}

async function signatureOk(req: Request, raw: string, secret: string): Promise<boolean> {
  const parts = (req.headers.get("x-lettermint-signature") ?? "").split(",").map((p) => p.trim());
  const t = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  // Any one may match: a header can carry several while a secret is being changed.
  const v1 = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3).toLowerCase());
  const delivery = req.headers.get("x-lettermint-delivery");
  if (!Number.isInteger(t) || (delivery !== null && delivery !== String(t))) return false;
  if (Math.abs(now() - t) > TOLERANCE) return false;
  const expected = await hmacSha256Hex(secret, `${t}.${raw}`);
  return v1.some((sig) => timingSafeEqual(expected, sig));
}
