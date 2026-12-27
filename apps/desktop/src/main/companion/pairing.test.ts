import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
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
    monotonicNow?: () => number;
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
    ...(options.monotonicNow ? { monotonicNow: options.monotonicNow } : {}),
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

  it("rotates tokens with strict default auth and explicit bounded grace, updates sessions, and revokes devices with dedicated logout cleanup", async () => {
    let clock = 1_700_000_000_000;
    let mono = 1_000;
    const logoutDedicatedSession = vi.fn(async () => {});
    const onDeviceRevoked = vi.fn();
    const { manager } = createManager({
      sessionMode: "dedicated",
      logoutDedicatedSession,
      onDeviceRevoked,
      now: () => clock,
      monotonicNow: () => mono,
    });

    const w = manager.openPairingWindow();
    const paired = await manager.pair({
      pin: w.pin,
      device_name: "iPad",
      platform: "ios",
    });
    if (!paired.ok) throw new Error("expected pair success");

    // Default authenticateToken rejects the old token immediately after rotation
    // while explicit allowGrace: true accepts it within the bounded window.
    const rotated = manager.rotateToken(paired.payload.device_id);
    expect(rotated?.token.startsWith("lmc_")).toBe(true);
    expect(manager.authenticateToken(paired.payload.token)).toBeUndefined();
    expect(manager.authenticateToken(rotated!.token)?.device_id).toBe(
      paired.payload.device_id,
    );
    expect(
      manager.authenticateToken(paired.payload.token, { allowGrace: true })
        ?.device_id,
    ).toBe(paired.payload.device_id);

    // Advancing to the exact end of the grace TTL rejects the previous token.
    clock += TOKEN_ROTATION_GRACE_MS;
    mono += TOKEN_ROTATION_GRACE_MS;
    expect(
      manager.authenticateToken(paired.payload.token, { allowGrace: true }),
    ).toBeUndefined();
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
    let mono = 1_000;
    const { dir, manager } = createManager({
      now: () => clock,
      monotonicNow: () => mono,
    });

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

    // Default auth rejects T1 immediately; opt-in grace accepts T1 even after
    // T2 is used so out-of-order in-flight reads still succeed before TTL.
    expect(manager.authenticateToken(tokenA2)?.device_id).toBe(
      deviceA.payload.device_id,
    );
    expect(manager.authenticateToken(tokenA1)).toBeUndefined();
    expect(
      manager.authenticateToken(tokenA1, { allowGrace: true })?.device_id,
    ).toBe(deviceA.payload.device_id);

    // Unknown tokens remain rejected during active grace.
    expect(
      manager.authenticateToken("lmc_unknown_token_value_1234567890", {
        allowGrace: true,
      }),
    ).toBeUndefined();

    // Touching the device and flushing during grace never writes the old hash back to disk.
    manager.touchDevice(deviceA.payload.device_id);
    manager.flush();

    // Reloading from disk never resurrects the in-memory grace token.
    const reloadedBeforeSecondRotate = createManager({
      dir,
      now: () => clock,
      monotonicNow: () => mono,
    }).manager;
    expect(
      reloadedBeforeSecondRotate.authenticateToken(tokenA1, {
        allowGrace: true,
      }),
    ).toBeUndefined();
    expect(
      reloadedBeforeSecondRotate.authenticateToken(tokenA2)?.device_id,
    ).toBe(deviceA.payload.device_id);

    // Second rotation immediately invalidates T-2 (tokenA1) while granting grace only to T-1 (tokenA2).
    clock += 1_000;
    mono += 1_000;
    const rotA3 = manager.rotateToken(deviceA.payload.device_id)!;
    const tokenA3 = rotA3.token;
    expect(
      manager.authenticateToken(tokenA1, { allowGrace: true }),
    ).toBeUndefined();
    expect(manager.authenticateToken(tokenA2)).toBeUndefined();
    expect(
      manager.authenticateToken(tokenA2, { allowGrace: true })?.device_id,
    ).toBe(deviceA.payload.device_id);
    expect(manager.authenticateToken(tokenA3)?.device_id).toBe(
      deviceA.payload.device_id,
    );

    // Grace token is strictly scoped to device A and unaffected by revoking device B.
    const rotB2 = manager.rotateToken(deviceB.payload.device_id)!;
    expect(manager.revokeDevice(deviceB.payload.device_id)).toBe(true);
    expect(
      manager.authenticateToken(tokenB1, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      manager.authenticateToken(rotB2.token, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      manager.authenticateToken(tokenA2, { allowGrace: true })?.device_id,
    ).toBe(deviceA.payload.device_id);
    expect(manager.authenticateToken(tokenA3)?.device_id).toBe(
      deviceA.payload.device_id,
    );

    // Revoking device A immediately invalidates BOTH active token (T3) and grace token (T2).
    expect(manager.revokeDevice(deviceA.payload.device_id)).toBe(true);
    expect(
      manager.authenticateToken(tokenA3, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      manager.authenticateToken(tokenA2, { allowGrace: true }),
    ).toBeUndefined();

    // Restart/reload after revocation never resurrects any token.
    const reloadedAfterRevoke = createManager({
      dir,
      now: () => clock,
      monotonicNow: () => mono,
    }).manager;
    expect(
      reloadedAfterRevoke.authenticateToken(tokenA1, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      reloadedAfterRevoke.authenticateToken(tokenA2, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      reloadedAfterRevoke.authenticateToken(tokenA3, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      reloadedAfterRevoke.authenticateToken(tokenB1, { allowGrace: true }),
    ).toBeUndefined();
    expect(
      reloadedAfterRevoke.authenticateToken(rotB2.token, { allowGrace: true }),
    ).toBeUndefined();
  });

  it("enforces dual monotonic and wall-clock grace expiry and caps oversized grace options", async () => {
    // (a) 1-hour backward wall-clock step cannot extend grace past monotonic deadline.
    {
      let wall = 1_700_000_000_000;
      let mono = 10_000;
      const { manager } = createManager({
        now: () => wall,
        monotonicNow: () => mono,
      });
      const w = manager.openPairingWindow();
      const paired = await manager.pair({
        pin: w.pin,
        device_name: "Wall Rollback Phone",
        platform: "ios",
      });
      if (!paired.ok) throw new Error("expected pair success");
      const rotated = manager.rotateToken(paired.payload.device_id)!;

      // Roll wall clock back 1 hour while monotonic advances past 15,000ms.
      wall -= 3_600_000;
      mono += TOKEN_ROTATION_GRACE_MS + 1;
      expect(
        manager.authenticateToken(paired.payload.token, { allowGrace: true }),
      ).toBeUndefined();
      expect(manager.authenticateToken(rotated.token)?.device_id).toBe(
        paired.payload.device_id,
      );
    }

    // (b) Forward wall-clock jump (e.g. host suspend/wake) expires grace immediately
    // even if monotonic clock barely moved.
    {
      let wall = 1_700_000_000_000;
      let mono = 10_000;
      const { manager } = createManager({
        now: () => wall,
        monotonicNow: () => mono,
      });
      const w = manager.openPairingWindow();
      const paired = await manager.pair({
        pin: w.pin,
        device_name: "Suspend Phone",
        platform: "ios",
      });
      if (!paired.ok) throw new Error("expected pair success");
      manager.rotateToken(paired.payload.device_id);

      wall += TOKEN_ROTATION_GRACE_MS + 1_000;
      mono += 10;
      expect(
        manager.authenticateToken(paired.payload.token, { allowGrace: true }),
      ).toBeUndefined();
    }

    // (c) Exact boundary equality (elapsed === graceMs) expires grace on either clock.
    {
      let wall = 1_700_000_000_000;
      let mono = 10_000;
      const { manager } = createManager({
        now: () => wall,
        monotonicNow: () => mono,
        rotationGraceMs: 2_000,
      });
      const w = manager.openPairingWindow();
      const paired = await manager.pair({
        pin: w.pin,
        device_name: "Boundary Phone",
        platform: "ios",
      });
      if (!paired.ok) throw new Error("expected pair success");
      manager.rotateToken(paired.payload.device_id);

      wall += 1_999;
      mono += 1_999;
      expect(
        manager.authenticateToken(paired.payload.token, { allowGrace: true })
          ?.device_id,
      ).toBe(paired.payload.device_id);

      mono += 1; // monotonic elapsed === 2_000 === graceMs
      expect(
        manager.authenticateToken(paired.payload.token, { allowGrace: true }),
      ).toBeUndefined();
    }

    // (d) Oversized rotationGraceMs is capped at TOKEN_ROTATION_GRACE_MS (15,000ms).
    {
      let wall = 1_700_000_000_000;
      let mono = 10_000;
      const { manager } = createManager({
        now: () => wall,
        monotonicNow: () => mono,
        rotationGraceMs: 600_000,
      });
      const w = manager.openPairingWindow();
      const paired = await manager.pair({
        pin: w.pin,
        device_name: "Capped Grace Phone",
        platform: "ios",
      });
      if (!paired.ok) throw new Error("expected pair success");
      manager.rotateToken(paired.payload.device_id);

      wall += TOKEN_ROTATION_GRACE_MS - 1;
      mono += TOKEN_ROTATION_GRACE_MS - 1;
      expect(
        manager.authenticateToken(paired.payload.token, { allowGrace: true })
          ?.device_id,
      ).toBe(paired.payload.device_id);

      wall += 1;
      mono += 1;
      expect(
        manager.authenticateToken(paired.payload.token, { allowGrace: true }),
      ).toBeUndefined();
    }
  });

  it("persists before publishing rotation and runs live teardown while surfacing I/O errors on revoke failure", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;

    const onDeviceRevoked = vi.fn();
    const { dir, manager } = createManager({ onDeviceRevoked });

    const w1 = manager.openPairingWindow();
    const devA = await manager.pair({
      pin: w1.pin,
      device_name: "Phone A",
      platform: "ios",
    });
    if (!devA.ok) throw new Error("expected pair A success");

    const w2 = manager.openPairingWindow();
    const devB = await manager.pair({
      pin: w2.pin,
      device_name: "Phone B",
      platform: "android",
    });
    if (!devB.ok) throw new Error("expected pair B success");

    const devicesBefore = readFileSync(path.join(dir, "devices.json"), "utf8");

    // 1. EACCES on directory during rotateToken: throws, leaves memory unchanged
    // on the still-persisted active token, and creates no grace slot.
    chmodSync(dir, 0o500);
    try {
      expect(() => manager.rotateToken(devA.payload.device_id)).toThrow();
      expect(manager.authenticateToken(devA.payload.token)?.device_id).toBe(
        devA.payload.device_id,
      );
      expect(readFileSync(path.join(dir, "devices.json"), "utf8")).toBe(
        devicesBefore,
      );
    } finally {
      chmodSync(dir, 0o700);
    }

    // Rotate A cleanly once directory is writable so A has both active and grace tokens.
    const rotA2 = manager.rotateToken(devA.payload.device_id)!;
    expect(
      manager.authenticateToken(devA.payload.token, { allowGrace: true })
        ?.device_id,
    ).toBe(devA.payload.device_id);

    // 2. EACCES on directory during revokeDevice (devices.json + device-sessions.json fail):
    // must still clear active + grace tokens in memory, fire onDeviceRevoked, and rethrow.
    chmodSync(dir, 0o500);
    try {
      expect(() => manager.revokeDevice(devA.payload.device_id)).toThrow();
      expect(onDeviceRevoked).toHaveBeenCalledWith(devA.payload.device_id);
      expect(
        manager.authenticateToken(rotA2.token, { allowGrace: true }),
      ).toBeUndefined();
      expect(
        manager.authenticateToken(devA.payload.token, { allowGrace: true }),
      ).toBeUndefined();
    } finally {
      chmodSync(dir, 0o700);
    }

    // 3. Session-file persistence failure (devices.json succeeds, device-sessions.json fails):
    // must still clear in-memory auth, fire onDeviceRevoked, and rethrow the error.
    const w3 = manager.openPairingWindow();
    const devC = await manager.pair({
      pin: w3.pin,
      device_name: "Phone C",
      platform: "ios",
    });
    if (!devC.ok) throw new Error("expected pair C success");
    const rotC2 = manager.rotateToken(devC.payload.device_id)!;

    const sessionsPath = path.join(dir, "device-sessions.json");
    rmSync(sessionsPath, { force: true });
    mkdirSync(sessionsPath);
    try {
      expect(() => manager.revokeDevice(devC.payload.device_id)).toThrow();
      expect(onDeviceRevoked).toHaveBeenCalledWith(devC.payload.device_id);
      expect(
        manager.authenticateToken(rotC2.token, { allowGrace: true }),
      ).toBeUndefined();
      expect(
        manager.authenticateToken(devC.payload.token, { allowGrace: true }),
      ).toBeUndefined();
    } finally {
      rmSync(sessionsPath, { recursive: true, force: true });
    }

    // 4. EACCES during revokeAllDevices with multiple remaining devices:
    // must tear down every remaining device before rethrowing.
    const w4 = manager.openPairingWindow();
    const devD = await manager.pair({
      pin: w4.pin,
      device_name: "Phone D",
      platform: "android",
    });
    if (!devD.ok) throw new Error("expected pair D success");

    chmodSync(dir, 0o500);
    try {
      expect(() => manager.revokeAllDevices()).toThrow();
      expect(onDeviceRevoked).toHaveBeenCalledWith(devB.payload.device_id);
      expect(onDeviceRevoked).toHaveBeenCalledWith(devD.payload.device_id);
      expect(
        manager.authenticateToken(devB.payload.token, { allowGrace: true }),
      ).toBeUndefined();
      expect(
        manager.authenticateToken(devD.payload.token, { allowGrace: true }),
      ).toBeUndefined();
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("repairs disk snapshots on revokeAll retry, revokeDevice retry, and flush after transient device/session I/O failures", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;

    const pairTwo = async (manager: PairingManager) => {
      const w1 = manager.openPairingWindow();
      const first = await manager.pair({
        pin: w1.pin,
        device_name: "Phone 1",
        platform: "ios",
      });
      if (!first.ok) throw new Error("expected first pair success");

      const w2 = manager.openPairingWindow();
      const second = await manager.pair({
        pin: w2.pin,
        device_name: "Phone 2",
        platform: "android",
      });
      if (!second.ok) throw new Error("expected second pair success");
      return { first: first.payload, second: second.payload };
    };

    const assertZeroOnDisk = (
      dir: string,
      deviceIds: readonly string[],
    ): void => {
      const reloaded = createManager({ dir }).manager;
      expect(reloaded.deviceCount()).toBe(0);
      for (const id of deviceIds) {
        expect(reloaded.getDevice(id)).toBeUndefined();
        expect(reloaded.getDeviceSession(id)).toBeUndefined();
      }
      reloaded.flush();
    };

    // Case 1: device-only write failure (devices.json blocked while original
    // populated snapshot is preserved, sessions succeed) -> retry revokeAllDevices repairs disk.
    {
      const { dir, manager } = createManager();
      const { first, second } = await pairTwo(manager);
      const devicesPath = path.join(dir, "devices.json");
      const backupDevicesPath = path.join(dir, "devices.json.bak");
      const originalDevicesRaw = readFileSync(devicesPath, "utf8");
      renameSync(devicesPath, backupDevicesPath);
      mkdirSync(devicesPath);
      try {
        expect(() => manager.revokeAllDevices()).toThrow();
        expect(manager.deviceCount()).toBe(0);
        // Retry while still blocked must continue surfacing the persistence error.
        expect(() => manager.revokeAllDevices()).toThrow();
      } finally {
        rmSync(devicesPath, { recursive: true, force: true });
        renameSync(backupDevicesPath, devicesPath);
      }
      expect(existsSync(devicesPath)).toBe(true);
      expect(readFileSync(devicesPath, "utf8")).toBe(originalDevicesRaw);
      expect(readFileSync(devicesPath, "utf8")).toContain(first.device_id);
      expect(readFileSync(devicesPath, "utf8")).toContain(second.device_id);

      expect(manager.revokeAllDevices()).toBe(0);
      expect(existsSync(devicesPath)).toBe(true);
      expect(JSON.parse(readFileSync(devicesPath, "utf8"))).toEqual({
        devices: [],
      });
      assertZeroOnDisk(dir, [first.device_id, second.device_id]);
    }

    // Case 2: session-only write failure (devices.json succeeds, device-sessions.json
    // blocked while original populated snapshot is preserved) -> flush() repairs disk.
    {
      const { dir, manager } = createManager();
      const { first, second } = await pairTwo(manager);
      const sessionsPath = path.join(dir, "device-sessions.json");
      const backupSessionsPath = path.join(dir, "device-sessions.json.bak");
      const originalSessionsRaw = readFileSync(sessionsPath, "utf8");
      renameSync(sessionsPath, backupSessionsPath);
      mkdirSync(sessionsPath);
      try {
        expect(() => manager.revokeAllDevices()).toThrow();
        expect(manager.deviceCount()).toBe(0);
        // Flush while still blocked must continue surfacing the persistence error.
        expect(() => manager.flush()).toThrow();
      } finally {
        rmSync(sessionsPath, { recursive: true, force: true });
        renameSync(backupSessionsPath, sessionsPath);
      }
      expect(existsSync(sessionsPath)).toBe(true);
      expect(readFileSync(sessionsPath, "utf8")).toBe(originalSessionsRaw);
      expect(readFileSync(sessionsPath, "utf8")).toContain(first.device_id);
      expect(readFileSync(sessionsPath, "utf8")).toContain(second.device_id);

      manager.flush();
      expect(existsSync(sessionsPath)).toBe(true);
      expect(JSON.parse(readFileSync(sessionsPath, "utf8"))).toEqual({
        sessions: {},
      });
      assertZeroOnDisk(dir, [first.device_id, second.device_id]);
    }

    // Case 3a: read-only directory EACCES failing both snapshots -> retry revokeAllDevices repairs disk.
    {
      const { dir, manager } = createManager();
      const { first, second } = await pairTwo(manager);
      chmodSync(dir, 0o500);
      try {
        expect(() => manager.revokeAllDevices()).toThrow();
        expect(manager.deviceCount()).toBe(0);
        expect(() => manager.revokeAllDevices()).toThrow();
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(readFileSync(path.join(dir, "devices.json"), "utf8")).toContain(
        first.device_id,
      );
      expect(
        readFileSync(path.join(dir, "device-sessions.json"), "utf8"),
      ).toContain(second.device_id);
      expect(manager.revokeAllDevices()).toBe(0);
      expect(
        JSON.parse(readFileSync(path.join(dir, "devices.json"), "utf8")),
      ).toEqual({ devices: [] });
      expect(
        JSON.parse(
          readFileSync(path.join(dir, "device-sessions.json"), "utf8"),
        ),
      ).toEqual({ sessions: {} });
      assertZeroOnDisk(dir, [first.device_id, second.device_id]);
    }

    // Case 3b: read-only directory EACCES failing both snapshots -> flush() repairs disk.
    {
      const { dir, manager } = createManager();
      const { first, second } = await pairTwo(manager);
      chmodSync(dir, 0o500);
      try {
        expect(() => manager.revokeAllDevices()).toThrow();
        expect(manager.deviceCount()).toBe(0);
        expect(() => manager.flush()).toThrow();
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(readFileSync(path.join(dir, "devices.json"), "utf8")).toContain(
        first.device_id,
      );
      expect(
        readFileSync(path.join(dir, "device-sessions.json"), "utf8"),
      ).toContain(second.device_id);
      manager.flush();
      expect(
        JSON.parse(readFileSync(path.join(dir, "devices.json"), "utf8")),
      ).toEqual({ devices: [] });
      expect(
        JSON.parse(
          readFileSync(path.join(dir, "device-sessions.json"), "utf8"),
        ),
      ).toEqual({ sessions: {} });
      assertZeroOnDisk(dir, [first.device_id, second.device_id]);
    }

    // Case 3c: read-only directory EACCES during single revokeDevice -> retry revokeDevice repairs disk.
    {
      const { dir, manager } = createManager();
      const { first, second } = await pairTwo(manager);
      chmodSync(dir, 0o500);
      try {
        expect(() => manager.revokeDevice(first.device_id)).toThrow();
        expect(manager.getDevice(first.device_id)).toBeUndefined();
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(manager.revokeDevice(first.device_id)).toBe(false);
      const reloaded = createManager({ dir }).manager;
      expect(reloaded.deviceCount()).toBe(1);
      expect(reloaded.getDevice(first.device_id)).toBeUndefined();
      expect(reloaded.getDeviceSession(first.device_id)).toBeUndefined();
      expect(reloaded.getDevice(second.device_id)).toBeDefined();
      reloaded.flush();
    }
  });

  it("rolls back failed pair() persistence without leaking undelivered devices on flush/retry or sticking completing state", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;

    // 1a. Full read-only 0500 dir -> pair() throws EACCES -> restore 0700 ->
    // flush() never persists the failed pairing, completing state clears, and
    // a subsequent valid pair() succeeds.
    {
      const logoutDedicatedSession = vi.fn(async () => {});
      const { dir, manager } = createManager({ logoutDedicatedSession });
      const w1 = manager.openPairingWindow();
      chmodSync(dir, 0o500);
      try {
        await expect(
          manager.pair({
            pin: w1.pin,
            device_name: "Failed Phone",
            platform: "ios",
          }),
        ).rejects.toThrow();
        expect(manager.isPairingCompleting()).toBe(false);
        expect(manager.deviceCount()).toBe(0);
      } finally {
        chmodSync(dir, 0o700);
      }

      manager.flush();
      const reloadedAfterFlush = createManager({ dir }).manager;
      expect(reloadedAfterFlush.deviceCount()).toBe(0);
      expect(logoutDedicatedSession).toHaveBeenCalledTimes(1);

      const w2 = manager.openPairingWindow();
      const okPair = await manager.pair({
        pin: w2.pin,
        device_name: "Recovered Phone",
        platform: "ios",
      });
      expect(okPair.ok).toBe(true);
      expect(manager.isPairingCompleting()).toBe(false);
      expect(manager.deviceCount()).toBe(1);
    }

    // 1b. Prior failed revoke stays pending across a failed pair() under 0500;
    // restoring 0700 and retrying revokeAllDevices() repairs the prior removal
    // without ever persisting the failed pairing addition.
    {
      const { dir, manager } = createManager();
      const w0 = manager.openPairingWindow();
      const initial = await manager.pair({
        pin: w0.pin,
        device_name: "Original Phone",
        platform: "ios",
      });
      if (!initial.ok) throw new Error("expected initial pair success");

      const wFail = manager.openPairingWindow();
      chmodSync(dir, 0o500);
      try {
        expect(() => manager.revokeAllDevices()).toThrow();
        await expect(
          manager.pair({
            pin: wFail.pin,
            device_name: "Failed New Phone",
            platform: "android",
          }),
        ).rejects.toThrow();
        expect(manager.isPairingCompleting()).toBe(false);
        expect(manager.deviceCount()).toBe(0);
      } finally {
        chmodSync(dir, 0o700);
      }

      expect(manager.revokeAllDevices()).toBe(0);
      const reloaded = createManager({ dir }).manager;
      expect(reloaded.deviceCount()).toBe(0);
      expect(reloaded.getDevice(initial.payload.device_id)).toBeUndefined();
      expect(
        reloaded.getDeviceSession(initial.payload.device_id),
      ).toBeUndefined();
      reloaded.flush();
    }

    // 2a. Partial write failure: devices.json write succeeds, device-sessions.json
    // write fails -> devices.json rolls back cleanly, restore + flush() leaves
    // 0 orphan devices and 0 orphan sessions.
    {
      const { dir, manager } = createManager();
      const sessionsPath = path.join(dir, "device-sessions.json");
      mkdirSync(sessionsPath);
      const w = manager.openPairingWindow();
      try {
        await expect(
          manager.pair({
            pin: w.pin,
            device_name: "Partial Sessions Fail Phone",
            platform: "ios",
          }),
        ).rejects.toThrow();
        expect(manager.isPairingCompleting()).toBe(false);
        expect(manager.deviceCount()).toBe(0);
      } finally {
        rmSync(sessionsPath, { recursive: true, force: true });
      }
      manager.flush();
      const reloaded = createManager({ dir }).manager;
      expect(reloaded.deviceCount()).toBe(0);
      expect(
        JSON.parse(readFileSync(path.join(dir, "devices.json"), "utf8")),
      ).toEqual({ devices: [] });
      reloaded.flush();
    }

    // 2b. Partial write failure in opposite order: devices.json blocked while
    // device-sessions.json is writable -> fails before writing session, restore
    // + flush() leaves 0 orphan devices and 0 orphan sessions.
    {
      const { dir, manager } = createManager();
      const devicesPath = path.join(dir, "devices.json");
      mkdirSync(devicesPath);
      const w = manager.openPairingWindow();
      try {
        await expect(
          manager.pair({
            pin: w.pin,
            device_name: "Partial Devices Fail Phone",
            platform: "android",
          }),
        ).rejects.toThrow();
        expect(manager.isPairingCompleting()).toBe(false);
        expect(manager.deviceCount()).toBe(0);
      } finally {
        rmSync(devicesPath, { recursive: true, force: true });
      }
      manager.flush();
      const reloaded = createManager({ dir }).manager;
      expect(reloaded.deviceCount()).toBe(0);
      expect(existsSync(path.join(dir, "device-sessions.json"))).toBe(false);
      reloaded.flush();
    }
  });

  it("keeps a refreshed session live and retries the same value after a snapshot write fails", async () => {
    const { dir, manager } = createManager();
    const result = await manager.pair({
      pin: manager.openPairingWindow().pin,
      device_name: "Test phone",
      platform: "ios",
    });
    if (!result.ok) throw new Error("Expected a synthetic device");
    const id = result.payload.device_id;
    const file = path.join(dir, "device-sessions.json");
    renameSync(file, file + ".prior");
    mkdirSync(file);
    try {
      expect(() =>
        manager.updateDeviceSession(id, "sample-next"),
      ).not.toThrow();
      expect(manager.getDeviceSession(id)?.session_cookie).toBe("sample-next");
      expect(() => manager.flush()).toThrow();
    } finally {
      renameSync(file, file + ".blocked");
      renameSync(file + ".prior", file);
    }
    manager.updateDeviceSession(id, "sample-next");
    expect(
      createManager({ dir }).manager.getDeviceSession(id)?.session_cookie,
    ).toBe("sample-next");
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
    expect(
      manager.authenticateToken(paired.payload.token, { allowGrace: true }),
    ).toBeUndefined();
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
