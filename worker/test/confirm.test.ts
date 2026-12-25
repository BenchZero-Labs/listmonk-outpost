import { describe, expect, it } from "vitest";
import { BASE, call, db, form, lastToken, signup, useWorker } from "./harness";

useWorker();

const DAY = 86400;
const status = async () => (await db().prepare("SELECT status FROM signups").first<{ status: string }>())?.status;

describe("confirm", () => {
  it("GET only shows a button (so link scanners can't confirm); POST confirms", async () => {
    await call(signup("c@example.org"));
    const t = lastToken();
    const page = await call(new Request(`${BASE}/confirm?t=${t}`));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`name="t" value="${t}"`);
    expect(await status()).toBe("pending");

    const res = await call(form("/confirm", { t }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("You&#39;re subscribed");
    expect(await status()).toBe("confirmed");
  });

  it("treats a double click as success, and an unknown or malformed link as expired", async () => {
    await call(signup("d@example.org"));
    const t = lastToken();
    await call(form("/confirm", { t }));
    expect((await call(form("/confirm", { t }))).status).toBe(200);
    expect((await call(form("/confirm", { t: "A".repeat(43) }))).status).toBe(410);
    expect((await call(form("/confirm", { t: "<script>" }))).status).toBe(410);
    expect((await call(new Request(`${BASE}/confirm?t=%22%3E%3Cscript%3E`))).status).toBe(410);
  });

  it("expires a link 7 days after its email", async () => {
    await call(signup("old@example.org"));
    const t = lastToken();
    await db().prepare("UPDATE signups SET created_at = created_at - ?").bind(7 * DAY + 60).run();
    expect((await call(form("/confirm", { t }))).status).toBe(410);
  });

  it("keeps an earlier link working until its own 7 days are up, not the latest email's", async () => {
    await call(signup("re@example.org"));
    const first = lastToken();
    // Pretend the first email went 6 days ago, then a resend happens now.
    await db().prepare("UPDATE signups SET created_at = created_at - ?, last_sent_at = last_sent_at - ?").bind(6 * DAY, 6 * DAY).run();
    await call(signup("re@example.org", "198.51.100.7"));
    const second = lastToken();
    expect(second).not.toBe(first);

    // Two days on: the first link is 8 days old and expired, the second is 2 days old and works.
    await db().prepare("UPDATE signups SET created_at = created_at - ?, prev_token_expires = prev_token_expires - ?").bind(2 * DAY, 2 * DAY).run();
    expect((await call(form("/confirm", { t: first }))).status).toBe(410);
    expect((await call(form("/confirm", { t: second }))).status).toBe(200);
  });

  it("still accepts the earlier link while it's in date", async () => {
    await call(signup("both@example.org"));
    const first = lastToken();
    await db().prepare("UPDATE signups SET last_sent_at = last_sent_at - 3600").run();
    await call(signup("both@example.org", "198.51.100.8"));
    expect((await call(form("/confirm", { t: first }))).status).toBe(200);
    expect(await status()).toBe("confirmed");
  });
});
