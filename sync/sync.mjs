// Pulls confirmed signups, unsubscribes and bounces from the outpost and applies them to Listmonk.
// Home only calls out: nothing on the internet can reach Listmonk or this job.
//
// Each item's outcome is saved in STATE_DIR before the ack, so an item handed back again (a lost ack) is acked
// without being applied twice. If Listmonk is down, throttling or refusing the API user, the run stops and nothing
// counts against the items. An item Listmonk itself rejects is tried again next run; after MAX_ATTEMPTS a signup or
// bounce is parked in parked.jsonl and acked, so one bad item can't block the rest. Unsubscribes are never parked:
// they stay in the outpost and are logged as stuck until they go through.
import { readFile, writeFile, appendFile, rename, mkdir } from "node:fs/promises";
import { join } from "node:path";

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === "") throw new Error(`${k} is not set`);
  return v;
};
const OUTPOST_URL = env("OUTPOST_URL").replace(/\/+$/, "");
const OUTPOST_TOKEN = env("OUTPOST_TOKEN");
const LISTMONK_URL = env("LISTMONK_URL", "http://app:9000").replace(/\/+$/, "");
const LISTMONK_AUTH = "Basic " + Buffer.from(`${env("LISTMONK_API_USER")}:${env("LISTMONK_API_TOKEN")}`).toString("base64");
const LISTS = JSON.parse(env("LISTS")); // {"news": 3}: outpost list key -> Listmonk list id
const STATE_DIR = env("STATE_DIR", "/data");
// Optional: a Cloudflare Access service token, for an outpost with an Access rule in front of /sync/*.
const { ACCESS_CLIENT_ID, ACCESS_CLIENT_SECRET } = process.env;
if (!ACCESS_CLIENT_ID !== !ACCESS_CLIENT_SECRET) throw new Error("ACCESS_CLIENT_ID and ACCESS_CLIENT_SECRET go together: set both or neither");
const ACCESS = ACCESS_CLIENT_ID ? { "cf-access-client-id": ACCESS_CLIENT_ID, "cf-access-client-secret": ACCESS_CLIENT_SECRET } : {};
const INTERVAL_MINUTES = Number(env("INTERVAL_MINUTES", "60"));
if (!Number.isFinite(INTERVAL_MINUTES) || INTERVAL_MINUTES < 1) throw new Error("INTERVAL_MINUTES must be a number, 1 or more");
const INTERVAL = INTERVAL_MINUTES * 60_000;
const MAX_ATTEMPTS = 5;
const KEEP_MS = 30 * 24 * 3600_000;
const MAX_ID = 2_147_483_647; // Listmonk's subscriber ids are 32-bit
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

for (const [k, v] of Object.entries(LISTS)) if (!Number.isInteger(v)) throw new Error(`LISTS: '${k}' needs a Listmonk list id`);

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- state ----------

const statePath = join(STATE_DIR, "state.json");
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
async function loadState() {
  let text;
  try {
    text = await readFile(statePath, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { items: {}, reported: {} };
    throw e;
  }
  try {
    const s = JSON.parse(text);
    if (isRecord(s?.items) && isRecord(s.reported)) return s;
  } catch {
    // not JSON: handled below
  }
  // Damaged, say by a full disk or a power cut. Failing every run would stop unsubscribes going through, so set it
  // aside and start afresh. At worst an item whose ack was lost is applied a second time.
  const aside = `${statePath}.damaged-${Date.now()}`;
  await rename(statePath, aside);
  log(`state.json was damaged: moved to ${aside}, starting with an empty one`);
  return { items: {}, reported: {} };
}
async function saveState(s) {
  const cutoff = Date.now() - KEEP_MS;
  for (const [id, v] of Object.entries(s.items)) if (v.at < cutoff) delete s.items[id];
  for (const [id, at] of Object.entries(s.reported)) if (at < cutoff) delete s.reported[id];
  await writeFile(statePath + ".tmp", JSON.stringify(s), { flush: true }); // on disk before it replaces the old one
  await rename(statePath + ".tmp", statePath);
}

// ---------- HTTP ----------

// `transient` errors may say nothing about the item (the service is down, slow or overloaded): no answer, a timeout,
// a 5xx or 429. `status` is the HTTP status, or 0 when there was no answer.
class HttpError extends Error {
  constructor(message, transient, status = 0) {
    super(message);
    this.transient = transient;
    this.status = status;
  }
}
// 401 or 403: the API user's token or role is wrong. An operator's mistake, never an item's.
const refused = (e) => e.status === 401 || e.status === 403;

async function call(base, auth, method, path, body, allowed = [], extra = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: { authorization: auth, ...extra, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new HttpError(`${method} ${path}: ${e.cause?.code ?? e.name}`, true);
  }
  const text = await res.text();
  if (!res.ok && !allowed.includes(res.status)) {
    throw new HttpError(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`, res.status >= 500 || res.status === 429, res.status);
  }
  return { status: res.status, data: res.ok && text ? JSON.parse(text) : null };
}
const outpost = (m, p, b) => call(OUTPOST_URL, `Bearer ${OUTPOST_TOKEN}`, m, p, b, [], ACCESS);
const listmonk = (m, p, b, allowed) => call(LISTMONK_URL, LISTMONK_AUTH, m, p, b, allowed);

// A read that goes through Listmonk's database and needs the API user's role. /api/health proves neither: it
// answers 200 whenever the process is up.
const readSubscribers = () => listmonk("GET", "/api/subscribers?per_page=1");
async function stillWorking() {
  try {
    await readSubscribers();
    return true;
  } catch {
    return false;
  }
}

function listId(key) {
  if (!Object.hasOwn(LISTS, key)) throw new Error(`list '${key}' isn't in LISTS`);
  return LISTS[key];
}

async function findId(email) {
  // Plain search, then an exact match: the API user doesn't need the broad subscribers:sql_query permission.
  // Listmonk only searches the lists the API user's role covers, and a search can match many addresses, so page on.
  const want = email.trim().toLowerCase();
  for (let page = 1; ; page++) {
    const r = await listmonk("GET", `/api/subscribers?per_page=100&page=${page}&search=${encodeURIComponent(want)}`);
    const results = r.data.data.results ?? [];
    const hit = results.find((s) => s.email.toLowerCase() === want);
    if (hit) return hit.id;
    if (results.length < 100 || page * 100 >= (r.data.data.total ?? 0)) return null;
  }
}

// ---------- applying items ----------
// Returns true (applied) or false (nothing to do), both acked, or { park: reason } to park and ack it at once.

async function apply(kind, it) {
  switch (kind) {
    case "signups": {
      const lid = listId(it.list);
      const iso = (t) => (t ? new Date(t * 1000).toISOString() : null);
      const created = await listmonk("POST", "/api/subscribers", {
        email: it.email,
        name: it.name?.trim() || it.email.split("@")[0],
        status: "enabled",
        lists: [lid],
        preconfirm_subscriptions: true,
        attribs: { signed_up_at: iso(it.signed_up_at), confirmed_at: iso(it.confirmed_at), source: "outpost" },
      }, [409]);
      if (created.status !== 409) return true;
      const id = await findId(it.email);
      if (id === null) throw new Error("Listmonk says the subscriber exists but the search didn't find them");
      await listmonk("PUT", "/api/subscribers/lists", { ids: [id], action: "add", target_list_ids: [lid], status: "confirmed" });
      return true;
    }
    case "unsubscribes": {
      const lid = listId(it.list);
      const id = Number(it.subscriber_id);
      const uuid = String(it.subscriber_uuid);
      // A made-up link: the id must be one Listmonk could have issued and the other half a uuid. Nothing to do.
      if (!Number.isInteger(id) || id < 1 || id > MAX_ID || !UUID_RE.test(uuid)) return false;
      // Listmonk answers an unknown id with 400 (not 404), and 403 when the subscriber isn't on a list this API user
      // covers. Either way the link doesn't belong to anyone this job can unsubscribe.
      const r = await listmonk("GET", `/api/subscribers/${id}`, null, [400, 403, 404]);
      // Only if the id and uuid belong together, so a made-up link can't unsubscribe someone else.
      if (r.data?.data?.uuid?.toLowerCase() !== uuid.toLowerCase()) return false;
      await listmonk("PUT", "/api/subscribers/lists", { ids: [id], action: "unsubscribe", target_list_ids: [lid] });
      return true;
    }
    case "bounces": {
      // Needs bounce processing on in Listmonk (Settings > Bounces) and webhooks:post_bounce on the API user.
      const meta = JSON.stringify({ event: it.event, message_id: it.message_id, occurred_at: it.occurred_at });
      await listmonk("POST", "/webhooks/bounce", {
        email: it.email,
        ...(it.campaign_uuid ? { campaign_uuid: it.campaign_uuid } : {}),
        source: it.source ?? "outpost",
        type: it.type,
        meta,
      });
      return true;
    }
    case "relay_unsubscribes": {
      const id = await findId(it.email);
      // Kept on record rather than dropped: an unsubscribe that couldn't be matched is worth a look.
      if (id === null) return { park: "no subscriber with this address on the lists the API user can see" };
      await listmonk("PUT", "/api/subscribers/lists", { ids: [id], action: "unsubscribe", target_list_ids: Object.values(LISTS) });
      return true;
    }
  }
  throw new Error(`unknown kind ${kind}`);
}

// ---------- one run ----------

const KINDS = ["signups", "unsubscribes", "bounces", "relay_unsubscribes"];
const NEVER_PARK = new Set(["unsubscribes", "relay_unsubscribes"]);

async function park(kind, it, reason) {
  await appendFile(join(STATE_DIR, "parked.jsonl"), JSON.stringify({ kind, item: it, error: reason, at: new Date().toISOString() }) + "\n");
}

async function run() {
  const state = await loadState();
  // Listmonk down: skip the whole run, so nothing is counted against the items.
  await listmonk("GET", "/api/health");
  // Checked up front, so that a 403 for one subscriber's lookup later means "not on a list this user covers" and
  // not "the role is wrong".
  try {
    await readSubscribers();
  } catch (e) {
    if (refused(e)) throw new Error(`Listmonk refused the API user (HTTP ${e.status}): check its token, and that its role has subscribers:get`);
    throw e;
  }
  const events = (await outpost("GET", "/sync/events")).data;
  const ack = Object.fromEntries(KINDS.map((k) => [k, []]));
  const n = { applied: 0, again: 0, dropped: 0, failed: 0, parked: 0, stuck: 0 };
  let stopped = null;

  items: for (const kind of KINDS) {
    for (const it of events[kind] ?? []) {
      const rec = state.items[it.id] ?? { attempts: 0 };
      if (rec.done) {
        ack[kind].push(it.id); // done before, the ack was lost
        n.again++;
        continue;
      }
      try {
        const out = await apply(kind, it);
        rec.done = true;
        rec.at = Date.now();
        if (out?.park) {
          await park(kind, it, out.park);
          log(`${kind} ${it.id} parked: ${out.park}`);
          n.parked++;
        } else {
          if (!out) n.dropped++;
          n.applied++;
        }
        ack[kind].push(it.id);
      } catch (e) {
        if (refused(e)) {
          // Stop, and count nothing: fixing the role or token is what makes this item go through.
          stopped = `Listmonk refused the API user, so check its token and role: ${e.message}`;
          break items;
        }
        // If Listmonk is throttling or has stopped working, leave this and everything after it for the next run.
        // If it still answers, the fault is this item's (say a value Listmonk chokes on), so it counts like any
        // other rejection and the run carries on: one bad item can't hold up the rest.
        if (e.transient && (e.status === 429 || !(await stillWorking()))) {
          stopped = `Listmonk isn't answering properly: ${e.message}`;
          break items;
        }
        rec.attempts++;
        rec.at = Date.now();
        rec.error = String(e.message).slice(0, 500);
        n.failed++;
        log(`${kind} ${it.id} failed (attempt ${rec.attempts}): ${rec.error}`);
        if (rec.attempts >= MAX_ATTEMPTS) {
          if (NEVER_PARK.has(kind)) {
            n.stuck++;
            log(`STUCK: ${kind} ${it.id} has failed ${rec.attempts} times and stays in the outpost until it goes through`);
          } else {
            await park(kind, it, rec.error); // kept here for a person to look at; the outpost can delete its copy
            rec.done = true;
            n.parked++;
            ack[kind].push(it.id);
          }
        }
      }
      state.items[it.id] = rec;
      await saveState(state); // outcome saved before the ack
    }
  }
  if (stopped) log(`run stopped early. ${stopped}`);

  // The outpost's overall cap on confirmation emails was reached: those readers saw the usual page and their email
  // goes out once the cap allows.
  const held = Number(events.confirm_cap_held_today ?? 0);
  const today = new Date().toISOString().slice(0, 10);
  const seen = state.held?.day === today ? state.held.count : 0;
  if (held > seen) {
    log(`CAP: ${held} signup(s) today had their confirmation email held back by the outpost's cap (CONFIRM_LIMIT_HOUR / _DAY / _MONTH); it is sent once the cap allows`);
    state.held = { day: today, count: held };
  }

  for (const f of events.send_failures ?? []) {
    if (state.reported[f.id]) continue;
    log(`confirmation email to an address at ${f.domain} could not be sent after ${f.attempts} attempts: ${f.error}`);
    state.reported[f.id] = Date.now();
  }
  await saveState(state);

  if (KINDS.some((k) => ack[k].length)) await outpost("POST", "/sync/ack", ack);
  log(`applied ${n.applied} (dropped ${n.dropped} with nothing to do), acked again ${n.again}, failed ${n.failed}, parked ${n.parked}, stuck ${n.stuck}`);
}

await mkdir(STATE_DIR, { recursive: true });
const once = process.argv.includes("--once");
for (;;) {
  try {
    await run();
  } catch (e) {
    log(`sync run failed: ${e.message}`);
    if (once) process.exit(1);
  }
  if (once) break;
  await new Promise((r) => setTimeout(r, INTERVAL));
}
