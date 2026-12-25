// Every page a visitor can see, in one place. Wording changes go here; layout and colours are in layout.ts.
import type { Site } from "../config";
import { html } from "./html";
import { page } from "./layout";

export const checkInbox = (site: Site) =>
  page(
    "Check your inbox",
    html`<p>We've sent you an email. Click the link in it to confirm your signup.</p><p>Nothing arrived? Check your spam folder.</p>`,
    site,
  );

export const badEmail = (site: Site) =>
  page("That didn't work", html`<p>That email address doesn't look right. Go back and check it.</p>`, site, 400);

export const spamCheckFailed = (site: Site) =>
  page("That didn't work", html`<p>The spam check failed. Go back and try again.</p>`, site, 400);

export const tooMany = (site: Site, what: "signups" | "requests") =>
  page("Slow down", html`<p>Too many ${what} from your connection. Try again in an hour.</p>`, site, 429);

export const tooManyToday = (site: Site) =>
  page("Slow down", html`<p>Too many signups from your connection today. Try again tomorrow.</p>`, site, 429);

export const tooLarge = (site: Site) => page("That didn't work", html`<p>That request was too large.</p>`, site, 413);

export const notFound = (site: Site) => page("Not found", html`<p>There's nothing here.</p>`, site, 404);

export const serverError = (site: Site) =>
  page("Something went wrong", html`<p>That didn't work. Please try again in a few minutes.</p>`, site, 500);

// GET shows a button and POST confirms, so mail scanners that open links can't confirm for people.
export const confirmForm = (site: Site, token: string) =>
  page(
    "Confirm your signup",
    html`<form method="post" action="/confirm"><input type="hidden" name="t" value="${token}"><button type="submit">Yes, sign me up</button></form>`,
    site,
  );

export const subscribed = (site: Site) => page("You're subscribed", html`<p>Thanks for subscribing.</p>`, site);

export const linkExpired = (site: Site) =>
  page(
    "Link expired",
    html`<p>This confirmation link has expired or was already used. Sign up again to get a new one.</p>`,
    site,
    410,
  );

export const unsubscribeForm = (site: Site, listName: string, action: string) =>
  page(
    "Unsubscribe",
    html`<p>Stop getting the ${listName} newsletter?</p><form method="post" action="${action}"><button type="submit">Unsubscribe</button></form>`,
    site,
  );

export const unsubscribed = (site: Site, listName: string) =>
  page(
    "You're unsubscribed",
    html`<p>You won't get the ${listName} newsletter any more. It can take up to an hour to take effect.</p>`,
    site,
  );
