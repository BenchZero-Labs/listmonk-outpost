import { describe, expect, it } from "vitest";
import { ipKey } from "../src/services/ratelimit";
import { normaliseEmail } from "../src/util";
import { html, raw } from "../src/views/html";

describe("html template tag", () => {
  it("escapes everything interpolated", () => {
    const evil = `"><script>alert(1)</script><a href='x`;
    expect(html`<input value="${evil}">`.value).toBe(`<input value="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;a href=&#39;x">`);
  });
  it("doesn't escape nested templates or raw markup twice", () => {
    expect(html`<p>${html`<b>${"a&b"}</b>`}${raw("<hr>")}</p>`.value).toBe("<p><b>a&amp;b</b><hr></p>");
  });
  it("joins arrays and drops empty values", () => {
    expect(html`${["<", ">"]}${null}${undefined}${false}${0}`.value).toBe("&lt;&gt;0");
  });
});

describe("ipKey", () => {
  it("keeps IPv4 as it is", () => expect(ipKey("192.0.2.7")).toBe("192.0.2.7"));
  it("counts an IPv6 /64 as one", () => {
    expect(ipKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(ipKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
  });
  it("treats an IPv4-mapped address as its IPv4 address", () => expect(ipKey("::FFFF:192.0.2.7")).toBe("192.0.2.7"));
});

describe("normaliseEmail", () => {
  it("lower-cases and trims", () => expect(normaliseEmail("  Reader@Example.ORG ")).toBe("reader@example.org"));
  it("refuses two addresses, spaces, angle brackets and over-long input", () => {
    for (const bad of ["a@b.com,c@d.com", "a b@c.com", "<a@b.com>", "a@b", "a\u0000@b.com", "a@b.c\u007fom", `${"x".repeat(250)}@b.com`]) expect(normaliseEmail(bad)).toBeNull();
  });
});
