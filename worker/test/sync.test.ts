import { describe, expect, it } from "vitest";
import { call, db, form, lastToken, signup, sync, useWorker } from "./harness";

useWorker();

const UUID = "0f8d6f2e-4a1b-4c3d-9e8f-123456789abc";

describe("sync API", () => {
  it("needs the bearer token", async () => {
    expect((await call(sync("/sync/events", {}, ""))).status).toBe(401);
    expect((await call(sync("/sync/events", {}, "wrong"))).status).toBe(401);
    expect((await call(sync("/sync/events"))).status).toBe(200);
  });

  it("stops answering wrong tokens after 10 in an hour from a connection, but never locks out the right one", async () => {
    for (let i = 0; i < 10; i++) await call(sync("/sync/events", {}, "guess", "203.0.113.50"));
    expect((await call(sync("/sync/events", {}, "guess", "203.0.113.50"))).status).toBe(429);
    expect((await call(sync("/sync/events", {}, undefined, "203.0.113.50"))).status).toBe(200);
  });

  it("stays off if the configured token is too short", async () => {
    const res = await call(sync("/sync/events", {}, "short"), { SYNC_TOKEN: "short" });
    expect(res.status).toBe(503);
  });

  it("hands over confirmed signups and unsubscribes, and forgets them once acked", async () => {
    await call(signup("s@example.org"));
    await call(form("/confirm", { t: lastToken() }));
    await call(form(`/u/news/7/${UUID}`, {}));

    const events = (await (await call(sync("/sync/events"))).json()) as {
      signups: { id: string; email: string; list: string }[];
      unsubscribes: { id: string; subscriber_id: number; subscriber_uuid: string }[];
    };
    expect(events.signups).toMatchObject([{ email: "s@example.org", list: "news" }]);
    expect(events.unsubscribes).toMatchObject([{ subscriber_id: 7, subscriber_uuid: UUID }]);

    const ack = await call(
      sync("/sync/ack", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ signups: [events.signups[0].id, "not-a-uuid"], unsubscribes: [events.unsubscribes[0].id] }),
      }),
    );
    expect(await ack.json()).toEqual({ acked: { signups: 1, unsubscribes: 1, bounces: 0, relay_unsubscribes: 0 } });
    expect((await db().prepare("SELECT COUNT(*) AS n FROM signups").first<{ n: number }>())?.n).toBe(0);
    expect((await db().prepare("SELECT COUNT(*) AS n FROM unsubs").first<{ n: number }>())?.n).toBe(0);
  });

  it("never hands over a pending signup, and doesn't delete one if its id is acked", async () => {
    await call(signup("p@example.org"));
    const events = (await (await call(sync("/sync/events"))).json()) as { signups: unknown[] };
    expect(events.signups).toHaveLength(0);
    const id = (await db().prepare("SELECT id FROM signups").first<{ id: string }>())!.id;
    await call(sync("/sync/ack", { method: "POST", body: JSON.stringify({ signups: [id] }) }));
    expect((await db().prepare("SELECT COUNT(*) AS n FROM signups").first<{ n: number }>())?.n).toBe(1);
  });

  it("reports send failures by domain only, without the provider's error body", async () => {
    await db()
      .prepare("INSERT INTO signups (id, list_key, email, token_hash, status, created_at, last_sent_at, send_count, send_status, send_attempts, send_error) VALUES ('f1', 'news', 'who@example.org', 'h', 'pending', unixepoch(), 0, 0, 'failed', 6, 'lettermint send failed: HTTP 422')")
      .run();
    const events = (await (await call(sync("/sync/events"))).json()) as { send_failures: Record<string, unknown>[] };
    expect(events.send_failures).toMatchObject([{ domain: "example.org", attempts: 6, error: "lettermint send failed: HTTP 422" }]);
    expect(JSON.stringify(events.send_failures)).not.toContain("who@");
  });

  it("refuses an oversized ack", async () => {
    const res = await call(sync("/sync/ack", { method: "POST", body: JSON.stringify({ signups: Array(20_000).fill(UUID) }) }));
    expect(res.status).toBe(413);
  });
});
