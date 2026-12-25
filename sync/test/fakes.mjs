// A fake outpost and a fake Listmonk API on local ports, for running sync.mjs against. Each test sets `state` to
// decide how they answer, then reads back what was asked.
import http from "node:http";

export const state = {
  listmonkUp: true,
  // "500": creating a subscriber fails while reads still work | "400" | "unsub400" | "dbdown": every subscriber call
  // after the run's first read fails | "forbidden": the role can't read subscribers | "write403": it can't add them
  fail: null,
  forbiddenIds: [], // subscriber ids outside the lists the API user's role covers
  events: {},
  acked: [],
  subscribers: [], // { id, uuid, email }
  calls: [],
  reads: 0,
};

export function reset(over = {}) {
  Object.assign(state, { listmonkUp: true, fail: null, forbiddenIds: [], events: {}, acked: [], subscribers: [], calls: [], reads: 0 }, over);
}

function body(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b ? JSON.parse(b) : null));
  });
}

function send(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(data === undefined ? "" : JSON.stringify(data));
}

const outpost = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  state.access = req.headers["cf-access-client-id"] && `${req.headers["cf-access-client-id"]}:${req.headers["cf-access-client-secret"]}`;
  if (u.pathname === "/sync/events") return send(res, 200, state.events);
  if (u.pathname === "/sync/ack") {
    const a = await body(req);
    state.acked.push(a);
    for (const k of Object.keys(a)) state.events[k] = (state.events[k] ?? []).filter((it) => !a[k].includes(it.id));
    return send(res, 200, { ok: true });
  }
  send(res, 404, {});
});

const listmonk = http.createServer(async (req, res) => {
  if (!state.listmonkUp) return req.socket.destroy();
  const u = new URL(req.url, "http://x");
  const b = await body(req);
  state.calls.push(`${req.method} ${u.pathname}${u.search}`);
  // Like Listmonk's own, the health check says nothing about the database or the API user. Each run starts with one.
  if (u.pathname === "/api/health") {
    state.reads = 0;
    return send(res, 200, { data: true });
  }
  const subscribers = u.pathname.startsWith("/api/subscribers");
  if (subscribers && state.fail === "dbdown" && state.reads++ > 0) return send(res, 500, { message: "db down" });
  if (subscribers && req.method === "GET" && state.fail === "forbidden") return send(res, 403, { message: "permission denied" });
  if (u.pathname === "/api/subscribers" && req.method === "POST") {
    if (state.fail === "write403") return send(res, 403, { message: "permission denied" });
    if (state.fail === "500") return send(res, 500, { message: "db down" });
    if (state.fail === "400") return send(res, 400, { message: "invalid email" });
    if (state.subscribers.some((s) => s.email === b.email)) return send(res, 409, { message: "exists" });
    state.subscribers.push({ id: state.subscribers.length + 1, uuid: crypto.randomUUID(), email: b.email });
    return send(res, 200, { data: {} });
  }
  if (u.pathname === "/api/subscribers" && req.method === "GET") {
    // 150 near-matches for any search, with the exact match (if there is one) on page 2.
    const q = u.searchParams.get("search");
    const page = Number(u.searchParams.get("page") ?? 1);
    const all = [...Array(150)].map((_, i) => ({ id: 1000 + i, email: `x${i}${q}` }));
    const real = state.subscribers.find((s) => s.email === q);
    if (real) all.splice(120, 0, real);
    return send(res, 200, { data: { results: all.slice((page - 1) * 100, page * 100), total: all.length } });
  }
  if (u.pathname.startsWith("/api/subscribers/") && req.method === "GET") {
    // As Listmonk 6.2 answers: 500 for an id past 32 bits, 403 outside the role's lists, 400 for an id it doesn't know.
    const id = Number(u.pathname.split("/").pop());
    if (id > 2147483647) return send(res, 500, { message: "value out of range for type integer" });
    if (state.forbiddenIds.includes(id)) return send(res, 403, { message: "permission denied" });
    const s = state.subscribers.find((x) => x.id === id);
    return s ? send(res, 200, { data: s }) : send(res, 400, { message: "Subscriber not found" });
  }
  if (u.pathname === "/api/subscribers/lists") {
    if (state.fail === "unsub400") return send(res, 400, { message: "nope" });
    return send(res, 200, { data: true });
  }
  if (u.pathname === "/webhooks/bounce") return send(res, 200, { data: true });
  send(res, 404, {});
});

export async function start() {
  await new Promise((r) => outpost.listen(0, "127.0.0.1", r));
  await new Promise((r) => listmonk.listen(0, "127.0.0.1", r));
  return { outpostUrl: `http://127.0.0.1:${outpost.address().port}`, listmonkUrl: `http://127.0.0.1:${listmonk.address().port}` };
}

export async function stop() {
  listmonk.closeAllConnections();
  outpost.closeAllConnections();
  await Promise.all([new Promise((r) => outpost.close(r)), new Promise((r) => listmonk.close(r))]);
}
