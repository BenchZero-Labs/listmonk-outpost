import type { Site } from "../config";
import { SECURITY_HEADERS } from "../http";
import { html, raw, type Html } from "./html";

// Plain dark page. Change the colours here to match your site.
const STYLES = raw(`
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: #1b1f24; color: #eef2f6;
         font: 1.0625rem/1.65 ui-sans-serif, system-ui, sans-serif; -webkit-text-size-adjust: 100%; }
  header { max-width: 36rem; margin: 0 auto; padding: 1.25rem 1.25rem 0; }
  header img { display: block; height: 2rem; width: auto; }
  .brand { font-weight: 700; font-size: 1.25rem; color: #eef2f6; text-decoration: none; }
  main { max-width: 36rem; margin: 2.5rem auto 3rem; padding: 0 1.25rem; }
  .box { background: #23282f; border-radius: .75rem; padding: 1.75rem 1.5rem; }
  h1 { font-size: 1.625rem; line-height: 1.2; margin: 0 0 .75rem; }
  p { margin: 0 0 1rem; color: #d3d9e0; max-width: 62ch; }
  .box > :last-child { margin-bottom: 0; }
  form { margin: 1.25rem 0 0; }
  button { font: 700 1.0625rem/1 ui-sans-serif, system-ui, sans-serif; min-height: 48px; padding: .875rem 1.5rem;
           border: 0; border-radius: .5rem; background: #3b82f6; color: #fff; cursor: pointer; }
  button:hover { background: #2563eb; }
  a { color: #93c5fd; text-underline-offset: .2em; }
  button:focus-visible, a:focus-visible { outline: 2px solid #93c5fd; outline-offset: 3px; }
  .back { margin: 1.25rem 0 0; font-size: .9375rem; }
`);

export function page(title: string, body: Html, site: Site, status = 200): Response {
  const logo = site.logo && /^https:\/\//.test(site.logo) ? site.logo : undefined;
  const header = logo
    ? html`<a href="${site.url}"><img src="${logo}" alt="${site.name}" height="32"></a>`
    : html`<a href="${site.url}" class="brand">${site.name}</a>`;
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · ${site.name}</title>
<style>${STYLES}</style>
</head>
<body>
<header>${header}</header>
<main>
<div class="box">
<h1>${title}</h1>
${body}
</div>
<p class="back"><a href="${site.url}">Back to ${new URL(site.url).hostname}</a></p>
</main>
</body>
</html>`;
  return new Response(doc.value, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...SECURITY_HEADERS,
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src ${logo ? new URL(logo).origin : "'none'"}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}
