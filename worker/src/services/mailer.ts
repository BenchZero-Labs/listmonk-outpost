export interface Mail {
  from: string; // "Name <addr@example.com>"
  to: string;
  subject: string;
  text: string;
  html: string;
  // Same key for retries of the same message, so the relay can drop duplicates (Lettermint and Resend: 24 h).
  idempotencyKey?: string;
}

export interface MailerEnv {
  MAILER: string;
  MAILER_API_KEY?: string;
  // Lettermint route id/slug for these confirmation emails (the transactional route). Needed because the
  // project's default route is the broadcast one, which Listmonk's SMTP preset relies on for newsletters.
  MAILER_ROUTE?: string;
}

/**
 * A failed send. `permanent` means sending again won't help (the relay rejected the message itself, e.g. a bad
 * address); anything else (5xx, 408, 429, network) is worth retrying later.
 */
export class MailError extends Error {
  constructor(message: string, readonly permanent: boolean) {
    super(message);
  }
}

const TIMEOUT = 10_000;

// Only the status is kept: provider error bodies can repeat the recipient's address, and this message is stored and
// passed to the sync job. The body goes to the Worker's own log for debugging. 401/403 mean a key or account problem
// on our side, which will be fixed, so those are retried too.
async function check(res: Response, provider: string, alsoRetry: number[] = []): Promise<void> {
  if (res.ok) return;
  const retryable = [401, 403, 408, 429, ...alsoRetry];
  const permanent = res.status >= 400 && res.status < 500 && !retryable.includes(res.status);
  console.error(`${provider} send failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  throw new MailError(`${provider} send failed: HTTP ${res.status}`, permanent);
}

// One case per mail provider. README "Using another mail provider" has a stub to start from.
export async function sendMail(env: MailerEnv, mail: Mail): Promise<void> {
  switch (env.MAILER) {
    case "log":
      console.log(`[mail:log] to=${mail.to} subject=${mail.subject}\n${mail.text}`);
      return;

    case "lettermint": {
      // https://lettermint.co/docs/api-reference/sending/send (202 + message_id on success)
      const res = await fetch("https://api.lettermint.co/v1/send", {
        method: "POST",
        signal: AbortSignal.timeout(TIMEOUT),
        headers: {
          "x-lettermint-token": env.MAILER_API_KEY ?? "",
          "content-type": "application/json",
          accept: "application/json",
          ...(mail.idempotencyKey ? { "idempotency-key": mail.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          ...(env.MAILER_ROUTE ? { route: env.MAILER_ROUTE } : {}),
          from: mail.from,
          to: [mail.to],
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
          tag: "signup-confirm",
        }),
      });
      return check(res, "lettermint");
    }

    case "resend": {
      // https://resend.com/docs/api-reference/emails/send-email. A request without a User-Agent is refused, and
      // Workers don't send one themselves. 409 is a clash over the idempotency key; the next try has a new key.
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        signal: AbortSignal.timeout(TIMEOUT),
        headers: {
          authorization: `Bearer ${env.MAILER_API_KEY ?? ""}`,
          "content-type": "application/json",
          "user-agent": "listmonk-outpost",
          ...(mail.idempotencyKey ? { "idempotency-key": mail.idempotencyKey } : {}),
        },
        body: JSON.stringify({ from: mail.from, to: [mail.to], subject: mail.subject, html: mail.html, text: mail.text }),
      });
      return check(res, "resend", [409]);
    }

    default:
      throw new MailError(`Unknown MAILER "${env.MAILER}"`, true);
  }
}
