import { describe, expect, it } from "vitest";

import {
  computeElapsedSeconds,
  formatCompactElapsed,
  resolveWaitingAnchorIso,
  sanitizeOpenKitchenErrorMessage,
} from "./takeover-elapsed";

describe("takeover-elapsed helpers", () => {
  it("formats compact elapsed seconds across second, minute, and hour boundaries", () => {
    expect(formatCompactElapsed(0)).toBe("0s");
    expect(formatCompactElapsed(5)).toBe("5s");
    expect(formatCompactElapsed(59)).toBe("59s");
    expect(formatCompactElapsed(60)).toBe("1m 00s");
    expect(formatCompactElapsed(65)).toBe("1m 05s");
    expect(formatCompactElapsed(3599)).toBe("59m 59s");
    expect(formatCompactElapsed(3600)).toBe("1h 00m");
    expect(formatCompactElapsed(3725)).toBe("1h 02m");
  });

  it("clamps negative, NaN, and non-finite durations safely to 0s", () => {
    expect(formatCompactElapsed(-12)).toBe("0s");
    expect(formatCompactElapsed(Number.NaN)).toBe("0s");
    expect(formatCompactElapsed(Number.POSITIVE_INFINITY)).toBe("0s");
    expect(formatCompactElapsed(4.9)).toBe("4s");
  });

  it("computes elapsed seconds and clamps invalid timestamps or future clock skew to 0", () => {
    const anchor = "2026-12-20T08:00:00.000Z";
    const baseMs = Date.parse(anchor);

    expect(computeElapsedSeconds(anchor, baseMs + 42_800)).toBe(42);
    expect(computeElapsedSeconds(anchor, baseMs - 15_000)).toBe(0);
    expect(computeElapsedSeconds(undefined, baseMs)).toBe(0);
    expect(computeElapsedSeconds("not-a-timestamp", baseMs)).toBe(0);
    expect(computeElapsedSeconds(anchor, Number.NaN)).toBe(0);
  });

  it("resolves the waiting or takeover anchor ISO per session state", () => {
    expect(
      resolveWaitingAnchorIso({
        state: "needs_takeover",
        updatedAt: "2026-12-20T08:01:00.000Z",
        blocker: {
          kind: "two_factor",
          domain: "billing.example",
          displayUrl: "https://billing.example/2fa",
          reasonCode: "two_factor",
          detectedAt: "2026-12-20T08:00:00.000Z",
        },
      }),
    ).toBe("2026-12-20T08:00:00.000Z");

    expect(
      resolveWaitingAnchorIso({
        state: "needs_takeover",
        updatedAt: "2026-12-20T08:01:00.000Z",
        blocker: {
          kind: "login_form",
          domain: "billing.example",
          displayUrl: "https://billing.example/login",
          reasonCode: "login",
          detectedAt: "invalid-date",
        },
      }),
    ).toBe("2026-12-20T08:01:00.000Z");

    expect(
      resolveWaitingAnchorIso(
        {
          state: "user_taking_over",
          updatedAt: "2026-12-20T08:02:00.000Z",
        },
        "2026-12-20T08:03:00.000Z",
      ),
    ).toBe("2026-12-20T08:03:00.000Z");

    expect(
      resolveWaitingAnchorIso({
        state: "user_taking_over",
        updatedAt: "2026-12-20T08:02:00.000Z",
      }),
    ).toBe("2026-12-20T08:02:00.000Z");

    expect(
      resolveWaitingAnchorIso({
        state: "browsing",
        updatedAt: "2026-12-20T08:02:00.000Z",
      }),
    ).toBeUndefined();
  });

  it("sanitizes single-line error messages by stripping stack traces, control chars, and long tails", () => {
    expect(
      sanitizeOpenKitchenErrorMessage(
        "Browser disconnected (ECONNRESET)\n    at Socket.emit (node:events:518:28)\n    at TCP.done",
      ),
    ).toBe("Browser disconnected (ECONNRESET)");

    expect(
      sanitizeOpenKitchenErrorMessage("   at Anonymous (/tmp/foo.js:1:1)\n"),
    ).toBeNull();
    expect(sanitizeOpenKitchenErrorMessage(undefined)).toBeNull();
    expect(sanitizeOpenKitchenErrorMessage("   \n\t  ")).toBeNull();

    const longMessage = "Connection dropped ".repeat(15);
    const truncated = sanitizeOpenKitchenErrorMessage(longMessage, 40);
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(40);
    expect(truncated!.endsWith("…")).toBe(true);
  });
});
