import { describe, expect, it } from "vitest";

import { normalizeDesktopIMessageStatus } from "./desktop-imessage";
import { normalizeDesktopIMessageError } from "./desktop-imessage-hook";

describe("normalizeDesktopIMessageStatus", () => {
  it("returns null for non-plain-object IPC payloads", () => {
    expect(normalizeDesktopIMessageStatus(null)).toBeNull();
    expect(normalizeDesktopIMessageStatus(undefined)).toBeNull();
    expect(normalizeDesktopIMessageStatus("bad")).toBeNull();
    expect(normalizeDesktopIMessageStatus(42)).toBeNull();
    expect(normalizeDesktopIMessageStatus(["not", "an", "object"])).toBeNull();
  });

  it("returns null for empty objects, error objects, and snapshots missing core status fields", () => {
    expect(normalizeDesktopIMessageStatus({})).toBeNull();
    expect(normalizeDesktopIMessageStatus({ error: "ipc_timeout" })).toBeNull();
    expect(normalizeDesktopIMessageStatus({ bad: true })).toBeNull();
    expect(
      normalizeDesktopIMessageStatus({
        ok: false,
        enabled: true,
        runtime: "ready",
        bridge: "running",
      }),
    ).toBeNull();
    expect(normalizeDesktopIMessageStatus({ enabled: false })).toBeNull();
    expect(
      normalizeDesktopIMessageStatus({
        enabled: "true",
        runtime: "ready",
        bridge: "running",
      }),
    ).toBeNull();
    expect(
      normalizeDesktopIMessageStatus({
        enabled: true,
        runtime: "unknown_future_state",
        bridge: "unknown_future_bridge",
      }),
    ).toBeNull();
  });

  it("accepts valid disabled snapshots and forward-compatible snapshots with one recognized enum", () => {
    expect(
      normalizeDesktopIMessageStatus({
        enabled: false,
        runtime: "missing",
        bridge: "stopped",
      }),
    ).toEqual({
      enabled: false,
      handles: [],
      runtime: "missing",
      fullDisk: "unknown",
      messagesAutomation: "unknown",
      iMessageSignedIn: "unknown",
      ready: false,
      bridge: "stopped",
    });

    expect(
      normalizeDesktopIMessageStatus({
        enabled: true,
        runtime: "future_runtime",
        bridge: "running",
      }),
    ).toEqual({
      enabled: true,
      handles: [],
      runtime: "missing",
      fullDisk: "unknown",
      messagesAutomation: "unknown",
      iMessageSignedIn: "unknown",
      ready: false,
      bridge: "running",
    });
  });

  it("normalizes malformed handles, account, runtimeError, bridge, and pairing fields safely", () => {
    const normalized = normalizeDesktopIMessageStatus({
      enabled: true,
      handles: [null, { bad: true }, 123, "+14155550100"],
      runtime: "failed",
      runtimeError: { bad: true },
      fullDisk: "unexpected",
      messagesAutomation: 42,
      iMessageSignedIn: null,
      iMessageAccount: { bad: true },
      ready: "yes",
      pairing: { code: null, expiresAt: 123 },
      bridge: "reconnecting",
    });

    expect(normalized).toEqual({
      enabled: true,
      handles: ["+14155550100"],
      runtime: "failed",
      fullDisk: "unknown",
      messagesAutomation: "unknown",
      iMessageSignedIn: "unknown",
      ready: false,
      bridge: "stopped",
    });
  });

  it("handles handles: null and rejects prototype-key runtimeError values", () => {
    const normalized = normalizeDesktopIMessageStatus({
      enabled: true,
      handles: null,
      runtime: "failed",
      runtimeError: "toString",
      bridge: "constructor",
    });

    expect(normalized).toEqual({
      enabled: true,
      handles: [],
      runtime: "failed",
      fullDisk: "unknown",
      messagesAutomation: "unknown",
      iMessageSignedIn: "unknown",
      ready: false,
      bridge: "stopped",
    });
  });

  it("preserves valid status fields and valid pairing payloads", () => {
    const normalized = normalizeDesktopIMessageStatus({
      enabled: true,
      handles: ["me@icloud.com"],
      runtime: "ready",
      runtimeError: "checksum_mismatch",
      fullDisk: "granted",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      iMessageAccount: "bot@icloud.com",
      ready: true,
      pairing: {
        code: "4821",
        expiresAt: "2026-12-31T10:00:00Z",
        sameAppleId: true,
      },
      bridge: "running",
    });

    expect(normalized).toEqual({
      enabled: true,
      handles: ["me@icloud.com"],
      runtime: "ready",
      runtimeError: "checksum_mismatch",
      fullDisk: "granted",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      iMessageAccount: "bot@icloud.com",
      ready: true,
      pairing: {
        code: "4821",
        expiresAt: "2026-12-31T10:00:00Z",
        sameAppleId: true,
      },
      bridge: "running",
    });
  });
});

describe("normalizeDesktopIMessageError", () => {
  it("keeps known error codes and falls back to failed for unknown, non-string, or prototype keys", () => {
    expect(normalizeDesktopIMessageError("invalid_handle")).toBe(
      "invalid_handle",
    );
    expect(normalizeDesktopIMessageError("too_many_handles")).toBe(
      "too_many_handles",
    );
    expect(normalizeDesktopIMessageError("failed")).toBe("failed");
    expect(normalizeDesktopIMessageError("rate_limited")).toBe("failed");
    expect(normalizeDesktopIMessageError("toString")).toBe("failed");
    expect(normalizeDesktopIMessageError("constructor")).toBe("failed");
    expect(normalizeDesktopIMessageError({ bad: true })).toBe("failed");
    expect(normalizeDesktopIMessageError(null)).toBe("failed");
  });
});
