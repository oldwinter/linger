import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fileLogger } from "../log.js";
import { tempDirectory } from "../test-support.js";
import {
  createPointNativeBridge,
  type PointNativeBridge,
} from "./native-ax.js";
import { sanitizeHelperStderr, StderrTailBuffer } from "./native-ax-spawn.js";
import {
  buildWindowsUiaChildEnv,
  cleanupWindowsUiaCacheArtifactsForPid,
  computeWindowsUiaSourceHash,
  hasValidWindowsUiaCacheEntry,
  isSafeWindowsCacheDir,
  resolveExpectedWindowsPowerShellArch,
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

function writeFakeSealedDll(dllPath: string): void {
  writeFileSync(dllPath, makeFakePeBuffer());
  writeFileSync(`${dllPath}.sig`, Buffer.alloc(64, 0xaa));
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

  it("matches exact expected PowerShell architecture before selecting warm timeout budget", () => {
    expect(resolveExpectedWindowsPowerShellArch("x64")).toBe("x64");
    expect(resolveExpectedWindowsPowerShellArch("ia32")).toBe("x86");
    expect(resolveExpectedWindowsPowerShellArch("x86")).toBe("x86");
    expect(resolveExpectedWindowsPowerShellArch("arm64")).toBe("arm64");

    const cacheDir = tempDirectory();

    // Empty cache dir -> cold budget.
    expect(
      hasValidWindowsUiaCacheEntry(cacheDir, WINDOWS_UIA_SOURCE_HASH, "x64"),
    ).toBe(false);
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, expectedArch: "x64" }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Legacy arch-less DLL or x86-only DLL MUST NOT trigger 8s warm budget for x64.
    writeFakeSealedDll(
      path.join(
        cacheDir,
        `linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-0123456789abcdef.dll`,
      ),
    );
    writeFakeSealedDll(
      path.join(
        cacheDir,
        `linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-x86-0123456789abcdef.dll`,
      ),
    );
    expect(
      hasValidWindowsUiaCacheEntry(cacheDir, WINDOWS_UIA_SOURCE_HASH, "x64"),
    ).toBe(false);
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, expectedArch: "x64" }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });
    // The same x86 DLL DOES match when spawning x86.
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, expectedArch: "x86" }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS,
      budgetKind: "warm",
    });

    // Truncated or non-PE corrupt x64 DLL -> still cold budget.
    const x64DllPath = path.join(
      cacheDir,
      `linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-x64-0123456789abcdef.dll`,
    );
    writeFileSync(x64DllPath, "corrupt-data", "utf8");
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, expectedArch: "x64" }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Wrong source hash with x64 arch -> still cold budget.
    writeFakeSealedDll(
      path.join(
        cacheDir,
        "linger-point-uia-0000000000000000-x64-0123456789abcdef.dll",
      ),
    );
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, expectedArch: "x64" }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Valid PE header WITHOUT companion .sig -> still cold budget (requires DPAPI signature).
    writeFileSync(x64DllPath, makeFakePeBuffer());
    expect(
      hasValidWindowsUiaCacheEntry(cacheDir, WINDOWS_UIA_SOURCE_HASH, "x64"),
    ).toBe(false);

    // Exact matching x64 DLL with valid PE header AND companion .sig -> warm budget.
    writeFakeSealedDll(x64DllPath);
    expect(
      hasValidWindowsUiaCacheEntry(cacheDir, WINDOWS_UIA_SOURCE_HASH, "x64"),
    ).toBe(true);
    expect(
      resolveWindowsUiaReadyTimeoutMs({ cacheDir, expectedArch: "x64" }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_WARM_READY_TIMEOUT_MS,
      budgetKind: "warm",
    });

    // Forced cold override after prior warm timeout.
    expect(
      resolveWindowsUiaReadyTimeoutMs({
        cacheDir,
        expectedArch: "x64",
        forceCold: true,
      }),
    ).toEqual({
      timeoutMs: WIN32_POWERSHELL_COLD_READY_TIMEOUT_MS,
      budgetKind: "cold",
    });

    // Custom cold/warm and explicit overrides.
    expect(
      resolveWindowsUiaReadyTimeoutMs({
        cacheDir,
        expectedArch: "x64",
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
        expectedArch: "x64",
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

  it("cleans up only owned PID temp compile directories and .tmp files without touching other PIDs or DLLs", () => {
    const cacheDir = tempDirectory();
    const ownedDir = path.join(cacheDir, "tmp-4242-abcdef123456");
    const otherDir = path.join(cacheDir, "tmp-9999-abcdef123456");
    mkdirSync(ownedDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(ownedDir, "a.cs"), "class A {}", "utf8");
    writeFileSync(path.join(ownedDir, "a.cmdline"), "/t:library", "utf8");
    writeFileSync(
      path.join(cacheDir, "linger-point-uia-abc.4242.deadbeef.tmp"),
      "tmp",
      "utf8",
    );
    const validDll = path.join(
      cacheDir,
      `linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-x64-0123456789abcdef.dll`,
    );
    writeFileSync(validDll, makeFakePeBuffer());

    cleanupWindowsUiaCacheArtifactsForPid(cacheDir, 4242);

    expect(existsSync(ownedDir)).toBe(false);
    expect(
      existsSync(path.join(cacheDir, "linger-point-uia-abc.4242.deadbeef.tmp")),
    ).toBe(false);
    expect(existsSync(otherDir)).toBe(true);
    expect(existsSync(validDll)).toBe(true);
  });

  it("redacts sensitive headers, cookies, tokens, and URL credentials across streamed multi-chunk stderr and fileLogger output", async () => {
    const direct = sanitizeHelperStderr(
      [
        "Authorization: Bearer synthetic-secret-xyz",
        "Proxy-Authorization: Basic dXNlcjpwYXNz",
        "Cookie: session=abc123; theme=dark",
        "Set-Cookie: sid=tok999; HttpOnly",
        "Basic basic-raw-secret",
        "https://alice:pass123@example.com/hook?api_key=k_secret&token=t_secret&secret=s_secret",
      ].join("\n"),
    );
    for (const secret of [
      "synthetic-secret-xyz",
      "dXNlcjpwYXNz",
      "abc123",
      "tok999",
      "basic-raw-secret",
      "pass123",
      "k_secret",
      "t_secret",
      "s_secret",
    ]) {
      expect(direct).not.toContain(secret);
    }
    expect(direct).toContain("[REDACTED]");

    // Streamed StderrTailBuffer splits: verify immediate in-memory sanitization
    // on unterminated lines (no '\n', no clear()) across all schemes and splits.
    const unterminatedCases: readonly {
      readonly chunks: readonly string[];
      readonly forbidden: readonly string[];
    }[] = [
      {
        chunks: [
          "Authoriz",
          "ation: Be",
          "arer synthetic-unterm-bearer",
          "-p2",
        ],
        forbidden: ["synthetic-unterm-bearer", "-p2"],
      },
      {
        chunks: ["Proxy-Authoriz", "ation: Ba", "sic synthetic-unterm-proxy"],
        forbidden: ["synthetic-unterm-proxy"],
      },
      {
        chunks: ["Ba", "sic synthetic-unterm-basic", "Tail99"],
        forbidden: ["synthetic-unterm-basic", "Tail99"],
      },
      {
        chunks: ["Coo", "kie: session=synthetic-unterm-cookie", "; extra=abc"],
        forbidden: ["synthetic-unterm-cookie", "extra=abc"],
      },
      {
        chunks: ["Set-Coo", "kie: sid=synthetic-unterm-setcookie"],
        forbidden: ["synthetic-unterm-setcookie"],
      },
      {
        chunks: [
          "?api_key=synthetic-unterm-key",
          "Part2&token=synthetic-unterm-tok",
          "TokSuffix99",
        ],
        forbidden: [
          "synthetic-unterm-key",
          "Part2",
          "synthetic-unterm-tok",
          "TokSuffix99",
        ],
      },
      {
        chunks: [
          "https://alice:synthetic-unterm-pass",
          "morepass99",
          "@example.com/hook",
        ],
        forbidden: ["synthetic-unterm-pass", "morepass99"],
      },
      {
        chunks: ["https://alice:synthetic-interrupted-pass"],
        forbidden: ["synthetic-interrupted-pass"],
      },
      {
        chunks: ["https://alice:987654321", "0123"],
        forbidden: ["987654321", "0123"],
      },
    ];
    for (const tc of unterminatedCases) {
      const unterminated = new StderrTailBuffer(256);
      for (const chunk of tc.chunks) {
        unterminated.append(chunk);
        const internalSnapshot = JSON.stringify(unterminated);
        for (const marker of tc.forbidden) {
          expect(internalSnapshot).not.toContain(marker);
        }
      }
      const rendered = unterminated.read();
      expect(rendered).toContain("[REDACTED]");
      for (const marker of tc.forbidden) {
        expect(rendered).not.toContain(marker);
      }
    }

    // Genuine loopback URLs with ports and no '@' stay readable.
    expect(
      sanitizeHelperStderr(
        "http://127.0.0.1:8080/health http://localhost:3000 https://[::1]:5173/api",
      ),
    ).toBe(
      "http://127.0.0.1:8080/health http://localhost:3000 https://[::1]:5173/api",
    );
    // Split URL preserves @host/path once '@' arrives while keeping password redacted.
    const splitUrlBuf = new StderrTailBuffer(256);
    splitUrlBuf.append("https://alice:firsthalf");
    expect(JSON.stringify(splitUrlBuf)).not.toContain("firsthalf");
    expect(splitUrlBuf.read()).toBe("https://alice:[REDACTED]");
    splitUrlBuf.append("secondhalf");
    expect(JSON.stringify(splitUrlBuf)).not.toContain("secondhalf");
    expect(splitUrlBuf.read()).toBe("https://alice:[REDACTED]");
    splitUrlBuf.append("@example.com/path");
    expect(splitUrlBuf.read()).toContain("@example.com/path");
    expect(splitUrlBuf.read()).not.toContain("firsthalf");
    expect(splitUrlBuf.read()).not.toContain("secondhalf");

    // Streamed StderrTailBuffer splits across completed lines and tail-truncation boundary.
    const buf = new StderrTailBuffer(256);
    for (const chunk of [
      "Authoriz",
      "ation: Be",
      "arer synthetic-split-bearer-1\n",
      "Ba",
      "sic synthetic-split-basic-2\n",
      "Coo",
      "kie: session=synthetic-split-cookie-3; path=/\n",
      "Set-Coo",
      "kie: sid=synthetic-split-setcookie-4\n",
      `${"x".repeat(400)} Authorization: Be`,
      "arer synthetic-boundary-bearer-5",
    ]) {
      buf.append(chunk);
    }
    const internalState = JSON.stringify(buf);
    const streamedTail = buf.read();
    expect(streamedTail).toContain("[REDACTED]");
    for (const marker of [
      "synthetic-split-bearer-1",
      "synthetic-split-basic-2",
      "synthetic-split-cookie-3",
      "synthetic-split-setcookie-4",
      "synthetic-boundary-bearer-5",
    ]) {
      expect(internalState).not.toContain(marker);
      expect(streamedTail).not.toContain(marker);
    }

    // Real child process emitting separate timed stderr data events through createPointNativeBridge + fileLogger.
    const dir = tempDirectory();
    const logDir = path.join(dir, "logs");
    mkdirSync(logDir, { recursive: true });
    const logger = fileLogger(logDir);
    const warnSpy = vi.fn();
    const bridgeLog = {
      info: (...args: unknown[]) => {
        const [msg, fields] = args;
        logger.info(
          typeof msg === "string" ? msg : "point-chat",
          fields && typeof fields === "object"
            ? (fields as Record<string, unknown>)
            : undefined,
        );
      },
      warn: (...args: unknown[]) => {
        warnSpy(...args);
        const [msg, fields] = args;
        logger.warn(
          typeof msg === "string" ? msg : "point-chat",
          fields && typeof fields === "object"
            ? (fields as Record<string, unknown>)
            : undefined,
        );
      },
    };

    const slowHelperPath = path.join(dir, "slow-streamed-secret-stderr.mjs");
    writeFileSync(
      slowHelperPath,
      `
      const chunks = [
        "diagnostic-startup-stall Authoriz",
        "ation: Be",
        "arer synthetic-stream-bearer\\nBa",
        "sic synthetic-stream-basic\\nCoo",
        "kie: session=synthetic-stream-cookie\\nSet-Coo",
        "kie: sid=synthetic-stream-setcookie\\nhttps://alice:synthetic-url-interrupted",
      ];
      chunks.forEach((chunk, idx) => {
        setTimeout(() => process.stderr.write(chunk), idx * 45);
      });
      setInterval(() => {}, 10_000);
      `,
      "utf8",
    );

    let timeoutDataEvents = 0;
    const slowBridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: slowHelperPath,
        readyTimeoutMs: 900,
        log: bridgeLog,
        onHelperStderrChunk: () => {
          timeoutDataEvents += 1;
        },
      }),
    );

    await slowBridge.warmup();
    expect(timeoutDataEvents).toBeGreaterThanOrEqual(2);
    const timeoutCall = warnSpy.mock.calls.find(
      (args) => args[0] === "point-chat native helper ready banner timed out",
    );
    expect(timeoutCall).toBeDefined();
    const loggedTimeoutText = JSON.stringify(timeoutCall);
    expect(loggedTimeoutText).toContain("diagnostic-startup-stall");
    expect(loggedTimeoutText).toContain("[REDACTED]");
    for (const marker of [
      "synthetic-stream-bearer",
      "synthetic-stream-basic",
      "synthetic-stream-cookie",
      "synthetic-stream-setcookie",
      "synthetic-url-interrupted",
    ]) {
      expect(loggedTimeoutText).not.toContain(marker);
    }

    const crashHelperPath = path.join(dir, "crash-streamed-secret-stderr.mjs");
    writeFileSync(
      crashHelperPath,
      `
      const chunks = [
        "Authorization: Be",
        "arer synthetic-crash-bearer\\nCoo",
        "kie: session=synthetic-crash-cookie\\nhttps://bob:synthetic-crash-urlpart1",
        "synthetic-crash-urlpart2@example.com/v1\\n",
      ];
      chunks.forEach((chunk, idx) => {
        setTimeout(() => process.stderr.write(chunk), idx * 45);
      });
      setTimeout(() => process.exit(1), chunks.length * 45 + 60);
      `,
      "utf8",
    );
    let crashDataEvents = 0;
    const crashBridge = track(
      createPointNativeBridge({
        platform: "darwin",
        helperBinaryPath: crashHelperPath,
        readyTimeoutMs: 1_500,
        log: bridgeLog,
        onHelperStderrChunk: () => {
          crashDataEvents += 1;
        },
      }),
    );
    await crashBridge.warmup();
    expect(crashDataEvents).toBeGreaterThanOrEqual(2);
    const exitCall = warnSpy.mock.calls.find(
      (args) => args[0] === "point-chat native helper exited before ready",
    );
    expect(exitCall).toBeDefined();
    const loggedExitText = JSON.stringify(exitCall);
    expect(loggedExitText).toContain("[REDACTED]");
    expect(loggedExitText).not.toContain("synthetic-crash-bearer");
    expect(loggedExitText).not.toContain("synthetic-crash-cookie");
    expect(loggedExitText).not.toContain("synthetic-crash-urlpart1");
    expect(loggedExitText).not.toContain("synthetic-crash-urlpart2");

    await logger.close();
    const logFiles = readdirSync(logDir).filter((f) => f.endsWith(".log"));
    expect(logFiles.length).toBeGreaterThan(0);
    const persistedLog = logFiles
      .map((f) => readFileSync(path.join(logDir, f), "utf8"))
      .join("\n");
    expect(persistedLog).toContain("diagnostic-startup-stall");
    expect(persistedLog).toContain("[REDACTED]");
    for (const marker of [
      "synthetic-stream-bearer",
      "synthetic-stream-basic",
      "synthetic-stream-cookie",
      "synthetic-stream-setcookie",
      "synthetic-url-interrupted",
      "synthetic-crash-bearer",
      "synthetic-crash-cookie",
      "synthetic-crash-urlpart1",
      "synthetic-crash-urlpart2",
    ]) {
      expect(persistedLog).not.toContain(marker);
    }
  });

  it("uses dedicated first-query budget after spawn/respawn while keeping steady-state hover budget and distinct query timeout handling", async () => {
    const dir = tempDirectory();
    const pidLog = path.join(dir, "pids.txt");
    const helperPath = path.join(dir, "first-query-budget-helper.mjs");
    writeFileSync(
      helperPath,
      `
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";

      appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        const delayMs = req.x === 220 ? 220 : 5;
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            found: true,
            kind: "ax_element",
            token: "pt_" + req.x,
            app_name: "Demo",
            is_secure: false,
            bounds: { x: req.x, y: req.y, width: 100, height: 40 },
            depth_index: 0,
            max_depth_index: 0,
          }) + "\\n");
        }, delayMs);
      });
      `,
      "utf8",
    );

    const log = createSilentLog();
    const bridge = track(
      createPointNativeBridge({
        platform: "win32",
        helperBinaryPath: helperPath,
        idleTimeoutMs: 80,
        hoverTimeoutMs: 100,
        firstQueryTimeoutMs: 600,
        log,
      }),
    );

    // 1. First post-spawn query (220ms > 100ms hoverTimeoutMs, < 600ms firstQueryTimeoutMs) succeeds.
    const first = await bridge.hoverAt({ x: 220, y: 10, excludePids: [] });
    expect(first?.token).toBe("pt_220");

    // 2. Steady-state query (220ms > 100ms) times out cleanly as a request timeout (not startup timeout).
    const timedOut = await bridge.hoverAt({ x: 220, y: 10, excludePids: [] });
    expect(timedOut).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      "point-chat native helper request timed out",
      expect.objectContaining({
        op: "point_element_at",
        timeoutMs: 100,
        firstQuery: false,
        consecutiveTimeouts: 1,
      }),
    );
    expect(
      log.warn.mock.calls.some(
        (args) => args[0] === "point-chat native helper ready banner timed out",
      ),
    ).toBe(false);

    // 3. Subsequent fast query succeeds on the same live helper PID without respawning.
    const steady = await bridge.hoverAt({ x: 10, y: 10, excludePids: [] });
    expect(steady?.token).toBe("pt_10");
    expect(readFileSync(pidLog, "utf8").trim().split("\n")).toHaveLength(1);

    // 4. Wait for idle shutdown, then verify respawned helper again gets firstQueryTimeoutMs.
    const shutdownDeadline = Date.now() + 2_000;
    while (
      Date.now() < shutdownDeadline &&
      !log.info.mock.calls.some(
        (args) => args[0] === "point-chat native helper idle shutdown",
      )
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(
      log.info.mock.calls.some(
        (args) => args[0] === "point-chat native helper idle shutdown",
      ),
    ).toBe(true);

    const respawnFirst = await bridge.hoverAt({
      x: 220,
      y: 20,
      excludePids: [],
    });
    expect(respawnFirst?.token).toBe("pt_220");
    const pids = readFileSync(pidLog, "utf8").trim().split("\n");
    expect(pids).toHaveLength(2);
    expect(pids[0]).not.toBe(pids[1]);
  });

  const describeWin32 = process.platform === "win32" ? describe : describe.skip;

  describeWin32("real Windows PowerShell 5.1 UIA assembly cache", () => {
    it("populates arch-tagged cache on cold start, reuses it across idle respawn, probes UIA, recovers from corruption, handles 3-way concurrent cold race, rejects junctions, and never emits false ready when unwritable", async () => {
      const root = tempDirectory();
      const cacheDir = path.join(root, "private's $cache");
      const expectedArch = resolveExpectedWindowsPowerShellArch();
      const log = createSilentLog();

      // 1. Cold start + idle respawn warm hit + real UIA query using production default ready/query budgets.
      const bridge = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir,
          idleTimeoutMs: 150,
          log,
        }),
      );

      await bridge.warmup();
      const filesAfterCold = readdirSync(cacheDir);
      const dllFiles = filesAfterCold.filter((name) => name.endsWith(".dll"));
      const tmpFiles = filesAfterCold.filter(
        (name) => name.endsWith(".tmp") || name.startsWith("tmp-"),
      );
      expect(dllFiles).toHaveLength(1);
      expect(dllFiles[0]).toMatch(
        new RegExp(
          `^linger-point-uia-${WINDOWS_UIA_SOURCE_HASH}-${expectedArch}-[0-9a-f]{16}\\.dll$`,
        ),
      );
      expect(tmpFiles).toHaveLength(0);
      expect(
        hasValidWindowsUiaCacheEntry(
          cacheDir,
          WINDOWS_UIA_SOURCE_HASH,
          expectedArch,
        ),
      ).toBe(true);

      const dllFullPath = path.join(cacheDir, dllFiles[0]!);
      const firstMtimeMs = statSync(dllFullPath).mtimeMs;

      // Real UIA probe via listVisibleWindows.
      const listed = await bridge.listVisibleWindows?.({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludePids: [process.pid],
      });
      expect(listed).not.toBeNull();
      expect(Array.isArray(listed?.windows)).toBe(true);

      // Wait until the idle shutdown actually fires, then respawn against warm cache.
      const shutdownDeadline = Date.now() + 5_000;
      while (
        Date.now() < shutdownDeadline &&
        !log.info.mock.calls.some(
          (args) => args[0] === "point-chat native helper idle shutdown",
        )
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(
        log.info.mock.calls.some(
          (args) => args[0] === "point-chat native helper idle shutdown",
        ),
      ).toBe(true);
      const listedWarm = await bridge.listVisibleWindows?.({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        excludePids: [process.pid],
      });
      expect(listedWarm).not.toBeNull();
      expect(statSync(dllFullPath).mtimeMs).toBe(firstMtimeMs);
      bridge.dispose();

      // 2. Corrupt DLL recovery (both garbage bytes and MZ-prefixed invalid PE).
      writeFileSync(dllFullPath, "not-a-valid-assembly", "utf8");
      expect(
        hasValidWindowsUiaCacheEntry(
          cacheDir,
          WINDOWS_UIA_SOURCE_HASH,
          expectedArch,
        ),
      ).toBe(false);
      const recoverBridge1 = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir,
          log,
        }),
      );
      await recoverBridge1.warmup();
      expect(
        hasValidWindowsUiaCacheEntry(
          cacheDir,
          WINDOWS_UIA_SOURCE_HASH,
          expectedArch,
        ),
      ).toBe(true);
      expect(readFileSync(dllFullPath).length).toBeGreaterThanOrEqual(4_096);
      recoverBridge1.dispose();

      // MZ-prefixed corrupt PE (passes Node quick header check, caught by CLR Load).
      writeFileSync(dllFullPath, makeFakePeBuffer(8_192));
      const recoverBridge2 = track(
        createPointNativeBridge({
          platform: "win32",
          cacheDir,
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
        readdirSync(cacheDir).filter(
          (name) => name.endsWith(".tmp") || name.startsWith("tmp-"),
        ),
      ).toHaveLength(0);
      recoverBridge2.dispose();

      // 3. 3-way concurrent cold race against empty cache dir.
      const raceCacheDir = path.join(root, "race-cache");
      const racers = [0, 1, 2].map(() =>
        track(
          createPointNativeBridge({
            platform: "win32",
            cacheDir: raceCacheDir,
            log,
          }),
        ),
      );
      const raceResults = await Promise.all(
        racers.map((r) =>
          r.listVisibleWindows
            ? r.listVisibleWindows({
                bounds: { x: 0, y: 0, width: 1920, height: 1080 },
                excludePids: [process.pid],
              })
            : Promise.resolve(null),
        ),
      );
      for (const res of raceResults) {
        expect(res).not.toBeNull();
      }
      const raceEntries = readdirSync(raceCacheDir);
      expect(raceEntries.filter((n) => n.endsWith(".dll"))).toHaveLength(1);
      expect(
        raceEntries.filter((n) => n.endsWith(".tmp") || n.startsWith("tmp-")),
      ).toHaveLength(0);
      for (const r of racers) r.dispose();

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

      // 5. Unwritable cache dir AND unwritable TEMP/TMP fails non-zero with 0 false ready lines.
      const blockerFile = path.join(root, "file-not-dir");
      writeFileSync(blockerFile, "not-a-dir", "utf8");
      const unwritableResult = await new Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        const child = spawn(
          "powershell.exe",
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", "-"],
          {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: {
              ...process.env,
              [WINDOWS_UIA_CACHE_DIR_ENV]: path.join(blockerFile, "cache"),
              TEMP: path.join(blockerFile, "temp"),
              TMP: path.join(blockerFile, "tmp"),
            },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d: string) => {
          stdout += d;
        });
        child.stderr.on("data", (d: string) => {
          stderr += d;
        });
        child.on("exit", (code) => {
          resolve({ code, stdout, stderr });
        });
        child.stdin.write(WINDOWS_UIA_PS_SCRIPT);
        child.stdin.end();
      });
      expect(unwritableResult.code).not.toBe(0);
      expect(unwritableResult.stdout).not.toContain("linger-cg-query-v1");
      expect(unwritableResult.stderr).toContain("point-chat uia");
    }, 120_000);
  });
});
