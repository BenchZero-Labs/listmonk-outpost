// What waits for the home sync besides confirmed signups: unsubscribe requests, bounces and relay unsubscribes,
// and the sync's view of all of it.
import type { Env } from "../config";
import { now } from "../util";
import { heldToday } from "./ratelimit";

const SYNC_BATCH = 500;

export async function recordUnsubscribe(env: Env, listKey: string, lmId: number, lmUuid: string) {
  await env.DB.prepare("INSERT OR IGNORE INTO unsubs (id, list_key, lm_id, lm_uuid, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), listKey, lmId, lmUuid, now())
    .run();
}

// Providers deliver an event again when our answer got lost, for up to about 28 hours. By then the sync may have
// collected the first copy and deleted it, so the event's id is remembered for 3 days (the purge clears it).
const SEEN_HOURS = 72;
async function storeOnce(env: Env, source: string, eventId: string, sql: string, values: unknown[]) {
  const seen = `seen:${source}:${eventId}`;
  await env.DB.batch([
    env.DB.prepare(`${sql} WHERE NOT EXISTS (SELECT 1 FROM rate WHERE key = ?)`).bind(...values, seen),
    env.DB.prepare("INSERT OR IGNORE INTO rate (key, window, count) VALUES (?, ?, 1)").bind(seen, Math.floor(now() / 3600) + SEEN_HOURS),
  ]);
}

export async function recordBounce(
  env: Env,
  e: { source: string; eventId: string; email: string; type: string; campaignUuid: string | null; event: string; messageId: string | null; occurredAt: number },
) {
  await storeOnce(env, e.source, e.eventId,
    "INSERT OR IGNORE INTO bounces (id, source, event_id, email, type, campaign_uuid, event, message_id, occurred_at, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?",
    [crypto.randomUUID(), e.source, e.eventId, e.email, e.type, e.campaignUuid, e.event, e.messageId, e.occurredAt, now()]);
}

export async function recordRelayUnsubscribe(env: Env, e: { source: string; eventId: string; email: string; messageId: string | null; occurredAt: number }) {
  await storeOnce(env, e.source, e.eventId,
    "INSERT OR IGNORE INTO relay_unsubs (id, event_id, email, message_id, occurred_at, created_at) SELECT ?, ?, ?, ?, ?, ?",
    [crypto.randomUUID(), e.eventId, e.email, e.messageId, e.occurredAt, now()]);
}

/** Everything waiting for the home sync, up to SYNC_BATCH of each kind. */
export async function pendingEvents(env: Env) {
  const [signups, unsubs, bounces, relayUnsubs, sendFailures] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id, list_key AS list, email, name, created_at AS signed_up_at, confirmed_at FROM signups WHERE status = 'confirmed' ORDER BY confirmed_at LIMIT ?",
    ).bind(SYNC_BATCH),
    env.DB.prepare(
      "SELECT id, list_key AS list, lm_id AS subscriber_id, lm_uuid AS subscriber_uuid, created_at AS requested_at FROM unsubs ORDER BY created_at LIMIT ?",
    ).bind(SYNC_BATCH),
    env.DB.prepare("SELECT id, source, email, type, campaign_uuid, event, message_id, occurred_at FROM bounces ORDER BY occurred_at LIMIT ?").bind(SYNC_BATCH),
    env.DB.prepare("SELECT id, email, message_id, occurred_at FROM relay_unsubs ORDER BY occurred_at LIMIT ?").bind(SYNC_BATCH),
    // Confirmation emails that couldn't be sent. Report only (no ack): the sync job logs them, the 7-day purge removes them.
    // The address's domain only, not the address.
    env.DB.prepare(
      "SELECT id, list_key AS list, substr(email, instr(email, '@') + 1) AS domain, send_attempts AS attempts, send_error AS error, send_started_at AS last_try_at FROM signups WHERE status = 'pending' AND send_status = 'failed' ORDER BY created_at LIMIT ?",
    ).bind(SYNC_BATCH),
  ]);
  return {
    confirm_cap_held_today: await heldToday(env),
    signups: signups.results,
    unsubscribes: unsubs.results,
    bounces: bounces.results,
    relay_unsubscribes: relayUnsubs.results,
    send_failures: sendFailures.results,
  };
}

export interface Ack {
  signups: string[];
  unsubscribes: string[];
  bounces: string[];
  relay_unsubscribes: string[];
}

/** Deletes what the home sync has applied. A signup is only deleted once it's confirmed. */
export async function acknowledge(env: Env, a: Ack) {
  const stmts: D1PreparedStatement[] = [
    ...a.signups.map((id) => env.DB.prepare("DELETE FROM signups WHERE id = ? AND status = 'confirmed'").bind(id)),
    ...a.unsubscribes.map((id) => env.DB.prepare("DELETE FROM unsubs WHERE id = ?").bind(id)),
    ...a.bounces.map((id) => env.DB.prepare("DELETE FROM bounces WHERE id = ?").bind(id)),
    ...a.relay_unsubscribes.map((id) => env.DB.prepare("DELETE FROM relay_unsubs WHERE id = ?").bind(id)),
  ];
  if (stmts.length) await env.DB.batch(stmts);
}
