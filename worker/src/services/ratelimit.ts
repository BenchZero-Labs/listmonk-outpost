// Counters in D1's rate table. rate.window is the hour after which the purge may delete a row (two hours later).
import { intVar, type Env } from "../config";
import { now, sha256Hex } from "../util";

const hourNow = () => Math.floor(now() / 3600);

// IPv6 users usually get a whole /64, so count the /64 rather than each address. An IPv4 address written in
// IPv6 form (::ffff:192.0.2.1) is counted as the IPv4 address, not lumped in with every other one.
export function ipKey(ip: string): string {
  const mapped = ip.toLowerCase().match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

async function bump(env: Env, key: string, window: number): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO rate (key, window, count) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count",
  )
    .bind(key, window)
    .first<{ count: number }>();
  return row?.count ?? 1;
}

// Only a salted hash of the address is stored, never the address.
const ipRateKey = (env: Env, ip: string, scope: string) => sha256Hex(`${env.IP_SALT}:${scope}:${ipKey(ip)}:${hourNow()}`);

/** Counts one request from this connection in this hour; false once it's over `limit`. */
export async function underIpLimit(env: Env, ip: string, scope: string, limit: number): Promise<boolean> {
  return (await bump(env, await ipRateKey(env, ip, scope), hourNow())) <= limit;
}

/** The same per UTC day, for limits that an hourly one alone would let through 24 times over. */
export async function underIpDayLimit(env: Env, ip: string, scope: string, limit: number): Promise<boolean> {
  const day = Math.floor(hourNow() / 24);
  return (await bump(env, await sha256Hex(`${env.IP_SALT}:${scope}:day:${ipKey(ip)}:${day}`), (day + 1) * 24)) <= limit;
}

/** How many have been counted from this connection this hour, without counting another. */
export async function ipCount(env: Env, ip: string, scope: string): Promise<number> {
  const row = await env.DB.prepare("SELECT count FROM rate WHERE key = ?").bind(await ipRateKey(env, ip, scope)).first<{ count: number }>();
  return row?.count ?? 0;
}

const heldKey = (day: number) => `cap:held:${day}`;

interface Allowance {
  key: string;
  window: number; // the hour after which the purge may delete the counter
  limit: number;
}

// Confirmation emails allowed across everyone: per hour, per UTC day and per UTC calendar month.
function allowances(env: Env): Allowance[] {
  const hour = hourNow();
  const day = Math.floor(hour / 24);
  const d = new Date(hour * 3_600_000);
  const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 3_600_000;
  return [
    { key: `cap:hour:${hour}`, window: hour, limit: intVar(env.CONFIRM_LIMIT_HOUR, 20) },
    { key: `cap:day:${day}`, window: (day + 1) * 24, limit: intVar(env.CONFIRM_LIMIT_DAY, 50) },
    { key: `cap:month:${d.getUTCFullYear()}-${d.getUTCMonth() + 1}`, window: monthEnd, limit: intVar(env.CONFIRM_LIMIT_MONTH, 150) },
  ];
}

/**
 * Takes one confirmation email out of the hourly, daily and monthly allowances. Returns the counters to give back
 * if the email isn't delivered after all, or null (taking nothing) when an allowance is used up.
 */
export async function takeSendCap(env: Env): Promise<string[] | null> {
  const all = allowances(env);
  const keys = all.map((a) => a.key);
  // Look before counting: when the cap is reached, most requests then cost a read and no writes.
  const used = await env.DB.prepare("SELECT key, count FROM rate WHERE key IN (?, ?, ?)").bind(...keys).all<{ key: string; count: number }>();
  const spent = (a: Allowance, n: number) => n > a.limit;
  if (all.some((a) => spent(a, (used.results.find((r) => r.key === a.key)?.count ?? 0) + 1))) return null;
  const counts: number[] = [];
  for (const a of all) counts.push(await bump(env, a.key, a.window));
  if (!all.some((a, i) => spent(a, counts[i]))) return keys;
  await giveBackSendCap(env, keys); // another request took the last one in between
  return null;
}

/** Gives an allowance back: the email it was taken for wasn't delivered, so it mustn't count. */
export async function giveBackSendCap(env: Env, keys: string[]): Promise<void> {
  await env.DB.batch(keys.map((k) => env.DB.prepare("UPDATE rate SET count = count - 1 WHERE key = ? AND count > 0").bind(k)));
}

/** Counts a signup whose confirmation email has to wait for the cap, for the sync job's report. */
export async function countHeld(env: Env): Promise<void> {
  const day = Math.floor(hourNow() / 24);
  await bump(env, heldKey(day), (day + 1) * 24);
  console.error("confirmation email cap reached; this signup's email waits until the cap allows it");
}

/** Signups whose confirmation email was held back by the cap so far today (UTC). They are sent as the cap allows. */
export async function heldToday(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT count FROM rate WHERE key = ?").bind(heldKey(Math.floor(hourNow() / 24))).first<{ count: number }>();
  return row?.count ?? 0;
}
