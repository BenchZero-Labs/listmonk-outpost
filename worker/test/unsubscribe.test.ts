import { describe, expect, it } from "vitest";
import { BASE, call, db, form, useWorker } from "./harness";

useWorker();

const UUID = "0f8d6f2e-4a1b-4c3d-9e8f-123456789abc";
const path = `/u/news/42/${UUID}`;
const rows = async () => (await db().prepare("SELECT list_key, lm_id, lm_uuid FROM unsubs").all()).results;

describe("unsubscribe", () => {
  it("GET shows a button and changes nothing", async () => {
    const res = await call(new Request(BASE + path));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Stop getting the Example newsletter?");
    expect(html).toContain(`action="${path}"`);
    expect(await rows()).toHaveLength(0);
  });

  it("POST records the request once, however often it's sent, and says the same thing for any subscriber", async () => {
    for (let i = 0; i < 3; i++) {
      const res = await call(form(path, {}));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("You won't get the Example newsletter any more");
    }
    expect(await rows()).toEqual([{ list_key: "news", lm_id: 42, lm_uuid: UUID }]);
  });

  it("accepts an RFC 8058 one-click POST from a mail client", async () => {
    expect((await call(form(path, { "List-Unsubscribe": "One-Click" }))).status).toBe(200);
    expect(await rows()).toHaveLength(1);
  });

  it("404s an unknown list or a malformed id or uuid", async () => {
    expect((await call(new Request(`${BASE}/u/nope/42/${UUID}`))).status).toBe(404);
    expect((await call(new Request(`${BASE}/u/news/abc/${UUID}`))).status).toBe(404);
    expect((await call(form("/u/news/42/not-a-uuid-at-all-not-a-uuid-at-all-x", {}))).status).toBe(404);
  });

  it("404s an id Listmonk couldn't have issued, and records nothing", async () => {
    for (const id of ["0", "2147483648", "99999999999"]) expect((await call(form(`/u/news/${id}/${UUID}`, {}))).status).toBe(404);
    expect(await rows()).toHaveLength(0);
    expect((await call(form(`/u/news/2147483647/${UUID}`, {}))).status).toBe(200);
    expect(await rows()).toEqual([{ list_key: "news", lm_id: 2147483647, lm_uuid: UUID }]);
  });

  it("limits unsubscribe requests per connection, high enough for a mail provider's one-click posts", async () => {
    for (let i = 1; i <= 200; i++) expect((await call(form(`/u/news/${i}/${UUID}`, {}, "198.51.100.30"))).status).toBe(200);
    expect((await call(form(`/u/news/999/${UUID}`, {}, "198.51.100.30"))).status).toBe(429);
  });

  it("refuses an oversized body", async () => {
    expect((await call(form(path, { pad: "x".repeat(20_000) }))).status).toBe(413);
  });
});
