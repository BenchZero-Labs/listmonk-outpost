import { describe, expect, it } from "vitest";
import { call, cron, db, fake, signup, useWorker } from "./harness";

useWorker();

const now = () => Math.floor(Date.now() / 1000);

describe("cron", () => {
  it("retries a confirmation email whose retry is due, with a new link", async () => {
    fake.mailStatus = 503;
    await call(signup("retry@example.org"));
    expect(fake.sent).toHaveLength(0);
    await db().prepare("UPDATE signups SET next_send_at = ?").bind(now() - 1).run();

    fake.mailStatus = 202;
    await cron();
    expect(fake.sent.map((s) => s.to)).toEqual(["retry@example.org"]);
    const row = await db().prepare("SELECT send_status, send_count FROM signups").first();
    expect(row).toEqual({ send_status: "sent", send_count: 1 });
  });

  it("gives a signup the whole retry schedule again after an email was delivered", async () => {
    await call(signup("again@example.org"));
    await db().prepare("UPDATE signups SET send_attempts = 6, last_sent_at = last_sent_at - 3600").run();
    fake.mailStatus = 503;
    await call(signup("again@example.org"));
    expect(await db().prepare("SELECT send_status, send_attempts, send_fails FROM signups").first()).toEqual({
      send_status: "retry", send_attempts: 7, send_fails: 1,
    });
  });

  it("purges expired rows on every run", async () => {
    const t = now();
    await db().batch([
      db().prepare("INSERT INTO signups (id, list_key, email, token_hash, status, created_at, last_sent_at) VALUES ('old', 'news', 'o@example.org', 'h1', 'pending', ?, 0)").bind(t - 8 * 86400),
      db().prepare("INSERT INTO signups (id, list_key, email, token_hash, status, created_at, last_sent_at) VALUES ('new', 'news', 'n@example.org', 'h2', 'pending', ?, 0)").bind(t),
      db().prepare("INSERT INTO rate (key, window, count) VALUES ('stale', ?, 1)").bind(Math.floor(t / 3600) - 3),
      db().prepare("INSERT INTO rate (key, window, count) VALUES ('day-cap', ?, 1)").bind((Math.floor(t / 86400) + 1) * 24),
    ]);
    await cron();
    expect((await db().prepare("SELECT id FROM signups").all()).results).toEqual([{ id: "new" }]);
    expect((await db().prepare("SELECT key FROM rate").all()).results).toEqual([{ key: "day-cap" }]);
  });

  it("deletes old signups and bounces nobody collected, but keeps unsubscribe requests until they are", async () => {
    const old = now() - 31 * 86400;
    await db().batch([
      db().prepare("INSERT INTO signups (id, list_key, email, token_hash, status, created_at, confirmed_at, last_sent_at) VALUES ('s', 'news', 's@example.org', 'h3', 'confirmed', ?, ?, 0)").bind(old, old),
      db().prepare("INSERT INTO bounces (id, source, event_id, email, type, event, occurred_at, created_at) VALUES ('b', 'lettermint', 'e1', 'b@example.org', 'hard', 'bounced', ?, ?)").bind(old, old),
      db().prepare("INSERT INTO unsubs (id, list_key, lm_id, lm_uuid, created_at) VALUES ('u', 'news', 42, '0f8d6f2e-4a1b-4c3d-9e8f-123456789abc', ?)").bind(old),
      db().prepare("INSERT INTO relay_unsubs (id, event_id, email, occurred_at, created_at) VALUES ('r', 'e2', 'r@example.org', ?, ?)").bind(old, old),
    ]);
    await cron();
    expect((await db().prepare("SELECT id FROM signups").all()).results).toEqual([]);
    expect((await db().prepare("SELECT id FROM bounces").all()).results).toEqual([]);
    expect((await db().prepare("SELECT id FROM unsubs").all()).results).toEqual([{ id: "u" }]);
    expect((await db().prepare("SELECT id FROM relay_unsubs").all()).results).toEqual([{ id: "r" }]);
  });
});
