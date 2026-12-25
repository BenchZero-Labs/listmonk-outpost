import type { Site } from "../config";
import { html } from "./html";

// Email clients ignore <style> blocks and most don't show SVG, so the email uses inline styles and a text name.
export function confirmEmail(listName: string, confirmUrl: string, site: Site): { subject: string; text: string; html: string } {
  const host = new URL(site.url).hostname;
  const subject = `Confirm your ${listName} newsletter signup`;
  const text = `Someone, hopefully you, signed up for the ${listName} newsletter with this email address.

Confirm your signup:
${confirmUrl}

If this wasn't you, you can safely ignore this email.

${site.name} · ${site.url}`;
  const body = html`<!doctype html>
<html lang="en">
<body style="margin:0;padding:0;background:#f2f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f4f6;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;">
<tr><td style="padding:28px 28px 8px;font:700 20px/1.2 Arial,Helvetica,sans-serif;color:#1b1f24;">${site.name}</td></tr>
<tr><td style="padding:8px 28px 0;font:16px/1.6 Arial,Helvetica,sans-serif;color:#1b1f24;">
<p style="margin:0 0 20px;">Someone, hopefully you, signed up for the ${listName} newsletter with this email address.</p>
<p style="margin:0 0 24px;"><a href="${confirmUrl}" style="display:inline-block;background:#2563eb;color:#ffffff;font:700 17px/1 Arial,Helvetica,sans-serif;text-decoration:none;padding:15px 24px;border-radius:8px;">Confirm your signup</a></p>
<p style="margin:0 0 24px;color:#4a5361;">If this wasn't you, you can safely ignore this email.</p>
</td></tr>
<tr><td style="padding:16px 28px 24px;border-top:1px solid #e3e6ea;font:13px/1.5 Arial,Helvetica,sans-serif;color:#4a5361;">${site.name} · <a href="${site.url}" style="color:#1d4ed8;">${host}</a></td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  return { subject, text, html: body.value };
}
