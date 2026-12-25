// The signups table: pending signups with their confirmation links, until the home sync collects the confirmed ones.
// Links are stored only as SHA-256 hashes.
import { PENDING_TTL, type Env } from "../config";
import { MAX_ATTEMPTS, MAX_SENDS, RESEND_GAP, SENDING_LEASE, type SignupRow } from "../rules";

export const HELD = "waiting for the confirmation email cap";

export async function findSignup(env: Env, listKey: string, email: string) {
  return env.DB.prepare(
    "SELECT id, status, last_sent_at, send_count, send_status, send_started_at, send_attempts FROM signups WHERE list_key = ? AND email = ?",
  )
    .bind(listKey, email)
    .first<SignupRow & { id: string }>();
}

/** Adds a pending signup with a send round under way. False if the address is already there: another request got in first. */
export async function insertSignup(env: Env, id: string, listKey: string, email: string, name: string, tokenHash: string, t: number): Promise<boolean> {
  const res = await env.DB.prepare(
    "INSERT OR IGNORE INTO signups (id, list_key, email, name, token_hash, status, created_at, last_sent_at, send_count, send_status, send_started_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, 0, 'sending', ?)",
  )
    .bind(id, listKey, email, name, tokenHash, t, t)
    .run();
  return res.meta.changes > 0;
}

/**
 * Claims a signup for another send round, with a new link. The previous link keeps working until its own 7 days are
 * up. The rules are mayResend's, checked again inside the one UPDATE: of several requests for the same address at
 * the same moment, only the first still matches. False if this one lost.
 */
export async function renewSignup(env: Env, id: string, tokenHash: string, t: number): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE signups SET prev_token_hash = token_hash, prev_token_expires = created_at + ?, token_hash = ?, created_at = ?, send_status = 'sending', send_started_at = ?, send_fails = 0
     WHERE id = ? AND status = 'pending'
       AND NOT (send_status = 'sending' AND COALESCE(send_started_at, 0) > ?)
       AND (last_sent_at = 0 OR last_sent_at <= ?)
       AND send_count < ? AND send_attempts < ?`,
  )
    .bind(PENDING_TTL, tokenHash, t, t, id, t - SENDING_LEASE, t - RESEND_GAP, MAX_SENDS, MAX_ATTEMPTS)
    .run();
  return res.meta.changes > 0;
}

/** No allowance left for this round: the signup waits, and the cron sends its email once the cap allows. */
export async function holdForCap(env: Env, id: string, t: number) {
  await env.DB.prepare("UPDATE signups SET send_status = 'retry', next_send_at = ?, send_error = ? WHERE id = ?").bind(t, HELD, id).run();
}

/** Confirms the pending signup this link belongs to, if the link is in date. True if one was confirmed now. */
export async function confirmByToken(env: Env, hash: string, t: number): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE signups SET status = 'confirmed', confirmed_at = ? WHERE status = 'pending' AND ((token_hash = ? AND created_at >= ?) OR (prev_token_hash = ? AND prev_token_expires >= ?))",
  )
    .bind(t, hash, t - PENDING_TTL, hash, t)
    .run();
  return res.meta.changes > 0;
}

export async function alreadyConfirmed(env: Env, hash: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM signups WHERE (token_hash = ? OR prev_token_hash = ?) AND status = 'confirmed'").bind(hash, hash).first());
}

export async function markSent(env: Env, id: string, t: number) {
  await env.DB.prepare(
    "UPDATE signups SET send_status = 'sent', last_sent_at = ?, send_count = send_count + 1, send_attempts = send_attempts + 1, send_fails = 0, send_error = NULL, next_send_at = NULL WHERE id = ?",
  )
    .bind(t, id)
    .run();
}

export async function sendFails(env: Env, id: string): Promise<number> {
  return (await env.DB.prepare("SELECT send_fails FROM signups WHERE id = ?").bind(id).first<{ send_fails: number }>())?.send_fails ?? 0;
}

/** Records a round that didn't send: retried by the cron at `next`, or "failed" (given up) when `next` is null. */
export async function markNotSent(env: Env, id: string, error: string, next: number | null) {
  await env.DB.prepare("UPDATE signups SET send_status = ?, send_attempts = send_attempts + 1, send_fails = send_fails + 1, send_error = ?, next_send_at = ? WHERE id = ?")
    .bind(next ? "retry" : "failed", error.slice(0, 500), next, id)
    .run();
}

/** Pending signups whose retry is due, plus any round that died mid-send (still "sending" after the lease). */
export async function dueForRetry(env: Env, t: number, lease: number, limit: number) {
  const due = await env.DB.prepare(
    `SELECT id, list_key, email FROM signups WHERE status = 'pending' AND created_at >= ?
       AND ((send_status = 'retry' AND next_send_at <= ?) OR (send_status = 'sending' AND send_started_at < ?))
     ORDER BY created_at LIMIT ?`,
  )
    .bind(t - PENDING_TTL, t, t - lease, limit)
    .all<{ id: string; list_key: string; email: string }>();
  return due.results;
}

/** Claims a due signup for this run with a new link; false if another run got there first. */
export async function claimForRetry(env: Env, id: string, tokenHash: string, t: number, lease: number): Promise<boolean> {
  const res = await env.DB.prepare(
    "UPDATE signups SET prev_token_hash = token_hash, prev_token_expires = created_at + ?, token_hash = ?, send_status = 'sending', send_started_at = ? WHERE id = ? AND status = 'pending' AND (send_status = 'retry' OR (send_status = 'sending' AND send_started_at < ?))",
  )
    .bind(PENDING_TTL, tokenHash, t, id, t - lease)
    .run();
  return res.meta.changes > 0;
}
