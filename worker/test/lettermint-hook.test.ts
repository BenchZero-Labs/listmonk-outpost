import { describe, expect, it } from "vitest";
import { BASE, call, db, useWorker } from "./harness";

useWorker();

const SECRET = "whsec_test";

async function signed(body: unknown, t = Math.floor(Date.now() / 1000), secret = SECRET): Promise<Request> {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`)));
  const v1 = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request(`${BASE}/hooks/lettermint`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-lettermint-signature": `t=${t},v1=${v1}`, "x-lettermint-delivery": String(t) },
    body: raw,
  });
}

const bounce = (id: string) => ({
  id,
  event: "message.hard_bounced",
  timestamp: "2026-12-23T10:00:00Z",
  data: { message_id: "m1", recipient: "Gone@Example.org", headers: [{ name: "X-Listmonk-Campaign", value: "0f8d6f2e-4a1b-4c3d-9e8f-123456789abc" }] },
});
const count = async (table: string) => (await db().prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

describe("Lettermint webhook", () => {
  it("stores a signed bounce once, however often it's delivered", async () => {
    expect((await call(await signed(bounce("ev1")))).status).toBe(200);
    expect((await call(await signed(bounce("ev1")))).status).toBe(200);
    const rows = (await db().prepare("SELECT email, type, campaign_uuid FROM bounces").all()).results;
    expect(rows).toEqual([{ email: "gone@example.org", type: "hard", campaign_uuid: "0f8d6f2e-4a1b-4c3d-9e8f-123456789abc" }]);
  });

  it("records an unsubscribe made through Lettermint's own link", async () => {
    const ev = { id: "ev2", event: "message.unsubscribed", data: { recipient: "left@example.org", unsubscribed_at: "2026-12-23T10:00:00Z" } };
    expect((await call(await signed(ev))).status).toBe(200);
    expect(await count("relay_unsubs")).toBe(1);
  });

  it("accepts any signature in the header, as sent while a secret is changed", async () => {
    const req = await signed(bounce("ev7"));
    const [t, v1] = req.headers.get("x-lettermint-signature")!.split(",");
    req.headers.set("x-lettermint-signature", `${t},${v1},v1=${"0".repeat(64)}`);
    expect((await call(req)).status).toBe(200);
    expect(await count("bounces")).toBe(1);
  });

  it("rejects a wrong signature, a stale timestamp and an unsigned request", async () => {
    expect((await call(await signed(bounce("ev3"), undefined, "whsec_other"))).status).toBe(400);
    expect((await call(await signed(bounce("ev4"), Math.floor(Date.now() / 1000) - 3600))).status).toBe(400);
    expect((await call(new Request(`${BASE}/hooks/lettermint`, { method: "POST", body: JSON.stringify(bounce("ev5")) }))).status).toBe(400);
    expect(await count("bounces")).toBe(0);
  });

  it("is off until a secret is configured", async () => {
    expect((await call(await signed(bounce("ev6")), { LETTERMINT_WEBHOOK_SECRET: "" })).status).toBe(503);
  });

  it("refuses an oversized body before checking it", async () => {
    const big = new Request(`${BASE}/hooks/lettermint`, { method: "POST", body: "x".repeat(100_000) });
    expect((await call(big)).status).toBe(413);
  });
});
