// Sending confirmation emails, retrying the ones that didn't go, and the cron's purge.
import { KEEP, list, PENDING_TTL, site, type Env, type ListConfig } from "../config";
import { nextRetry, SENDING_LEASE } from "../rules";
import { now, randomToken, sha256Hex } from "../util";
import { confirmEmail } from "../views/confirm-email";
import { MailError, sendMail } from "./mailer";
import { giveBackSendCap, takeSendCap } from "./ratelimit";
import { claimForRetry, dueForRetry, markNotSent, markSent, sendFails } from "./signups";

const SEND_TRIES = [0, 1000, 3000]; // tries within one round: at once, then 1 s and 3 s later
const RETRY_BATCH = 20;

/**
 * One send round: up to three tries a few seconds apart, then the outcome is recorded. Delivered: counted (this is
 * what the resend limits count). Not delivered: retried by the cron on the RETRY_AFTER schedule, or marked "failed" when
 * the relay rejected the message itself or the schedule has run out. Failed ones are reported to the sync job by /sync/events.
 * `cap` is the allowance taken for this email (takeSendCap): it is given back if the email isn't delivered, so the
 * caps count emails that went out, not attempts.
 */
export async function deliver(env: Env, id: string, list: ListConfig, email: string, token: string, cap: string[]): Promise<void> {
  const msg = confirmEmail(list.name, `${env.PUBLIC_URL}/confirm?t=${token}`, site(env));
  // Log mode prints live links and addresses: local testing only.
  let error: MailError | null =
    env.MAILER === "log" && env.PUBLIC_URL.startsWith("https://") ? new MailError("MAILER=log is refused on a live address", true) : null;
  // One key per send round: the token is new each round, so a new round is a new email, while the tries within a
  // round (a timeout, then a retry) reuse the key and can't deliver twice.
  const idempotencyKey = `${id}-${(await sha256Hex(token)).slice(0, 16)}`;
  for (const wait of error ? [] : SEND_TRIES) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    try {
      await sendMail(env, { from: list.from, to: email, ...msg, idempotencyKey });
      error = null;
      break;
    } catch (e) {
      error = e instanceof MailError ? e : new MailError(String((e as Error)?.message ?? e), false);
      if (error.permanent) break;
    }
  }
  const t = now();
  if (!error) return markSent(env, id, t);
  await giveBackSendCap(env, cap);
  const next = nextRetry((await sendFails(env, id)) + 1, error.permanent, t);
  console.error(`confirmation email for ${id} not sent (${next ? "retry later" : "giving up"}): ${error.message}`);
  await markNotSent(env, id, error.message, next);
}

/**
 * Cron: signups whose retry is due or that were waiting for the cap, plus any round that died mid-send. A new link
 * each time; the last one still works. Stops as soon as the cap has nothing left: the rest stay due for the next run.
 */
export async function retrySends(env: Env): Promise<void> {
  const t = now();
  for (const s of await dueForRetry(env, t, SENDING_LEASE, RETRY_BATCH)) {
    const cfg = list(env, s.list_key);
    if (!cfg) continue;
    const cap = await takeSendCap(env);
    if (!cap) break;
    const token = randomToken();
    // Claim it first so a slow run can't overlap the next one.
    if (!(await claimForRetry(env, s.id, await sha256Hex(token), t, SENDING_LEASE))) {
      await giveBackSendCap(env, cap);
      continue;
    }
    await deliver(env, s.id, cfg, s.email, token, cap);
  }
}

/**
 * Deletes expired rows, so signups and bounce reports don't stay here for ever if the home sync stops collecting.
 * Unsubscribe requests are the exception: they are kept until the sync has collected them, because deleting one
 * means someone who asked to stop keeps getting email.
 */
export async function purge(env: Env): Promise<void> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM signups WHERE status = 'pending' AND created_at < ?").bind(t - PENDING_TTL),
    env.DB.prepare("DELETE FROM rate WHERE window < ?").bind(Math.floor(t / 3600) - 2),
    env.DB.prepare("DELETE FROM bounces WHERE created_at < ?").bind(t - KEEP),
    env.DB.prepare("DELETE FROM signups WHERE status = 'confirmed' AND confirmed_at < ?").bind(t - KEEP),
  ]);
}
