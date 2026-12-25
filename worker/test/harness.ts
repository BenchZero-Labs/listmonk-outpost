// Runs the Worker's own fetch and scheduled handlers against a real local D1 (wrangler's getPlatformProxy), with the
// two outside services it calls, Turnstile and the mail provider, answered by fakes the tests can inspect.
import { getPlatformProxy } from "wrangler";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import worker, { type Env } from "../src/index";
import schema from "../schema.sql?raw";

type Proxy = Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let proxy: Proxy;

export interface Sent {
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string | null;
  userAgent: string | null;
  via: string;
}

/** What the fakes answer, and what they were asked. Reset before every test. */
export const fake = {
  turnstile: { success: true, hostname: "example.com" },
  mailStatus: 202,
  sent: [] as Sent[],
};

const TABLES = ["signups", "unsubs", "rate", "bounces", "relay_unsubs"];

export function useWorker(): void {
  beforeAll(async () => {
    proxy = await getPlatformProxy<Env>({ configPath: "test/wrangler.test.toml", persist: false });
    const statements = schema
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    await proxy.env.DB.batch(statements.map((s) => proxy.env.DB.prepare(s)));
  });
  afterAll(() => proxy?.dispose());
  beforeEach(async () => {
    await proxy.env.DB.batch(TABLES.map((t) => proxy.env.DB.prepare(`DELETE FROM ${t}`)));
    fake.turnstile = { success: true, hostname: "example.com" };
    fake.mailStatus = 202;
    fake.sent = [];
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://challenges.cloudflare.com/")) return Response.json(fake.turnstile);
      if (url === "https://api.lettermint.co/v1/send" || url === "https://api.resend.com/emails") {
        const body = JSON.parse(String(init?.body));
        const headers = new Headers(init?.headers);
        if (fake.mailStatus < 300) {
          fake.sent.push({
            to: body.to[0], subject: body.subject, text: body.text, idempotencyKey: headers.get("idempotency-key"),
            userAgent: headers.get("user-agent"), via: url.includes("resend") ? "resend" : "lettermint",
          });
        }
        return new Response(JSON.stringify(fake.mailStatus < 300 ? { message_id: "m1" } : { error: "rejected", to: body.to }), {
          status: fake.mailStatus,
        });
      }
      return real(input, init);
    });
  });
}

export const db = () => proxy.env.DB;

/** Runs a request through the Worker and waits for its background work (the confirmation email) to finish. */
export async function call(req: Request, overrides: Partial<Env> = {}): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const res = await worker.fetch(req, { ...proxy.env, ...overrides }, ctx);
  await Promise.all(pending);
  return res;
}

export async function cron(overrides: Partial<Env> = {}): Promise<void> {
  await worker.scheduled({ scheduledTime: Date.now(), cron: "*/15 * * * *", noRetry() {} } as ScheduledController, { ...proxy.env, ...overrides });
}

export const BASE = "https://news.example.com";
export const SYNC = "test-sync-token-that-is-long-enough-1234";

export function form(path: string, fields: Record<string, string>, ip = "198.51.100.1", headers: Record<string, string> = {}): Request {
  return new Request(BASE + path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip, ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

export function signup(email: string, ip = "198.51.100.1", extra: Record<string, string> = {}): Request {
  return form("/subscribe", { list: "news", email, "cf-turnstile-response": "ok", ...extra }, ip);
}

export function sync(path: string, init: RequestInit = {}, token = SYNC, ip = "203.0.113.9"): Request {
  return new Request(BASE + path, { ...init, headers: { authorization: `Bearer ${token}`, "cf-connecting-ip": ip, ...(init.headers ?? {}) } });
}

/** The token from the confirmation link in the last email sent. */
export function lastToken(): string {
  const m = fake.sent.at(-1)?.text.match(/confirm\?t=([A-Za-z0-9_-]+)/);
  if (!m) throw new Error("no confirmation email sent");
  return m[1];
}
