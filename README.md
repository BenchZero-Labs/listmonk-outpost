# listmonk-outpost

Run your own newsletter on [Listmonk](https://listmonk.app) at home without opening a port to the internet.

A small Cloudflare Worker with a D1 database (the "outpost") takes the public side: the signup form, the
confirmation email, unsubscribe links and bounce reports. Listmonk stays on your own network. A sync job at home
calls out to the outpost every hour, collects what has happened and applies it to Listmonk. Nothing calls in.

```
reader ──> outpost (Cloudflare Worker + D1) <── sync job (home, calls out) ──> Listmonk (home)
                     │                                                              │
                     └── confirmation email ──> mail provider <── newsletters ──────┘
```

## What's in here

| Folder | What it is |
|---|---|
| `worker/` | The outpost: Worker source, D1 schema, `wrangler.example.toml`, tests |
| `sync/` | The sync job: one Node file, no dependencies, a Dockerfile and its tests |
| `compose.yaml` | Listmonk, Postgres and the sync job |

Inside `worker/src/`, `index.ts` only routes requests. Each URL has a file in `routes/`; the database, mail
provider, Turnstile and limits are in `services/`; and every page and the confirmation email are in `views/`. Page
wording is in `views/pages.ts`, and the colours are at the top of `views/layout.ts`. Pages are built with a small
`html` template tag that escapes everything put into it, so a value from a visitor can't turn into markup.

## What the outpost does

| Path | |
|---|---|
| `POST /subscribe` | Form target. Turnstile check, honeypot field, 10 signups an hour and 20 a day per connection, an overall cap on confirmation emails, sends the double opt-in email |
| `GET/POST /confirm?t=` | GET shows a button, POST confirms, so mail scanners that open links can't confirm for people |
| `GET/POST /u/{list}/{id}/{uuid}` | Unsubscribe page and RFC 8058 one-click unsubscribe, 200 requests an hour per connection |
| `POST /hooks/lettermint` | Optional: signed bounce, complaint and unsubscribe events from Lettermint |
| `POST /hooks/resend` | Optional: signed bounce and complaint events from Resend |
| `GET /sync/events`, `POST /sync/ack` | For the sync job only (bearer token) |

Emails sit in D1 only until the sync job collects them. An unsubscribe made through the outpost's link holds
Listmonk's subscriber id and uuid, not the address; one reported by the mail provider's webhook holds the address.
Unconfirmed signups are deleted after 7 days. Confirmed signups and bounce reports the sync job never collects are
deleted after 30. Unsubscribe requests are kept until the sync job has collected them, however long that takes.

Deleted rows aren't gone at once. D1 keeps a history for
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), so anyone with access to your Cloudflare
account can restore the database to any minute in the last 7 days on the free plan, or 30 on the paid one. Allow for
that if you write a privacy notice.

## Free tier limits

As of December 2026. Check the linked pages, since these change.

| Service | Free plan |
|---|---|
| [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/limits/) | 100,000 requests a day, 5 cron triggers per account (this uses 1) |
| [Cloudflare D1](https://developers.cloudflare.com/d1/platform/pricing/) | 5 million rows read and 100,000 rows written a day, 5 GB storage |
| [Turnstile](https://developers.cloudflare.com/turnstile/plans/) | Unlimited challenges, 20 widgets |
| [Lettermint](https://lettermint.co/pricing) | 300 emails a month, 1 domain; Starter is €10 a month for 10,000 |
| [Resend](https://resend.com/pricing) | 3,000 emails a month, at most 100 a day; Pro is $20 a month for 50,000 |

The mail provider is the limit you'll reach first: confirmation emails and newsletters both count.

### If someone hammers it

Every request to the outpost's address counts against the Workers free plan's 100,000 a day, whatever the path. When
that allowance is used up, Cloudflare answers with error 1027 until midnight UTC, so signups, confirmations and
unsubscribes fail for the rest of that day. D1's daily limits work the same way: past them, its queries fail until
midnight UTC. The signup form checks Turnstile before it writes anything, but the outpost can't stop requests
arriving. Two things help:

- **A rate limiting rule** (Security > WAF > Rate limiting rules in the Cloudflare dashboard). Requests it blocks
  never reach the Worker, so they don't count. The free plan gives one rule, which matches on path, counts per IP
  address over 10 seconds and blocks for 10 seconds. That slows one address down. It doesn't stop someone with many.
- **The Workers Paid plan,** which has no daily request limit.

## Setting it up

You need a domain on Cloudflare, Node 20 or newer, and Docker or Podman.

### 1. Mail provider

Make an account with one of these, verify your sending domain (SPF, DKIM and DMARC records) and create an API key:

- **[Lettermint](https://lettermint.co)** (`MAILER = "lettermint"`): 300 emails a month on the free plan, with no daily limit listed.
- **[Resend](https://resend.com)** (`MAILER = "resend"`): a larger free plan, but at most 100 emails a day, and email
  over that is refused, not queued. It stores its data in the US, whichever region you send from.

See "Using another mail provider" below if you use a different one. For bounces and complaints, add a webhook at the
provider pointing at `/hooks/lettermint` or `/hooks/resend`, and set its signing secret as `LETTERMINT_WEBHOOK_SECRET`
or `RESEND_WEBHOOK_SECRET`. For Resend, choose the `email.bounced` and `email.complained` events.

### 2. Outpost

```sh
cd worker
npm install
cp wrangler.example.toml wrangler.toml
npx wrangler login
npx wrangler d1 create listmonk-outpost      # put the id in wrangler.toml
npx wrangler d1 execute listmonk-outpost --remote --file=schema.sql
```

In the Cloudflare dashboard, create a Turnstile widget for your site's hostname and put its site key in
`wrangler.toml`. Fill in the rest of the values marked CHANGE, then set the secrets and deploy:

```sh
npx wrangler secret put SYNC_TOKEN          # openssl rand -base64 32 (32+ characters), keep a copy for .env
npx wrangler secret put IP_SALT             # openssl rand -base64 32
npx wrangler secret put TURNSTILE_SECRET
npx wrangler secret put MAILER_API_KEY
npx wrangler deploy
```

`MAILER = "log"` is for local testing only. The Worker refuses to use it on an https address, because it writes
addresses and live confirmation links to the logs.

`CONFIRM_LIMIT_HOUR`, `CONFIRM_LIMIT_DAY` and `CONFIRM_LIMIT_MONTH` (20, 50 and 150 by default) cap how many
confirmation emails go out across everyone. They stop someone with a captcha-solving service and lots of IP addresses
from using your form to email strangers, which would harm your domain's reputation and use up the mail provider's
quota that your newsletters share. The defaults suit Lettermint's free plan: 150 a month leaves half of its 300 for
newsletters, and 50 a day leaves half of Resend's 100. Raise all three on a bigger plan. Only delivered emails count.

These caps cover the outpost's own emails. Listmonk needs its own limit for the newsletters if a send could go over
the plan: turn on "Enable sliding window limit" in Settings > Performance. On Resend's free plan, 50 messages in 24
hours plus the outpost's 50 a day stays inside the 100.

Over a cap, readers still see "check your inbox". The signup is kept and its email goes out once the cap allows, and
the sync job logs how many are waiting. A signup still unconfirmed after 7 days is deleted, waiting or not. If the
queue is full of addresses you don't want to email, clear it:

```sh
npx wrangler d1 execute listmonk-outpost --remote --command "DELETE FROM signups WHERE status = 'pending' AND send_error = 'waiting for the confirmation email cap'"
```

### 3. Listmonk and the sync job

```sh
cp .env.example .env      # set DB_PASSWORD, the admin user, OUTPOST_URL and OUTPOST_TOKEN
docker compose up -d app db
```

Open http://127.0.0.1:9000 and:

1. Create a list (private, single opt-in: the outpost already did the double opt-in). Note its id.
2. Admin > Users > Roles: a user role with `subscribers:get`, `subscribers:manage` and `webhooks:post_bounce`, and
   a list role with get and manage on your list only.
3. Admin > Users: an API user with those two roles. Put its name and token in `.env` as `LISTMONK_API_USER` and
   `LISTMONK_API_TOKEN`, and set `LISTS` to map the outpost's list key to the list id, e.g. `{"news": 3}`.
4. Settings > SMTP: your mail provider's SMTP details, so Listmonk can send the newsletters.
5. Settings > Privacy: turn off Listmonk's own tracking and List-Unsubscribe header. Use the outpost's unsubscribe
   link in your template: `https://news.example.com/u/news/{{ .Subscriber.ID }}/{{ .Subscriber.UUID }}`.

   Every link Listmonk makes itself starts with its Root URL (Settings > General), so don't use these in templates
   or campaigns: `{{ UnsubscribeURL }}`, `{{ ManageURL }}`, `{{ OptinURL }}`, `{{ MessageURL }}` (view in browser),
   `{{ ArchiveURL }}`, `{{ TrackLink "…" }}` and `{{ TrackView }}`. Listmonk's default campaign template uses three of
   them, so edit it or start from your own.

   Root URL itself has three workable settings. Whichever you choose, check each campaign with "Send test" before
   sending: test messages are built exactly like the real ones, embedded images included, so you can search the raw
   message for your internal address.

   | Root URL | Good | Bad |
   |---|---|---|
   | Listmonk's own address (the default) | Images show while you write | Every image must be embedded and none of the tags above used, or the email carries your internal address and links readers can't open |
   | The outpost's address (`https://news.example.com`) | A forgotten tag or unembedded image can't give away your internal address: it points at the outpost and lands on its "not found" page | Listmonk serves its media library from Root URL too, so images don't show in the media library or editor (they still go out embedded) |
   | The outpost's address, with media in S3-compatible storage such as Cloudflare R2 (Settings > Media) | Both: images show while you write, and Root URL stays on the outpost | One more thing to set up (a public bucket and an access key). Not tested with this project yet |

   Single sign-on (OIDC) only works with the first one. Listmonk builds its OIDC redirect address from Root URL, so
   with the outpost's address your identity provider refuses the login, or sends you to the outpost. Listmonk 6.2.0
   has no separate setting for it, so sign in with a username and password instead.

   One-click unsubscribe (which Gmail and Yahoo expect from bulk senders): in Settings > SMTP, add a custom header
   `List-Unsubscribe-Post: List-Unsubscribe=One-Click` to your mail provider's SMTP server. Lettermint builds the
   `List-Unsubscribe` header itself from the unsubscribe link in the email, so with the outpost's link in your
   template every campaign gets a one-click unsubscribe that goes to the outpost. Resend
   doesn't build that header. With Resend, or any provider like it, add both to each campaign's headers instead:
   `List-Unsubscribe: <https://news.example.com/u/news/{{ .Subscriber.ID }}/{{ .Subscriber.UUID }}>` and
   `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
6. Images: tick "Embed inline" on each media-library image in the campaign editor, so Listmonk sends it inside
   the email as a Content-ID part. Linked images from Listmonk's own address won't load for readers, and many
   mail apps hold back remote images anyway. If you'd rather link them, host them somewhere public.
7. Settings > Bounces: turn bounce processing on if you use the provider's webhook.
8. On each campaign, add a custom header so that Listmonk's SMTP retries can't send a message twice (Lettermint
   honours it over SMTP):
   ``Idempotency-Key: {{ .Campaign.UUID }}-{{ .Subscriber.UUID }}-{{ Date `20060102150405` }}``.
   Listmonk fills the header in once for each message, so its retries of that message carry the same key.
   With Resend, name the header `Resend-Idempotency-Key`. The
   time on the end keeps a "Send test" and the real send to the same address apart: Lettermint and Resend
   keep keys for 24 hours and don't send a repeat. The outpost's own confirmation emails already send a key per email.

Then start the sync job:

```sh
docker compose up -d sync
docker compose logs -f sync
```

### 4. The form on your site

```html
<form method="post" action="https://news.example.com/subscribe">
  <input type="hidden" name="list" value="news">
  <label for="nl-email">Email</label>
  <input id="nl-email" type="email" name="email" required autocomplete="email">
  <div style="position:absolute;left:-9999px" aria-hidden="true">
    <input type="text" name="website" tabindex="-1" autocomplete="off">
  </div>
  <div class="cf-turnstile" data-sitekey="YOUR_TURNSTILE_SITE_KEY"></div>
  <button type="submit">Subscribe</button>
</form>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
```

## How it stays safe

- **Unsubscribing never takes an email address.** The link carries Listmonk's subscriber id and a random uuid
  that only appears in emails to that person. The sync job checks that the two belong together before it
  unsubscribes anyone.
- **Repeats are harmless.** One signup row per address per list. Confirmation emails are capped at one every 10
  minutes and five per signup, and several requests for the same address at the same moment still send one email.
  Webhook events are stored once by their id, which is remembered for 3 days in case the provider sends one again.
  The sync job records each outcome before it acknowledges it, so an item sent twice is only applied once.
- **The signup form says the same thing whatever happens,** so it can't be used to find out who is subscribed.
- **Only hashes of IP addresses are kept,** salted and per hour, for rate limiting.
- **The sync endpoints need the bearer token,** compared in constant time. They stay off if the token is shorter
  than 32 characters, and wrong guesses are limited to 10 an hour per connection. The right token always gets in, so
  nobody can lock your sync job out.
- **Confirmation emails are capped overall,** per hour, per day and per month, as well as per connection and per
  address. A signup over the cap isn't lost: its email goes out once the cap allows.
- **Request bodies are size-limited** while they're read, before anything parses them.
- **If Listmonk is down, nothing is lost.** Before each run the sync job checks that Listmonk answers and that its
  API user can read subscribers, and stops if either fails, without counting it against anything. Only items
  Listmonk rejects count. Unsubscribes are never given up on: the outpost keeps them until the sync job has applied
  them, and one that keeps failing is logged as `STUCK` on every run.
- **A made-up unsubscribe link does nothing.** The outpost refuses an id Listmonk couldn't have issued, and the
  sync job drops a request whose id Listmonk doesn't know or whose uuid doesn't match.

Your Cloudflare account matters as much as Listmonk's admin password. The sync job trusts what the outpost hands it:
someone who controls the outpost could add confirmed subscribers, or unsubscribe or bounce any address. Use a strong
password and two-factor authentication on Cloudflare.

Want an extra lock on your own copy? Put a Cloudflare Access application in front of `/sync/*` with a Service Auth
policy for a [service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/),
and set `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` in `.env`. Only your sync job can then reach those paths, even
if the bearer token leaks.

## Using another mail provider

Listmonk sends the newsletters over SMTP, so it works with any provider. Three parts of the outpost depend
on the provider, and Lettermint and Resend are built in:

1. **Confirmation emails** go out through the provider's HTTP API (`worker/src/services/mailer.ts`).
2. **Bounce, complaint and unsubscribe reports** arrive on a signed webhook
   (`worker/src/routes/lettermint.ts` and `resend.ts`).
3. **One-click unsubscribe:** Lettermint builds the `List-Unsubscribe` header from the unsubscribe link in your
   template. With Resend and most others, add the two headers to each campaign (see step 5 above).

To add a provider, start with a case in `sendMail()`:

```ts
// worker/src/services/mailer.ts
case "yourprovider": {
  const res = await fetch("https://api.yourprovider.example/v1/send", {
    method: "POST",
    signal: AbortSignal.timeout(TIMEOUT),
    headers: {
      authorization: `Bearer ${env.MAILER_API_KEY ?? ""}`,
      "content-type": "application/json",
      // If the provider supports idempotency keys, send mail.idempotencyKey so a retried request can't send twice.
    },
    body: JSON.stringify({ from: mail.from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text }),
  });
  return check(res, "yourprovider"); // 4xx is permanent (except 401, 403, 408, 429); everything else is retried
}
```

Then, if the provider reports bounces by webhook, a route like this, wired up in `index.ts` as
`POST /hooks/yourprovider`:

```ts
// worker/src/routes/yourprovider.ts
export async function yourProviderHook(req: Request, env: Env): Promise<Response> {
  const raw = await readBody(req, HOOK_MAX); // size-limited before anything reads it
  if (raw === null) return json({ error: "too large" }, 413);
  if (!(await signatureOk(req, raw, env.YOURPROVIDER_WEBHOOK_SECRET))) return json({ error: "bad signature" }, 400);
  const ev = JSON.parse(raw);
  // Map each event to one of ours, keyed by the provider's own event id so a retried delivery is stored once:
  //   hard or soft bounce, spam complaint -> recordBounce(env, { eventId, email, type, campaignUuid, event, messageId, occurredAt, source })
  //   unsubscribe through the provider    -> recordRelayUnsubscribe(env, { eventId, email, messageId, occurredAt })
  return json({ ok: true });
}
```

Check the signature exactly as the provider documents it (`routes/lettermint.ts` and `routes/resend.ts` show two
ways), add the new settings to `Env` in `config.ts`, and add a test next to `test/resend.test.ts`. Check too whether
the provider adds its own unsubscribe link or header: if it does, people who use it are blocked at the provider and
Listmonk isn't told, unless you handle its unsubscribe event. Pull requests for other
providers are welcome, as long as they've sent real email through the provider.

## Tests

```sh
cd worker && npm test        # the Worker, against a local D1, with Turnstile and the mail provider faked
node --test sync/test/sync.test.mjs   # the sync job, against a fake outpost and a fake Listmonk (from the repo root)
```

## Trying it locally

The Worker runs on your own machine with `wrangler dev`, without sending real email or solving real captchas:

1. In `worker/`, copy `wrangler.example.toml` to `wrangler.toml`, set `MAILER = "log"` and
   `PUBLIC_URL = "http://127.0.0.1:8787"`.
2. Copy `.dev.vars.example` to `.dev.vars` and put a 32+ character `SYNC_TOKEN` in it. Uncomment
   `TURNSTILE_VERIFY_URL` and run something on that port that answers `{"success": true}`, for example:
   `node -e 'require("http").createServer((q,r)=>r.end(JSON.stringify({success:true}))).listen(8799)'`.
3. `npm run db:local`, then `npm run dev`.
4. Submit the form (point its `action` at `http://127.0.0.1:8787/subscribe`, or use curl). The confirmation email,
   link included, is printed in wrangler's output instead of being sent.

## Licence

MIT + No Claude (MITNC-1.0), see `LICENSE`. This makes the project source-available rather than open source: anyone can use, change and sell it under MIT-style terms except Anthropic and its affiliates. Listmonk itself is AGPL-3.0 and is used here as an unmodified container image.
