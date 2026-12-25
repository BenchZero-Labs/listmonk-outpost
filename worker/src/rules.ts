// Resend and retry rules for confirmation emails, kept apart from the handlers so they can be tested on their own.

export const RESEND_GAP = 10 * 60; // at most one confirmation email per 10 minutes per address
export const MAX_SENDS = 5; // and at most 5 delivered per pending signup
export const MAX_ATTEMPTS = 12; // and at most 12 send rounds per pending signup, delivered or not (a failing relay isn't hammered)
export const RETRY_AFTER = [15 * 60, 30 * 60, 3600, 2 * 3600, 4 * 3600]; // rounds the cron retries; ~8 h in all, then "failed"
export const SENDING_LEASE = 10 * 60; // a round still "sending" after this died with the Worker, so the cron picks it up

export interface SignupRow {
  status: string;
  last_sent_at: number;
  send_count: number;
  send_status: string;
  send_started_at: number | null;
  send_attempts: number;
}

/** Whether a new signup for an address already in D1 may send another confirmation email now. */
export function mayResend(row: SignupRow, t: number): boolean {
  if (row.status === "confirmed") return false;
  if (row.send_status === "sending" && t - (row.send_started_at ?? 0) < SENDING_LEASE) return false; // one is on its way
  if (row.last_sent_at > 0 && t - row.last_sent_at < RESEND_GAP) return false; // one arrived moments ago
  return row.send_count < MAX_SENDS && row.send_attempts < MAX_ATTEMPTS;
}

/** When the cron should try again after `fails` send rounds failed in a row, or null to give up ("failed"). */
export function nextRetry(fails: number, permanent: boolean, t: number): number | null {
  if (permanent || fails > RETRY_AFTER.length) return null;
  return t + RETRY_AFTER[fails - 1];
}
