// Runs sync.mjs --once against the fakes. Run with: node --test sync/test/sync.test.mjs
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reset, start, state, stop } from "./fakes.mjs";

const SYNC = fileURLToPath(new URL("../sync.mjs", import.meta.url));
const U = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
let urls;
let stateDir;

function runOnce(extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SYNC, "--once"],
      {
        env: {
          PATH: process.env.PATH,
          OUTPOST_URL: urls.outpostUrl,
          OUTPOST_TOKEN: "t",
          LISTMONK_URL: urls.listmonkUrl,
          LISTMONK_API_USER: "u",
          LISTMONK_API_TOKEN: "p",
          LISTS: '{"news":3}',
          STATE_DIR: stateDir,
          ...extraEnv,
        },
      },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: stdout + stderr }),
    );
  });
}

const parked = async () =>
  (await readFile(join(stateDir, "parked.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const signup = (id, email) => ({ id, list: "news", email });
const unsub = (id, subscriber_id, subscriber_uuid) => ({ id, list: "news", subscriber_id, subscriber_uuid });

before(async () => (urls = await start()));
after(stop);
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "outpost-sync-"));
  reset();
});

describe("sync.mjs", () => {
  it("applies a signup and an unsubscribe, then acks them", async () => {
    reset({
      subscribers: [{ id: 1, uuid: U[2], email: "old@example.org" }],
      events: { signups: [signup(U[0], "a@example.org")], unsubscribes: [unsub(U[1], 1, U[2])] },
    });
    const r = await runOnce();
    assert.equal(r.code, 0);
    assert.match(r.out, /applied 2 /);
    assert.deepEqual(state.acked, [{ signups: [U[0]], unsubscribes: [U[1]], bounces: [], relay_unsubscribes: [] }]);
  });

  it("drops an unsubscribe whose id and uuid don't belong together", async () => {
    reset({ subscribers: [{ id: 1, uuid: U[2], email: "x@example.org" }], events: { unsubscribes: [unsub(U[1], 1, U[0])] } });
    const r = await runOnce();
    assert.match(r.out, /dropped 1/);
    assert.ok(!state.calls.some((c) => c.includes("/api/subscribers/lists")));
  });

  it("while Listmonk is down, counts nothing, acks nothing and parks nothing, then catches up", async () => {
    reset({ listmonkUp: false, events: { signups: [signup(U[0], "a@example.org")], unsubscribes: [unsub(U[1], 1, U[2])] } });
    for (let i = 0; i < 6; i++) {
      const r = await runOnce();
      assert.equal(r.code, 1);
      assert.match(r.out, /sync run failed: GET \/api\/health/);
    }
    assert.deepEqual(state.acked, []);
    assert.deepEqual(await parked(), []);
    state.listmonkUp = true;
    const r = await runOnce();
    assert.match(r.out, /applied 2 /);
  });

  it("stops the run without counting when Listmonk stops working mid-run", async () => {
    reset({ fail: "dbdown", events: { signups: [signup(U[0], "b@example.org")] } });
    for (let i = 0; i < 6; i++) assert.match((await runOnce()).out, /run stopped early\. Listmonk isn't answering properly/);
    assert.deepEqual(state.acked, []);
    assert.deepEqual(await parked(), []);
    state.fail = null;
    assert.match((await runOnce()).out, /applied 1 .*failed 0/);
  });

  it("counts a 5xx against the one item when Listmonk still answers, and carries on with the rest", async () => {
    reset({
      fail: "500",
      subscribers: [{ id: 1, uuid: U[2], email: "old@example.org" }],
      events: { signups: [signup(U[0], "b@example.org")], unsubscribes: [unsub(U[1], 1, U[2])] },
    });
    const r = await runOnce();
    assert.doesNotMatch(r.out, /run stopped early/);
    assert.match(r.out, /applied 1 .*failed 1/);
    assert.deepEqual(state.acked, [{ signups: [], unsubscribes: [U[1]], bounces: [], relay_unsubscribes: [] }]);
  });

  it("drops made-up unsubscribe links without asking Listmonk to change anything", async () => {
    reset({
      forbiddenIds: [9],
      subscribers: [{ id: 1, uuid: U[2], email: "x@example.org" }],
      events: {
        unsubscribes: [
          unsub("a1", 5, U[0]), // an id Listmonk doesn't know: it answers 400
          unsub("a2", 9, U[0]), // not on a list the API user covers: 403
          unsub("a3", 99999999999, U[0]), // past 32 bits: never sent to Listmonk
          unsub("a4", 1, "not-a-uuid"),
        ],
      },
    });
    const r = await runOnce();
    assert.match(r.out, /applied 4 \(dropped 4 /);
    assert.deepEqual(state.acked[0].unsubscribes, ["a1", "a2", "a3", "a4"]);
    assert.ok(!state.calls.some((c) => c.includes("99999999999") || c.includes("/api/subscribers/lists")));
  });

  it("stops before applying anything when Listmonk refuses the API user", async () => {
    reset({ fail: "forbidden", events: { signups: [signup(U[0], "a@example.org")], unsubscribes: [unsub(U[1], 1, U[2])] } });
    for (let i = 0; i < 6; i++) {
      const r = await runOnce();
      assert.equal(r.code, 1);
      assert.match(r.out, /sync run failed: Listmonk refused the API user \(HTTP 403\)/);
    }
    assert.deepEqual(state.acked, []);
    assert.deepEqual(await parked(), []);
  });

  it("stops the run, counting nothing, when the API user isn't allowed to write", async () => {
    reset({ fail: "write403", events: { signups: [signup(U[0], "a@example.org")] } });
    for (let i = 0; i < 6; i++) assert.match((await runOnce()).out, /run stopped early\. Listmonk refused the API user/);
    assert.deepEqual(state.acked, []);
    assert.deepEqual(await parked(), []);
  });

  it("parks a signup Listmonk keeps rejecting, on the fifth try", async () => {
    reset({ fail: "400", events: { signups: [signup(U[0], "bad@example.org")] } });
    for (let i = 0; i < 4; i++) assert.match((await runOnce()).out, /failed 1, parked 0/);
    assert.match((await runOnce()).out, /parked 1/);
    assert.equal((await parked())[0].kind, "signups");
    assert.deepEqual(state.acked.at(-1).signups, [U[0]]);
  });

  it("never parks an unsubscribe: it stays in the outpost and is logged as stuck", async () => {
    reset({ fail: "unsub400", subscribers: [{ id: 1, uuid: U[2], email: "c@example.org" }], events: { unsubscribes: [unsub(U[1], 1, U[2])] } });
    let stuck = false;
    for (let i = 0; i < 6; i++) stuck ||= /STUCK/.test((await runOnce()).out);
    assert.ok(stuck);
    assert.deepEqual(state.acked, []);
    assert.deepEqual(await parked(), []);
  });

  it("finds a relay unsubscribe on a later page of results, and parks one it can't match", async () => {
    reset({
      subscribers: [{ id: 7, uuid: U[2], email: "d@example.org" }],
      events: { relay_unsubscribes: [{ id: U[0], email: "d@example.org" }, { id: U[1], email: "nobody@example.org" }] },
    });
    const r = await runOnce();
    assert.match(r.out, /parked: no subscriber with this address/);
    assert.ok(state.calls.includes("GET /api/subscribers?per_page=100&page=2&search=d%40example.org"));
    assert.ok(state.calls.includes("PUT /api/subscribers/lists"));
    assert.deepEqual((await parked()).map((p) => p.item.email), ["nobody@example.org"]);
    assert.deepEqual(state.acked[0].relay_unsubscribes, [U[0], U[1]]);
  });

  it("acks again, without applying again, an item whose ack was lost", async () => {
    reset({ events: { bounces: [{ id: U[0], email: "e@example.org", type: "hard" }] } });
    await runOnce();
    state.events = { bounces: [{ id: U[0], email: "e@example.org", type: "hard" }] }; // the outpost hands it back
    const before = state.calls.filter((c) => c.includes("/webhooks/bounce")).length;
    assert.match((await runOnce()).out, /acked again 1/);
    assert.equal(state.calls.filter((c) => c.includes("/webhooks/bounce")).length, before);
  });

  it("logs confirmation emails held back by the outpost's cap once per rise", async () => {
    reset({ events: { confirm_cap_held_today: 3 } });
    assert.match((await runOnce()).out, /CAP: 3 signup/);
    assert.doesNotMatch((await runOnce()).out, /CAP:/);
    state.events = { confirm_cap_held_today: 5 };
    assert.match((await runOnce()).out, /CAP: 5 signup/);
  });

  it("sets a damaged state.json aside and carries on", async () => {
    for (const damaged of ['{"items":{"x', "null", '{"items":[]}', ""]) {
      await writeFile(join(stateDir, "state.json"), damaged);
      reset({ events: { signups: [signup(U[0], "a@example.org")] } });
      const r = await runOnce();
      assert.equal(r.code, 0);
      assert.match(r.out, /state\.json was damaged/);
      assert.deepEqual(state.acked[0].signups, [U[0]]);
    }
    assert.ok((await readdir(stateDir)).some((f) => f.startsWith("state.json.damaged-")));
    assert.ok(JSON.parse(await readFile(join(stateDir, "state.json"), "utf8")).items[U[0]].done);
  });

  it("sends a Cloudflare Access service token to the outpost when one is set, and refuses half of one", async () => {
    await runOnce({ ACCESS_CLIENT_ID: "id", ACCESS_CLIENT_SECRET: "secret" });
    assert.equal(state.access, "id:secret");
    await runOnce();
    assert.equal(state.access, undefined);
    assert.equal((await runOnce({ ACCESS_CLIENT_ID: "id" })).code, 1);
  });

  it("refuses a bad INTERVAL_MINUTES instead of looping without a pause", async () => {
    const r = await runOnce({ INTERVAL_MINUTES: "abc" });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /INTERVAL_MINUTES must be a number/);
  });
});

after(async () => rm(stateDir, { recursive: true, force: true }));
