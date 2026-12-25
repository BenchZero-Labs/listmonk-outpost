import { describe, expect, it } from "vitest";
import { call, cron, db, fake, form, signup, sync, useWorker } from "./harness";

useWorker();

const pending = () => db().prepare("SELECT email, status, send_status, send_error FROM signups").all();

describe("POST /subscribe", () => {
  it("sends one confirmation email with an idempotency key and stores a pending signup", async () => {
    const res = await call(signup("reader@example.org"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check your inbox");
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].to).toBe("reader@example.org");
    expect(fake.sent[0].text).toMatch(/https:\/\/news\.example\.com\/confirm\?t=/);
    expect(fake.sent[0].idempotencyKey).toMatch(/^[0-9a-f-]{36}-[0-9a-f]{16}$/);
    expect((await pending()).results).toMatchObject([{ email: "reader@example.org", status: "pending", send_status: "sent" }]);
  });

  it("answers the same, and sends nothing, when the honeypot field is filled", async () => {
    const res = await call(signup("bot@example.org", undefined, { website: "http://spam" }));
    expect(res.status).toBe(200);
    expect(fake.sent).toHaveLength(0);
    expect((await pending()).results).toHaveLength(0);
  });

  it("rejects a bad address, an unknown list and a failed spam check", async () => {
    expect((await call(signup("not-an-address"))).status).toBe(400);
    expect((await call(form("/subscribe", { list: "nope", email: "a@example.org", "cf-turnstile-response": "ok" }))).status).toBe(400);
    fake.turnstile = { success: false, hostname: "example.com" };
    expect((await call(signup("a@example.org"))).status).toBe(400);
    fake.turnstile = { success: true, hostname: "copied-widget.example.net" };
    expect((await call(signup("a@example.org"))).status).toBe(400);
    expect(fake.sent).toHaveLength(0);
  });

  it("doesn't send a second email to the same address within 10 minutes, and says the same thing", async () => {
    await call(signup("twice@example.org"));
    const res = await call(signup("twice@example.org", "198.51.100.2"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check your inbox");
    expect(fake.sent).toHaveLength(1);
  });

  it("limits signups per connection, counting an IPv6 /64 as one", async () => {
    for (let i = 0; i < 10; i++) expect((await call(signup(`v6-${i}@example.org`, `2001:db8:1:2::${i + 1}`))).status).toBe(200);
    expect((await call(signup("v6-10@example.org", "2001:db8:1:2:ffff::1"))).status).toBe(429);
    expect((await call(signup("other@example.org", "2001:db8:1:3::1"))).status).toBe(200);
  });

  it("counts IPv4 addresses written in IPv6 form separately", async () => {
    for (let i = 0; i < 10; i++) await call(signup(`m-${i}@example.org`, "::ffff:192.0.2.1"));
    expect((await call(signup("m-x@example.org", "::ffff:192.0.2.1"))).status).toBe(429);
    expect((await call(signup("m-y@example.org", "::ffff:192.0.2.2"))).status).toBe(200);
  });

  it("keeps signups over the overall cap, reports them, and sends their email once the cap allows", async () => {
    const env = { CONFIRM_LIMIT_HOUR: "2" };
    for (let i = 0; i < 4; i++) {
      const res = await call(signup(`cap-${i}@example.org`, `198.51.100.${10 + i}`), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Check your inbox");
    }
    expect(fake.sent).toHaveLength(2);
    const events = (await (await call(sync("/sync/events"))).json()) as { confirm_cap_held_today: number };
    expect(events.confirm_cap_held_today).toBe(2);
    expect((await db().prepare("SELECT COUNT(*) AS n FROM signups WHERE send_status = 'retry'").first<{ n: number }>())?.n).toBe(2);

    await cron(env); // still over the cap this hour, so nothing goes
    expect(fake.sent).toHaveLength(2);
    await cron({ CONFIRM_LIMIT_HOUR: "10" });
    expect(fake.sent.map((s) => s.to).sort()).toEqual(["cap-0@example.org", "cap-1@example.org", "cap-2@example.org", "cap-3@example.org"]);
  });

  it("gives the allowance back when an email isn't delivered, so the cap counts emails and not attempts", async () => {
    const env = { CONFIRM_LIMIT_HOUR: "1" };
    fake.mailStatus = 422;
    await call(signup("undeliverable@example.org"), env);
    fake.mailStatus = 202;
    await call(signup("fine@example.org", "198.51.100.6"), env);
    expect(fake.sent.map((s) => s.to)).toEqual(["fine@example.org"]);
  });

  it("sends one email when the same new address signs up several times at the same moment", async () => {
    const all = await Promise.all([...Array(8)].map((_, i) => call(signup("race@example.org", `198.51.100.${60 + i}`))));
    expect(all.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(fake.sent).toHaveLength(1);
    expect((await pending()).results).toHaveLength(1);
  });

  it("sends one more email, not several, when a resend is asked for several times at the same moment", async () => {
    await call(signup("again@example.org"));
    await db().prepare("UPDATE signups SET last_sent_at = last_sent_at - 3600").run();
    await Promise.all([...Array(8)].map((_, i) => call(signup("again@example.org", `198.51.100.${80 + i}`))));
    expect(fake.sent).toHaveLength(2);
  });

  it("stops one connection at 20 signups a day, so it can't use up the overall cap alone", async () => {
    const hour = Math.floor(Date.now() / 3_600_000);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 10; i++) expect((await call(signup(`day-${round}-${i}@example.org`, "198.51.100.200"))).status).toBe(200);
      await db().prepare("DELETE FROM rate WHERE window = ?").bind(hour).run(); // as if a new hour had begun
    }
    const res = await call(signup("day-over@example.org", "198.51.100.200"));
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("Try again tomorrow");
  });

  it("refuses an oversized body before parsing it", async () => {
    const res = await call(form("/subscribe", { list: "news", email: "a".repeat(20_000) + "@example.org" }));
    expect(res.status).toBe(413);
  });

  it("refuses the local Turnstile override on a live (https) address", async () => {
    const res = await call(signup("a@example.org"), { TURNSTILE_VERIFY_URL: "http://127.0.0.1:8799/" });
    expect(res.status).toBe(400);
    expect(fake.sent).toHaveLength(0);
  });

  it("refuses MAILER=log on a live address instead of printing links", async () => {
    await call(signup("log@example.org"), { MAILER: "log" });
    expect((await pending()).results).toMatchObject([{ send_status: "failed" }]);
  });

  it("keeps only the provider's status code, not its error body, and retries 5xx and 401", async () => {
    fake.mailStatus = 500;
    await call(signup("five@example.org"));
    fake.mailStatus = 401;
    await call(signup("four-oh-one@example.org", "198.51.100.3"));
    fake.mailStatus = 422;
    await call(signup("bad@example.org", "198.51.100.4"));
    const rows = (await db().prepare("SELECT email, send_status, send_error FROM signups ORDER BY email").all()).results;
    expect(rows).toEqual([
      { email: "bad@example.org", send_status: "failed", send_error: "lettermint send failed: HTTP 422" },
      { email: "five@example.org", send_status: "retry", send_error: "lettermint send failed: HTTP 500" },
      { email: "four-oh-one@example.org", send_status: "retry", send_error: "lettermint send failed: HTTP 401" },
    ]);
  });

  it("accepts a multipart form too", async () => {
    const body = new FormData();
    body.set("list", "news");
    body.set("email", "multi@example.org");
    body.set("cf-turnstile-response", "ok");
    const res = await call(new Request("https://news.example.com/subscribe", { method: "POST", body, headers: { "cf-connecting-ip": "198.51.100.5" } }));
    expect(res.status).toBe(200);
    expect(fake.sent.map((s) => s.to)).toEqual(["multi@example.org"]);
  });
});
