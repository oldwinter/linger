import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import {
  createPointNativeBridge,
  type PointNativeBridge,
} from "./native-ax.js";
import {
  buildWindowsUiaChildEnv,
  computeWindowsUiaSourceHash,
  hasValidWindowsUiaCacheEntry,
  isSafeWindowsCacheDir,
  resolveWindowsUiaCacheDir,
  resolveWindowsUiaReadyTimeoutMs,
  WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
  WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS,
  WINDOWS_UIA_CACHE_DIR_ENV,
  WINDOWS_UIA_CSHARP_SOURCE,
  WINDOWS_UIA_PS_SCRIPT,
  WINDOWS_UIA_SOURCE_HASH,
} from "./windows-uia-helper.js";

const activeBridges: PointNativeBridge[] = [];

function track<T extends PointNativeBridge>(bridge: T): T {
  activeBridges.push(bridge);
  return bridge;
}

afterEach(() => {
  while (activeBridges.length > 0) {
    activeBridges.pop()?.dispose();
  }
});

function createSilentLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
  };
}

function makeFakePeBuffer(size = 8_192): Buffer {
  const buf = Buffer.alloc(size, 0x90);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  return buf;
}

describe("windows-uia-helper", () => {
  it("computes deterministic content-addressed hashes and invalidates on C# source changes", () => {
    const h1 = computeWindowsUiaSourceHash(WINDOWS_UIA_CSHARP_SOURCE);
    const h2 = computeWindowsUiaSourceHash(
      WINDOWS_UIA_CSHARP_SOURCE.replace(/\n/g, "\r\n"),
    );
    const h3 = computeWindowsUiaSourceHash(
      `${WINDOWS_UIA_CSHARP_SOURCE}\n// change`,
    );

    expect(h1).toBe(WINDOWS_UIA_SOURCE_HASH);
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    expect(h2).toBe(h1);
    expect(h3).not.toBe(h1);
  });

  it("selects cold vs warm ready timeouts based on validated cached DLL presence", () => {
    const cacheDir = tempDirectory();

    // Empty cache dir -> cold budget.
    expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(false);
    expect(resolveWindowsUiaReadyTimeoutMs({ cacheDir })).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Truncated or non-PE corrupt DLL -> still cold budget.
    const dllName = `linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-0123456789abcdef.dll`;
    const dllPath = path.join(cacheDir, dllName);
    writeFileSync(dllPath, "corrupt-data", "utf8");
    expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(false);
    expect(resolveWindowsUiaReadyTimeoutMs({ cacheDir })).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Mismatched source hash with valid PE header -> still cold budget.
    writeFileSync(
      path.join(
        cacheDir,
        "linger-point-uia-0000000000000000-0123456789abcdef.dll",
      ),
      makeFakePeBuffer(),
    );
    expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(false);

    // Matching source hash with valid PE header -> warm budget.
    writeFileSync(dllPath, makeFakePeBuffer());
    expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(true);
    expect(resolveWindowsUiaReadyTimeoutMs({ cacheDir })).toEqual({
      timeoutMs: WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS,
      budgetKind: "warm",
    });

    // Forced cold override after prior warm timeout.
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, forceCold: true }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Custom cold/warm and explicit overrides.
    expect(
      resolveWindowsUiaReadyTimeoutMs({
        cacheDir,
        coldReadyTimeoutMs: 12_000,
        warmReadyTimeoutMs: 1_500,
      }),
    ).toEqual({
      timeoutMs: 1_500,
      budgetKind: "warm",
    });
    expect(
      resolveWindowsUiaReadyTimeoutMs({
        cacheDir,
        readyTimeoutMs: 900,
      }),
    ).toEqual({
      timeoutMs: 900,
      budgetKind: "warm",
    });
  });

  it("rejects relative, traversal, UNC, file, and NUL cache paths and passes cache dir only via env", () => {
    expect(isSafeWindowsCacheDir("")).toBe(false);
    expect(isSafeWindowsCacheDir("relative\\cache")).toBe(false);
    expect(isSafeWindowsCacheDir("C:\\Users\\demo\\..\\evil")).toBe(false);
    expect(isSafeWindowsCacheDir("\\\\evil.example\\share\\cache")).toBe(false);
    expect(isSafeWindowsCacheDir("//evil.example/share/cache")).toBe(false);
    expect(isSafeWindowsCacheDir("C:\\Users\\demo\0\\cache")).toBe(false);

    const dir = tempDirectory();
    const regularFile = path.join(dir, "not-a-dir");
    writeFileSync(regularFile, "x", "utf8");
    expect(isSafeWindowsCacheDir(regularFile)).toBe(false);
    expect(isSafeWindowsCacheDir(path.join(regularFile, "child"))).toBe(false);

    // Safe explicit directory containing PowerShell metacharacters stays injection-safe via env.
    const trickyDir = path.join(dir, "user's $cache $(whoami);`dir");
    mkdirSync(trickyDir, { recursive: true });
    expect(isSafeWindowsCacheDir(trickyDir)).toBe(true);
    const resolved = resolveWindowsUiaCacheDir({ cacheDir: trickyDir });
    expect(resolved).toBe(trickyDir);

    const envWithCache = buildWindowsUiaChildEnv(
      { [WINDOWS_UIA_CACHE_DIR_ENV]: "C:\\stale\\value" },
      resolved,
    );
    expect(envWithCache[WINDOWS_UIA_CACHE_DIR_ENV]).toBe(trickyDir);
    expect(WINDOWS_UIA_PS_SCRIPT).toContain("$env:LINGER_POINT_CHAT_CACHE_DIR");
    expect(WINDOWS_UIA_PS_SCRIPT).not.toContain(trickyDir);

    // Unsafe or missing cache dir strips inherited env var so hostile values never propagate.
    const envCleared = buildWindowsUiaChildEnv(
      { [WINDOWS_UIA_CACHE_DIR_ENV]: "\\\\evil\\share" },
      undefined,
    );
    expect(envCleared[WINDOWS_UIA_CACHE_DIR_ENV]).toBeUndefined();

    // Default resolution uses LOCALAPPDATA when explicit cacheDir is absent.
    const defaultFromEnv = resolveWindowsUiaCacheDir({
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
    });
    expect(defaultFromEnv).toBe(
      "C:\\Users\\demo\\AppData\\Local\\Linger\\point-chat-cache",
    );
    expect(
      resolveWindowsUiaCacheDir({
        env: { LOCALAPPDATA: "\\\\evil.example\\appdata" },
      }),
    ).toBeUndefined();
  });

  it("captures stderr tail on startup ready timeout and cleans up the timed-out child", async () => {
    const dir = tempDirectory();
    const helperPath = path.join(dir, "slow-ready.mjs");
    writeFileSync(
      helperPath,
      `
      process.stderr.write("diagnostic-startup-stall\\n");
      setInterval(() => {}, 10_000);
      `,
      "utf8",
    );

    const log = createSilentLog();
    const bridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: helperPath,
        readyTimeoutMs: 120,
        log,
      }),
    );

    await bridge.warmup();
    expect(log.warn).toHaveBeenCalledWith(
      "point-chat native helper ready banner timed out",
      expect.objectContaining({
        timeoutMs: 120,
        stderr: expect.stringContaining("diagnostic-startup-stall"),
      }),
    );
  });

  const describeWin32 = process.platform === "win32" ? describe : describe.skip;

  describeWin32("real Windows PowerShell 5.1 UIA assembly cache", () => {
    it("populates content-addressed cache on cold start, reuses it across idle respawn, probes UIA, recovers from corruption, handles concurrent cold starts, and rejects junctions", async () => {
      const root = tempDirectory();
      const cacheDir = path.join(root, "private's $cache");
      const log = createSilentLog();

      // 1. Cold start + idle respawn warm hit + real UIA query.
      const bridge = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir,
          idleTimeoutMs: 150,
          coldReadyTimeoutMs: 45_000,
          warmReadyTimeoutMs: 12_000,
          log,
        }),
      );

      await bridge.warmup();
      const filesAfterCold = readdirSync(cacheDir);
      const dllFiles = filesAfterCold.filter((name) => name.endsWith(".dll"));
      const tmpFiles = filesAfterCold.filter((name) => name.endsWith(".tmp"));
      expect(dllFiles).toHaveLength(1);
      expect(dllFiles[0]).toMatch(
        new RegExp(
          `^linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-[0-9a-f]{16}\\.dll$`,
        ),
      );
      expect(tmpFiles).toHaveLength(0);
      expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(true);

      const dllFullPath = path.join(cacheDir, dllFiles[0]!);
      const firstMtimeMs = statSync(dllFullPath).mtimeMs;

      // Real UIA probe via listVisibleWindows.
      const listed = await bridge.listVisibleWindows?.({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludePids: [process.pid],
      });
      expect(listed).not.toBeNull();
      expect(Array.isArray(listed?.windows)).toBe(true);

      // Wait past idleTimeoutMs so helper shuts down, then respawn against warm cache.
      await new Promise((resolve) => setTimeout(resolve, 350));
      const listedWarm = await bridge.listVisibleWindows?.({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludePids: [process.pid],
      });
      expect(listedWarm).not.toBeNull();
      expect(statSync(dllFullPath).mtimeMs).toBe(firstMtimeMs);
      bridge.dispose();

      // 2. Corrupt DLL recovery (both garbage bytes and MZ-prefixed invalid PE).
      writeFileSync(dllFullPath, "not-a-valid-assembly", "utf8");
      expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(false);
      const recoverBridge1 = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir,
          coldReadyTimeoutMs: 45_000,
          warmReadyTimeoutMs: 12_000,
          log,
        }),
      );
      await recoverBridge1.warmup();
      expect(hasValidWindowsUiaCacheEntry(cacheDir)).toBe(true);
      expect(readFileSync(dllFullPath).length).toBeGreaterThanOrEqual(4_096);
      recoverBridge1.dispose();

      // MZ-prefixed corrupt PE (passes Node quick header check, caught by CLR Load).
      writeFileSync(dllFullPath, makeFakePeBuffer(8_192));
      const recoverBridge2 = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir,
          coldReadyTimeoutMs: 45_000,
          warmReadyTimeoutMs: 45_000,
          log,
        }),
      );
      await recoverBridge2.warmup();
      const recoveredHit = await recoverBridge2.listVisibleWindows?.({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludePids: [process.pid],
      });
      expect(recoveredHit).not.toBeNull();
      expect(
        readdirSync(cacheDir).filter((name) => name.endsWith(".tmp")),
      ).toHaveLength(0);
      recoverBridge2.dispose();

      // 3. Concurrent cold race against empty cache dir.
      const raceCacheDir = path.join(root, "race-cache");
      const raceA = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir: raceCacheDir,
          coldReadyTimeoutMs: 45_000,
          warmReadyTimeoutMs: 12_000,
          log,
        }),
      );
      const raceB = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir: raceCacheDir,
          coldReadyTimeoutMs: 45_000,
          warmReadyTimeoutMs: 12_000,
          log,
        }),
      );
      const [resA, resB] = await Promise.all([
        raceA.listVisibleWindows?.({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          excludePids: [process.pid],
        }),
        raceB.listVisibleWindows?.({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          excludePids: [process.pid],
        }),
      ]);
      expect(resA).not.toBeNull();
      expect(resB).not.toBeNull();
      const raceEntries = readdirSync(raceCacheDir);
      expect(raceEntries.filter((n) => n.endsWith(".dll"))).toHaveLength(1);
      expect(raceEntries.filter((n) => n.endsWith(".tmp"))).toHaveLength(0);
      raceA.dispose();
      raceB.dispose();

      // 4. NTFS junction cache dir is rejected safely without writing through it.
      const realTarget = path.join(root, "junction-target");
      const junctionDir = path.join(root, "junction-cache");
      mkdirSync(realTarget, { recursive: true });
      execFileSync("cmd.exe", ["/c", "mklink", "/J", junctionDir, realTarget], {
        windowsHide: true,
      });
      expect(isSafeWindowsCacheDir(junctionDir)).toBe(false);
      const junctionBridge = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir: junctionDir,
          coldReadyTimeoutMs: 45_000,
          log,
        }),
      );
      const junctionListed = await junctionBridge.listVisibleWindows?.({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludePids: [process.pid],
      });
      expect(junctionListed).not.toBeNull();
      expect(readdirSync(realTarget)).toHaveLength(0);
      junctionBridge.dispose();
    }, 120_000);
  });
});
