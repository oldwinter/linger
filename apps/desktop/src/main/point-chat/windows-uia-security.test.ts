import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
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
  resolveWindowsPowerShellPath,
  resolveWindowsSystemRoot,
  resolveWindowsTaskkillPath,
} from "./native-ax-spawn.js";
import {
  buildWindowsUiaChildEnv,
  hasValidWindowsUiaCacheEntry,
  isSafeWindowsCacheDir,
  resolveExpectedWindowsPowerShellArch,
  resolveWindowsUiaCacheDir,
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

describe("Windows UIA security hardening", () => {
  it("rejects mixed-slash UNC, device paths, drive-relative roots, and NTFS ADS", () => {
    const unsafePaths = [
      "\\\\evil\\share",
      "//evil/share",
      "/\\evil.example\\share\\cache",
      "\\/evil.example\\share\\cache",
      "/\\?\\C:\\Windows\\Temp",
      "\\\\?\\C:\\Windows\\Temp",
      "\\relative-root",
      "/relative-root",
      "C:relative",
      "C:\\Users\\test\\cache:stream",
      "C:\\Users\\test\\cache\\..\\escape",
      "C:\\Users\\test\\cache\rname",
      "C:\\Users\\test\\cache\nname",
      "C:\\Users\\test\\cache\tname",
      "C:\\Users\\test\\cache\u001bname",
      "C:\\Users\\test\\cache\u007fname",
    ];
    for (const bad of unsafePaths) {
      expect(
        isSafeWindowsCacheDir(bad, "win32"),
        `expected false for ${bad}`,
      ).toBe(false);
      expect(
        resolveWindowsUiaCacheDir({ cacheDir: bad, platform: "win32" }),
      ).toBeUndefined();
      expect(
        resolveWindowsUiaCacheDir({
          env: { LOCALAPPDATA: bad },
          platform: "win32",
        }),
      ).toBeUndefined();
    }

    const trimmedEnv = buildWindowsUiaChildEnv(
      {},
      "  C:\\Users\\test\\cache-dir  ",
    );
    expect(trimmedEnv.LINGER_POINT_CHAT_CACHE_DIR).toBe(
      "C:\\Users\\test\\cache-dir",
    );
  });

  it("resolves absolute SystemRoot paths for powershell.exe and taskkill.exe and rejects unsafe env overrides", () => {
    const validEnv = { SystemRoot: "D:\\WinOS" };
    expect(resolveWindowsSystemRoot(validEnv)).toBe("D:\\WinOS");
    expect(resolveWindowsPowerShellPath(validEnv)).toBe(
      "D:\\WinOS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(resolveWindowsTaskkillPath(validEnv)).toBe(
      "D:\\WinOS\\System32\\taskkill.exe",
    );

    const windirFallback = { WINDIR: "E:\\WindowsDir" };
    expect(resolveWindowsSystemRoot(windirFallback)).toBe("E:\\WindowsDir");

    for (const hostile of [
      "\\\\evil\\share",
      "/\\evil\\share",
      "C:\\Windows:ads",
      "relative\\win",
    ]) {
      expect(resolveWindowsSystemRoot({ SystemRoot: hostile })).toBe(
        "C:\\Windows",
      );
    }
  });

  it("preserves first-query timeout budget after optional beginSession returns unsupported_op", async () => {
    const dir = tempDirectory();
    const helperPath = path.join(dir, "unsupported-begin-session.mjs");
    writeFileSync(
      helperPath,
      `
      import readline from "node:readline";
      process.stdout.write(JSON.stringify({ ready: "linger-cg-query-v1" }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.op === "point_begin_session") {
          process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: "unsupported_op" }) + "\\n");
          return;
        }
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            id: req.id,
            ok: true,
            complete: true,
            windows: [
              { window_id: 1, pid: 100, app_name: "Demo", bounds: { x: 0, y: 0, width: 200, height: 100 } },
            ],
          }) + "\\n");
        }, 220);
      });
      `,
      "utf8",
    );

    const log = createSilentLog();
    const bridge = track(
      createPointNativeBridge({
        platform: "win32",
        helperBinaryPath: helperPath,
        hoverTimeoutMs: 100,
        firstQueryTimeoutMs: 600,
        log,
      }),
    );

    // beginSession returns unsupported_op -- MUST NOT consume firstQueryTimeoutMs!
    await bridge.beginSession?.();

    // First real UIA query takes 220ms (> 100ms steady budget, < 600ms firstQueryTimeoutMs) -> MUST succeed.
    const firstReal = await bridge.listVisibleWindows?.({
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      excludePids: [],
    });
    expect(firstReal?.complete).toBe(true);
    expect(firstReal?.windows).toHaveLength(1);

    // Second real query takes 220ms (> 100ms steady budget) -> now times out at 100ms.
    const secondReal = await bridge.listVisibleWindows?.({
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      excludePids: [],
    });
    expect(secondReal).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      "point-chat native helper request timed out",
      expect.objectContaining({
        op: "point_list_windows",
        timeoutMs: 100,
        firstQuery: false,
      }),
    );
  });

  const describeWin32 = process.platform === "win32" ? describe : describe.skip;

  describeWin32(
    "real Windows 11 ACL, DPAPI .sig integrity, tampered DLL, untrusted dir, and oversized PID cleanup",
    () => {
      it("enforces protected DACL + DPAPI .sig sealing, rejects 1-byte tampered DLL and missing .sig, fails closed on Users-writable dir, and cleans oversized-PID tmp dirs", async () => {
        const root = tempDirectory();
        const cacheDir = path.join(root, "hardened-cache");
        const expectedArch = resolveExpectedWindowsPowerShellArch();
        const log = createSilentLog();

        // 1. Cold start creates hardened DACL + .dll + DPAPI .dll.sig.
        const coldBridge = track(
          createPointNativeBridge({
            platform: "win32",
            cacheDir,
            log,
          }),
        );
        await coldBridge.warmup();
        coldBridge.dispose();

        const entries = readdirSync(cacheDir);
        const dllName = entries.find((n) => n.endsWith(".dll"));
        expect(dllName).toBeDefined();
        const sigName = `${dllName!}.sig`;
        expect(entries).toContain(sigName);
        expect(
          hasValidWindowsUiaCacheEntry(
            cacheDir,
            WINDOWS_UIA_SOURCE_HASH,
            expectedArch,
          ),
        ).toBe(true);

        const dllPath = path.join(cacheDir, dllName!);
        const sigPath = path.join(cacheDir, sigName);

        // Verify hardened DACL on cacheDir via icacls (no Everyone/Users/Authenticated Users).
        const icaclsOut = execFileSync("icacls.exe", [cacheDir], {
          encoding: "utf8",
          windowsHide: true,
        });
        expect(icaclsOut).not.toMatch(/BUILTIN\\Users/i);
        expect(icaclsOut).not.toMatch(/Everyone/i);
        expect(icaclsOut).not.toMatch(/Authenticated Users/i);

        // 2. Tamper 1 byte inside valid PE DLL (preserving MZ header) -> rejected, deleted, recompiled & re-sealed.
        const origBytes = readFileSync(dllPath);
        const tampered = Buffer.from(origBytes);
        tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
        writeFileSync(dllPath, tampered);
        const tamperedMtime = statSync(dllPath).mtimeMs;

        const tamperBridge = track(
          createPointNativeBridge({
            platform: "win32",
            cacheDir,
            log,
          }),
        );
        await tamperBridge.warmup();
        const listedAfterTamper = await tamperBridge.listVisibleWindows?.({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          excludePids: [process.pid],
        });
        expect(listedAfterTamper).not.toBeNull();
        expect(readFileSync(dllPath).equals(tampered)).toBe(false);
        expect(statSync(dllPath).mtimeMs).toBeGreaterThanOrEqual(tamperedMtime);
        expect(existsSync(sigPath)).toBe(true);
        tamperBridge.dispose();

        // 3. Delete .sig -> cache rejected (cold recompile) and fresh .sig written.
        rmSync(sigPath, { force: true });
        expect(
          hasValidWindowsUiaCacheEntry(
            cacheDir,
            WINDOWS_UIA_SOURCE_HASH,
            expectedArch,
          ),
        ).toBe(false);
        const missingSigBridge = track(
          createPointNativeBridge({
            platform: "win32",
            cacheDir,
            log,
          }),
        );
        await missingSigBridge.warmup();
        expect(existsSync(sigPath)).toBe(true);
        missingSigBridge.dispose();

        // 4. Oversized numeric PID dir (would overflow Int32 without TryParse) is cleaned cleanly without throwing.
        const oversizedDir = path.join(cacheDir, "tmp-99999999999999999-abc");
        mkdirSync(oversizedDir, { recursive: true });
        writeFileSync(path.join(oversizedDir, "stale.cs"), "// stale", "utf8");
        const sweepBridge = track(
          createPointNativeBridge({
            platform: "win32",
            cacheDir,
            log,
          }),
        );
        await sweepBridge.warmup();
        expect(existsSync(oversizedDir)).toBe(false);
        sweepBridge.dispose();

        // 5. Untrusted Users-writable cache dir fails closed (refuses disk cache, falls back to in-memory).
        const untrustedDir = path.join(root, "users-writable-cache");
        mkdirSync(untrustedDir, { recursive: true });
        execFileSync(
          "icacls.exe",
          [untrustedDir, "/grant", "*S-1-5-32-545:(OI)(CI)M"],
          { windowsHide: true },
        );
        const untrustedBridge = track(
          createPointNativeBridge({
            platform: "win32",
            cacheDir: untrustedDir,
            log,
          }),
        );
        const untrustedListed = await untrustedBridge.listVisibleWindows?.({
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          excludePids: [process.pid],
        });
        expect(untrustedListed).not.toBeNull();
        expect(readdirSync(untrustedDir)).toHaveLength(0);
        untrustedBridge.dispose();

        // 6. Explicit Win32 generic SDDL ACEs (GA for BUILTIN\Users, GW for Everyone,
        // and inherit-only raw unmapped GW bit 0x40000000) fail closed.
        const genericCases = [
          {
            name: "sddl-ga-users",
            extraAce: "(A;OICI;GA;;;BU)",
          },
          {
            name: "sddl-gw-everyone",
            extraAce: "(A;OICI;GW;;;WD)",
          },
          {
            name: "sddl-io-gw-everyone",
            extraAce: "(A;OICIIO;GW;;;WD)",
          },
        ] as const;

        for (const tc of genericCases) {
          const genericDir = path.join(root, tc.name);
          mkdirSync(genericDir, { recursive: true });
          execFileSync(
            resolveWindowsPowerShellPath(process.env),
            [
              "-NoLogo",
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ` +
                `$sec = New-Object System.Security.AccessControl.DirectorySecurity; ` +
                `$sec.SetSecurityDescriptorSddlForm("D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;$me)${tc.extraAce}", [System.Security.AccessControl.AccessControlSections]::Access); ` +
                `[System.IO.Directory]::SetAccessControl('${genericDir.replace(/'/g, "''")}', $sec)`,
            ],
            { windowsHide: true },
          );
          const genericBridge = track(
            createPointNativeBridge({
              platform: "win32",
              cacheDir: genericDir,
              log,
            }),
          );
          const genericListed = await genericBridge.listVisibleWindows?.({
            bounds: { x: 0, y: 0, width: 1920, height: 1080 },
            excludePids: [process.pid],
          });
          expect(genericListed).not.toBeNull();
          expect(readdirSync(genericDir)).toHaveLength(0);
          genericBridge.dispose();
        }
      }, 120_000);
    },
  );
});
