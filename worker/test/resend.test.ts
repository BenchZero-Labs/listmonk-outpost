import { describe, expect, it } from "vitest";
import { BASE, call, db, fake, signup, sync, useWorker } from "./harness";

useWorker();

const RESEND = { MAILER: "resend" };

async function signed(id: string, body: unknown, { t = Math.floor(Date.now() / 1000), secret = "dGVzdC1zZWNyZXQ=", before = "" } = {}) {
  const raw = JSON.stringify(body);
  const bytes = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${t}.${raw}`)));
  return new Request(`${BASE}/hooks/resend`, {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": String(t), "svix-signature": `${before}v1,${btoa(String.fromCharCode(...sig))}` },
    body: raw,
  });
}

const event = (type: string, bounce?: string) => ({
  type,
  created_at: "2026-12-23T10:00:00.000Z",
  data: { message_id: "<m1@example.com>", to: ["Gone@Example.org"], ...(bounce ? { bounce: { type: bounce } } : {}) },
});
const stored = async () => (await db().prepare("SELECT source, email, type FROM bounces ORDER BY event_id").all()).results;

describe("Resend webhook", () => {
  it("stores a signed bounce once, however often it's delivered, and hands it to the sync job", async () => {
    expect((await call(await signed("msg_1", event("email.bounced", "Permanent")))).status).toBe(200);
    expect((await call(await signed("msg_1", event("email.bounced", "Permanent")))).status).toBe(200);
    expect(await stored()).toEqual([{ source: "resend", email: "gone@example.org", type: "hard" }]);
    const events = (await (await call(sync("/sync/events"))).json()) as { bounces: unknown[] };
    expect(events.bounces).toMatchObject([{ source: "resend", campaign_uuid: null, occurred_at: 1798020000 }]);
  });

  it("doesn't store an event again when it's redelivered after the sync job collected it", async () => {
    await call(await signed("msg_1", event("email.bounced", "Permanent")));
    const { bounces } = (await (await call(sync("/sync/events"))).json()) as { bounces: { id: string }[] };
    await call(sync("/sync/ack", { method: "POST", body: JSON.stringify({ bounces: [bounces[0].id] }) }));
    expect((await call(await signed("msg_1", event("email.bounced", "Permanent")))).status).toBe(200);
    expect(await stored()).toEqual([]);
  });

  it("tells soft bounces and complaints apart, and ignores other events", async () => {
    await call(await signed("msg_1", event("email.bounced", "Transient")));
    await call(await signed("msg_2", event("email.complained")));
    expect((await call(await signed("msg_3", event("email.delivered")))).status).toBe(200);
    expect((await stored()).map((r) => r.type)).toEqual(["soft", "complaint"]);
  });

  it("accepts any signature in the list, as sent while a secret is rotated", async () => {
    expect((await call(await signed("msg_1", event("email.complained"), { before: "v1,b2xk " }))).status).toBe(200);
  });

  it("rejects a wrong signature, a stale timestamp and an unsigned request", async () => {
    const body = event("email.complained");
    expect((await call(await signed("msg_1", body, { secret: "b3RoZXI=" }))).status).toBe(400);
    expect((await call(await signed("msg_2", body, { t: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(400);
    expect((await call(new Request(`${BASE}/hooks/resend`, { method: "POST", body: JSON.stringify(body) }))).status).toBe(400);
    expect(await stored()).toEqual([]);
  });

  it("is off until a secret is configured", async () => {
    expect((await call(await signed("msg_1", event("email.complained")), { RESEND_WEBHOOK_SECRET: "" })).status).toBe(503);
  });
});

describe("sending through Resend", () => {
  const state = () => db().prepare("SELECT send_status, send_error FROM signups").first();

  it("sends the confirmation email with a key and the User-Agent Resend insists on", async () => {
    await call(signup("a@example.org"), RESEND);
    expect(fake.sent).toMatchObject([{ to: "a@example.org", via: "resend" }]);
    expect(fake.sent[0].idempotencyKey).toBeTruthy();
    expect(fake.sent[0].userAgent).toBeTruthy();
    expect(await state()).toMatchObject({ send_status: "sent" });
  });

  it.each([[429, "retry"], [409, "retry"], [422, "failed"]])("treats HTTP %i as %s", async (status, expected) => {
    fake.mailStatus = status;
    await call(signup("a@example.org"), RESEND);
    expect(await state()).toEqual({ send_status: expected, send_error: `resend send failed: HTTP ${status}` });
  });
});
