import { escapeHtml } from "../util";

/** Markup that is already safe. Only `html` and `raw` make one, so anything else put into a template is escaped. */
export class Html {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

type Value = string | number | Html | null | undefined | false | Value[];

function render(v: Value): string {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof Html) return v.value;
  if (Array.isArray(v)) return v.map(render).join("");
  return escapeHtml(String(v));
}

/** Template tag: every interpolated value is HTML-escaped unless it's itself an Html. */
export function html(strings: TemplateStringsArray, ...values: Value[]): Html {
  let out = strings[0];
  values.forEach((v, i) => (out += render(v) + strings[i + 1]));
  return new Html(out);
}

/** Trusted markup from our own code, such as a stylesheet. Never pass it anything a visitor sent. */
export const raw = (s: string): Html => new Html(s);
