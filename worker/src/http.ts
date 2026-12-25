export const FORM_MAX = 8 * 1024; // public form posts are a few hundred bytes
export const HOOK_MAX = 64 * 1024;
export const SYNC_MAX = 256 * 1024;

export const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000",
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...SECURITY_HEADERS } });
}

export function clientIp(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? "";
}

/** The body as text, or null if it's bigger than `max` bytes (checked while reading, not just from Content-Length). */
export async function readBody(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export interface Form {
  get(name: string): unknown;
}

/** A form post (urlencoded, or multipart if a site's form uses it), or null if it's too large. */
export async function readForm(req: Request, max = FORM_MAX): Promise<Form | null> {
  const text = await readBody(req, max);
  if (text === null) return null;
  const type = req.headers.get("content-type") ?? "";
  if (type.startsWith("multipart/form-data")) return new Response(text, { headers: { "content-type": type } }).formData();
  return new URLSearchParams(text);
}

export const field = (form: Form, name: string): string => String(form.get(name) ?? "");
