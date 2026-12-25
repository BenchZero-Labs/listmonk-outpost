import { describe, expect, it } from "vitest";
import { MAX_ATTEMPTS, MAX_SENDS, mayResend, nextRetry, RESEND_GAP, RETRY_AFTER, SENDING_LEASE, type SignupRow } from "../src/rules";

const T = 1_800_000_000;
const row = (r: Partial<SignupRow> = {}): SignupRow => ({
  status: "pending", last_sent_at: T - 3600, send_count: 1, send_status: "sent", send_started_at: T - 3600, send_attempts: 1, ...r,
});

describe("mayResend", () => {
  it("never for a confirmed signup", () => expect(mayResend(row({ status: "confirmed" }), T)).toBe(false));
  it("not while a round is still sending", () => {
    expect(mayResend(row({ send_status: "sending", send_started_at: T - 60 }), T)).toBe(false);
    expect(mayResend(row({ send_status: "sending", send_started_at: T - SENDING_LEASE - 1 }), T)).toBe(true);
  });
  it("not within the resend gap", () => {
    expect(mayResend(row({ last_sent_at: T - RESEND_GAP + 1 }), T)).toBe(false);
    expect(mayResend(row({ last_sent_at: T - RESEND_GAP }), T)).toBe(true);
  });
  it("not past the send or attempt limits", () => {
    expect(mayResend(row({ send_count: MAX_SENDS }), T)).toBe(false);
    expect(mayResend(row({ send_attempts: MAX_ATTEMPTS }), T)).toBe(false);
  });
});

describe("nextRetry", () => {
  it("follows the schedule, then gives up", () => {
    RETRY_AFTER.forEach((gap, i) => expect(nextRetry(i + 1, false, T)).toBe(T + gap));
    expect(nextRetry(RETRY_AFTER.length + 1, false, T)).toBeNull();
  });
  it("gives up at once on a permanent error", () => expect(nextRetry(1, true, T)).toBeNull());
});
