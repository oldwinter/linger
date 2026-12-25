import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { silentLog, tempDirectory } from "../test-support.js";
import {
  PairingManager,
  TOKEN_ROTATION_GRACE_MS,
  buildPairingUri,
  constantTimeEqual,
  ensureHostId,
  extractSessionFromCookieHeader,
  extractSessionFromSetCookie,
  type MintedDeviceSession,
} from "./pairing.js";

function createManager(
  options: {
    dir?: string;
    now?: () => number;
    rotationGraceMs?: number;
    sessionMode?: "dedicated" | "delegated";
    mintSession?: () => Promise<MintedDeviceSession | undefined>;
    logoutDedicatedSession?: (cookie: string) => Promise<void>;
    onDeviceRevoked?: (deviceId: string) => void;
  } = {},
) {
  const dir = options.dir ?? path.join(tempDirectory(), "companion");
  const hostId = ensureHostId(dir);
  const manager = new PairingManager({
    directory: dir,
    hostId,
    getHostName: () => "Studio Mac",
    getTlsFingerprint: () => "FP_BASE64URL_43CHARS_0123456789abcdefABCDEF",
    getTenantId: () => "tenant_abc",
    mintDeviceSession:
      options.mintSession ??
      (async () => ({
        sessionCookie: "deadbeef0123456789",
        sessionMode: options.sessionMode ?? "dedicated",
        tenantId: "tenant_abc",
      })),
    logoutDedicatedSession: options.logoutDedicatedSession,
    onDeviceRevoked: options.onDeviceRevoked,
    log: silentLog,
    now: options.now,
    ...(options.rotationGraceMs !== undefined
      ? { rotationGraceMs: options.rotationGraceMs }
      : {}),
  });
  return { dir, hostId, manager };
}

describe("PairingManager", () => {
  it("stays closed by default and rejects pairing attempts with PAIRING_CLOSED", async () => {
    const { manager } = createManager();
    expect(manager.isPairingOpen()).toBe(false);

    const outcome = await manager.pair({
      pin: "123456",
      device_name: "My iPhone",
      platform: "ios",
    });
    expect(outcome).toMatchObject({
      ok: false,
      status: 403,
      code: "PAIRING_CLOSED",
    });
  });

  it("pairs once with code or PIN, consumes the window atomically, and persists only token hashes", async () => {
    let releaseMint!: () => void;
    const mintGate = new Promise<void>((resolve) => {
      releaseMint = resolve;
    });
    const { dir, hostId, manager } = createManager({
      mintSession: async () => {
        await mintGate;
        return {
          sessionCookie: "sess_tok_1",
          sessionMode: "dedicated",
        };
      },
    });

    const window = manager.openPairingWindow();
    expect(window.pair_id).toMatch(/^[0-9a-f]{32}$/u);
    expect(window.pin).toMatch(/^\d{6}$/u);
    expect(window.pair_secret.length).toBeGreaterThanOrEqual(40);

    // Launch two concurrent pairing requests with the same valid secret.
    const req1 = manager.pair({
      code: window.pair_secret,
      device_name: "iPhone 16 Pro",
      platform: "ios",
      app_version: "1.0.0",
    });
    const req2 = manager.pair({
      pin: window.pin,
      device_name: "Attacker Clone",
      platform: "android",
    });

    releaseMint();
    const [res1, res2] = await Promise.all([req1, req2]);

    expect(res1.ok).toBe(true);
    expect(res2).toMatchObject({
      ok: false,
      status: 403,
      code: "PAIRING_CLOSED",
    });

    if (!res1.ok) throw new Error("expected pair success");
    expect(res1.payload).toMatchObject({
      host_id: hostId,
      host_name: "Studio Mac",
      tls_fingerprint: "FP_BASE64URL_43CHARS_0123456789abcdefABCDEF",
      tenant_id: "tenant_abc",
      api_version: 1,
      session_mode: "dedicated",
    });
    expect(res1.payload.token.startsWith("lmc_")).toBe(true);

    // Raw token must never be stored on disk.
    const devicesRaw = readFileSync(path.join(dir, "devices.json"), "utf8");
    expect(devicesRaw).not.toContain(res1.payload.token);
    expect(devicesRaw).toContain(res1.payload.device_id);
    if (process.platform !== "win32") {
      expect(statSync(path.join(dir, "devices.json")).mode & 0o777).toBe(0o600);
      expect(
        statSync(path.join(dir, "device-sessions.json")).mode & 0o777,
      ).toBe(0o600);
    }

    // Authenticates on reload from disk.
    const reloaded = createManager({ dir }).manager;
    const authed = reloaded.authenticateToken(res1.payload.token);
    expect(authed?.device_id).toBe(res1.payload.device_id);
    expect(
      reloaded.authenticateToken("lmc_wrongtoken1234567890"),
    ).toBeUndefined();
  });

  it("expires the pairing window after TTL", async () => {
    let clock = 1_700_000_000_000;
    const { manager } = createManager({ now: () => clock });
    const window = manager.openPairingWindow();
    expect(manager.isPairingOpen()).toBe(true);

    clock += 5 * 60 * 1000 + 1;
    expect(manager.isPairingOpen()).toBe(false);

    const outcome = await manager.pair({
      pin: window.pin,
      device_name: "Pixel",
      platform: "android",
    });
    expect(outcome).toMatchObject({
      ok: false,
      status: 403,
      code: "PAIRING_CLOSED",
    });
  });

  it("locks and destroys the pairing window immediately on the 5th failed attempt", async () => {
    const { manager } = createManager();
    const window = manager.openPairingWindow();

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await manager.pair({
        pin: "000000" === window.pin ? "999999" : "000000",
        device_name: "Phone",
        platform: "ios",
      });
      expect(res).toMatchObject({
        ok: false,
        status: 401,
        code: "INVALID_CODE",
      });
      expect(manager.isPairingOpen()).toBe(true);
    }

    const fifth = await manager.pair({
      pin: "000000" === window.pin ? "999999" : "000000",
      device_name: "Phone",
      platform: "ios",
    });
    expect(fifth).toMatchObject({
      ok: false,
      status: 403,
      code: "PAIRING_LOCKED",
    });
    expect(manager.isPairingOpen()).toBe(false);

    // Even the real secret is now rejected because the window was destroyed.
    const afterLock = await manager.pair({
      code: window.pair_secret,
      device_name: "Phone",
      platform: "ios",
    });
    expect(afterLock).toMatchObject({
      ok: false,
      status: 403,
      code: "PAIRING_CLOSED",
    });
  });

  it("rotates tokens with a bounded grace window, updates sessions, and revokes devices with dedicated logout cleanup", async () => {
    let clock = 1_700_000_000_000;
    const logoutDedicatedSession = vi.fn(async () => {});
    const onDeviceRevoked = vi.fn();
    const { manager } = createManager({
      sessionMode: "dedicated",
      logoutDedicatedSession,
      onDeviceRevoked,
      now: () => clock,
    });

    const w = manager.openPairingWindow();
    const paired = await manager.pair({
      pin: w.pin,
      device_name: "iPad",
      platform: "ios",
    });
    if (!paired.ok) throw new Error("expected pair success");

    // Rotate activates the new token immediately while keeping the previous
    // token valid only for normal in-flight requests within the bounded grace window.
    const rotated = manager.rotateToken(paired.payload.device_id);
    expect(rotated?.token.startsWith("lmc_")).toBe(true);
    expect(manager.authenticateToken(rotated!.token)?.device_id).toBe(
      paired.payload.device_id,
    );
    expect(
      manager.authenticateToken(rotated!.token, { allowGrace: false })
        ?.device_id,
    ).toBe(paired.payload.device_id);
    expect(manager.authenticateToken(paired.payload.token)?.device_id).toBe(
      paired.payload.device_id,
    );
    expect(
      manager.authenticateToken(paired.payload.token, { allowGrace: false }),
    ).toBeUndefined();

    // Advancing to the end of the grace TTL rejects the previous token.
    clock += TOKEN_ROTATION_GRACE_MS;
    expect(manager.authenticateToken(paired.payload.token)).toBeUndefined();
    expect(manager.authenticateToken(rotated!.token)?.device_id).toBe(
      paired.payload.device_id,
    );

    // Update stored session cookie.
    manager.updateDeviceSession(
      paired.payload.device_id,
      "refreshed_cookie_99",
    );
    expect(
      manager.getDeviceSession(paired.payload.device_id)?.session_cookie,
    ).toBe("refreshed_cookie_99");

    // Revoke deletes token, fires callback synchronously, and calls logout for dedicated session.
    expect(manager.revokeDevice(paired.payload.device_id)).toBe(true);
    expect(manager.authenticateToken(rotated!.token)).toBeUndefined();
    expect(onDeviceRevoked).toHaveBeenCalledWith(paired.payload.device_id);
    expect(logoutDedicatedSession).toHaveBeenCalledWith("refreshed_cookie_99");
  });

  it("enforces fail-closed rotation grace bounds on second rotate, revocation, cross-device isolation, and disk reload", async () => {
    let clock = 1_700_000_000_000;
    const { dir, manager } = createManager({ now: () => clock });

    const w1 = manager.openPairingWindow();
    const deviceA = await manager.pair({
      pin: w1.pin,
      device_name: "Phone A",
      platform: "ios",
    });
    if (!deviceA.ok) throw new Error("expected pair A success");

    const w2 = manager.openPairingWindow();
    const deviceB = await manager.pair({
      pin: w2.pin,
      device_name: "Phone B",
      platform: "android",
    });
    if (!deviceB.ok) throw new Error("expected pair B success");

    const tokenA1 = deviceA.payload.token;
    const tokenB1 = deviceB.payload.token;

    // First rotation on A: T1 enters bounded grace; T2 is active.
    const rotA2 = manager.rotateToken(deviceA.payload.device_id)!;
    const tokenA2 = rotA2.token;

    // Using T2 does not prematurely drop T1 before TTL, protecting out-of-order
    // in-flight requests arriving behind a warm keep-alive request.
    expect(manager.authenticateToken(tokenA2)?.device_id).toBe(
      deviceA.payload.device_id,
    );
    expect(manager.authenticateToken(tokenA1)?.device_id).toBe(
      deviceA.payload.device_id,
    );
    expect(
      manager.authenticateToken(tokenA1, { allowGrace: false }),
    ).toBeUndefined();

    // Unknown tokens remain rejected during active grace.
    expect(
      manager.authenticateToken("lmc_unknown_token_value_1234567890"),
    ).toBeUndefined();

    // Touching the device and flushing during grace never writes the old hash back to disk.
    manager.touchDevice(deviceA.payload.device_id);
    manager.flush();

    // Reloading from disk never resurrects the in-memory grace token.
    const reloadedBeforeSecondRotate = createManager({
      dir,
      now: () => clock,
    }).manager;
    expect(
      reloadedBeforeSecondRotate.authenticateToken(tokenA1),
    ).toBeUndefined();
    expect(
      reloadedBeforeSecondRotate.authenticateToken(tokenA2)?.device_id,
    ).toBe(deviceA.payload.device_id);

    // Second rotation immediately invalidates T-2 (tokenA1) while granting grace only to T-1 (tokenA2).
    clock += 1_000;
    const rotA3 = manager.rotateToken(deviceA.payload.device_id)!;
    const tokenA3 = rotA3.token;
    expect(manager.authenticateToken(tokenA1)).toBeUndefined();
    expect(manager.authenticateToken(tokenA2)?.device_id).toBe(
      deviceA.payload.device_id,
    );
    expect(manager.authenticateToken(tokenA3)?.device_id).toBe(
      deviceA.payload.device_id,
    );

    // Grace token is strictly scoped to device A and unaffected by revoking device B.
    const rotB2 = manager.rotateToken(deviceB.payload.device_id)!;
    expect(manager.revokeDevice(deviceB.payload.device_id)).toBe(true);
    expect(manager.authenticateToken(tokenB1)).toBeUndefined();
    expect(manager.authenticateToken(rotB2.token)).toBeUndefined();
    expect(manager.authenticateToken(tokenA2)?.device_id).toBe(
      deviceA.payload.device_id,
    );
    expect(manager.authenticateToken(tokenA3)?.device_id).toBe(
      deviceA.payload.device_id,
    );

    // Revoking device A immediately invalidates BOTH active token (T3) and grace token (T2).
    expect(manager.revokeDevice(deviceA.payload.device_id)).toBe(true);
    expect(manager.authenticateToken(tokenA3)).toBeUndefined();
    expect(manager.authenticateToken(tokenA2)).toBeUndefined();

    // Restart/reload after revocation never resurrects any token.
    const reloadedAfterRevoke = createManager({
      dir,
      now: () => clock,
    }).manager;
    expect(reloadedAfterRevoke.authenticateToken(tokenA1)).toBeUndefined();
    expect(reloadedAfterRevoke.authenticateToken(tokenA2)).toBeUndefined();
    expect(reloadedAfterRevoke.authenticateToken(tokenA3)).toBeUndefined();
    expect(reloadedAfterRevoke.authenticateToken(tokenB1)).toBeUndefined();
    expect(reloadedAfterRevoke.authenticateToken(rotB2.token)).toBeUndefined();
  });

  it("disables previous-token grace when rotationGraceMs is 0", async () => {
    const { manager } = createManager({ rotationGraceMs: 0 });
    const w = manager.openPairingWindow();
    const paired = await manager.pair({
      pin: w.pin,
      device_name: "Zero Grace Phone",
      platform: "ios",
    });
    if (!paired.ok) throw new Error("expected pair success");

    const rotated = manager.rotateToken(paired.payload.device_id)!;
    expect(manager.authenticateToken(paired.payload.token)).toBeUndefined();
    expect(manager.authenticateToken(rotated.token)?.device_id).toBe(
      paired.payload.device_id,
    );
  });

  it("does not log out desktop session when revoking a delegated device", async () => {
    const logoutDedicatedSession = vi.fn(async () => {});
    const { manager } = createManager({
      sessionMode: "delegated",
      logoutDedicatedSession,
    });
    const w = manager.openPairingWindow();
    const paired = await manager.pair({
      pin: w.pin,
      device_name: "Android",
      platform: "android",
    });
    if (!paired.ok) throw new Error("expected pair success");

    manager.revokeDevice(paired.payload.device_id);
    expect(logoutDedicatedSession).not.toHaveBeenCalled();
  });

  it("formats pairing URIs, compares constant-time values, and extracts cookies", () => {
    const uri = buildPairingUri({
      host: "192.168.1.10",
      port: 48210,
      tls: true,
      fingerprint: "FP_VAL",
      code: "SECRET_CODE",
      name: "My MacBook",
      tailscale: "100.64.0.8",
    });
    expect(uri).toBe(
      "lingerx://pair?v=1&host=192.168.1.10&port=48210&tls=1&fp=FP_VAL&code=SECRET_CODE&name=My%20MacBook&ts=100.64.0.8",
    );

    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(
      extractSessionFromSetCookie([
        "other=1; Path=/",
        "teamhub_session=tok123; Path=/; HttpOnly",
      ]),
    ).toBe("tok123");
    expect(
      extractSessionFromCookieHeader("foo=bar; teamhub_session=tok456; baz=1"),
    ).toBe("tok456");
  });

  it("normalizes PIN spaces/hyphens, reports structured invalid_pin details, and tracks pairing completion & outcomes without false expiry", async () => {
    let releaseMint!: () => void;
    const mintGate = new Promise<void>((resolve) => {
      releaseMint = resolve;
    });
    const { manager } = createManager({
      mintSession: async () => {
        await mintGate;
        return {
          sessionCookie: "sess_pin_ok",
          sessionMode: "dedicated",
        };
      },
    });

    const w = manager.openPairingWindow();
    expect(manager.lastPairingOutcome()).toBeUndefined();

    // Wrong PIN returns structured details distinguishing invalid_pin + remaining attempts.
    const wrongPin = await manager.pair({
      pin: w.pin === "000000" ? "999999" : "000000",
      device_name: "Phone",
      platform: "ios",
    });
    expect(wrongPin).toMatchObject({
      ok: false,
      status: 401,
      code: "INVALID_CODE",
      details: {
        reason: "invalid_pin",
        remaining_attempts: 4,
      },
    });

    // Wrong QR secret distinguishes invalid_code.
    const wrongCode = await manager.pair({
      code: "totally-wrong-secret",
      device_name: "Phone",
      platform: "ios",
    });
    expect(wrongCode).toMatchObject({
      ok: false,
      status: 401,
      code: "INVALID_CODE",
      details: {
        reason: "invalid_code",
        remaining_attempts: 3,
      },
    });

    // Spaced PIN (matching displayed "123 456" formatting) succeeds cleanly.
    const formattedPin = `${w.pin.slice(0, 3)} ${w.pin.slice(3)}`;
    const pairingPromise = manager.pair({
      pin: formattedPin,
      device_name: "Alex's iPhone",
      platform: "ios",
    });
    // While mintDeviceSession is awaited, pairingInProgress is true so UI never flashes expired.
    expect(manager.isPairingCompleting()).toBe(true);
    releaseMint();

    const paired = await pairingPromise;
    expect(paired.ok).toBe(true);
    expect(manager.isPairingCompleting()).toBe(false);
    expect(manager.lastPairingOutcome()).toMatchObject({
      kind: "paired",
      deviceName: "Alex's iPhone",
    });

    // Session unavailable records session_unavailable instead of expired.
    const noSession = createManager({
      mintSession: async () => undefined,
    }).manager;
    const w2 = noSession.openPairingWindow();
    const unavailable = await noSession.pair({
      pin: `${w2.pin.slice(0, 3)}-${w2.pin.slice(3)}`,
      device_name: "Phone",
      platform: "ios",
    });
    expect(unavailable).toMatchObject({
      ok: false,
      status: 503,
      code: "SESSION_UNAVAILABLE",
    });
    expect(noSession.lastPairingOutcome()).toMatchObject({
      kind: "session_unavailable",
    });
  });

  it("preserves in-flight completing state and prevents stale mint from clobbering newer pairing windows (#821)", async () => {
    let releaseFirstMint!: () => void;
    let releaseSecondMint!: () => void;
    let mintCall = 0;
    const { manager } = createManager({
      mintSession: async () => {
        mintCall += 1;
        if (mintCall === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstMint = resolve;
          });
          return { sessionCookie: "sess_first", sessionMode: "dedicated" };
        }
        await new Promise<void>((resolve) => {
          releaseSecondMint = resolve;
        });
        return { sessionCookie: "sess_second", sessionMode: "dedicated" };
      },
    });

    const w1 = manager.openPairingWindow();
    const firstPair = manager.pair({
      code: w1.pair_secret,
      device_name: "Phone 1",
      platform: "android",
    });
    expect(manager.isPairingCompleting()).toBe(true);
    expect(manager.isPairingOpen()).toBe(false);

    // Reopen a fresh pairing window while first mint is still in flight.
    const w2 = manager.openPairingWindow();
    expect(manager.isPairingOpen()).toBe(true);
    expect(manager.isPairingCompleting()).toBe(true);
    expect(manager.lastPairingOutcome()).toBeUndefined();

    // First mint finishes while w2 is still open: completing clears, w2 outcome stays undefined.
    releaseFirstMint();
    const firstResult = await firstPair;
    expect(firstResult.ok).toBe(true);
    expect(manager.isPairingOpen()).toBe(true);
    expect(manager.isPairingCompleting()).toBe(false);
    expect(manager.lastPairingOutcome()).toBeUndefined();

    // Start second mint, then open+close a third window before second mint finishes.
    const secondPair = manager.pair({
      code: w2.pair_secret,
      device_name: "Phone 2",
      platform: "android",
    });
    expect(manager.isPairingCompleting()).toBe(true);
    manager.openPairingWindow();
    manager.closePairingWindow();
    expect(manager.lastPairingOutcome()?.kind).toBe("closed");
    expect(manager.isPairingCompleting()).toBe(true);

    releaseSecondMint();
    const secondResult = await secondPair;
    expect(secondResult.ok).toBe(true);
    expect(manager.isPairingCompleting()).toBe(false);
    // Stale second mint must not overwrite the explicit closed outcome of window 3.
    expect(manager.lastPairingOutcome()?.kind).toBe("closed");
  });
});
