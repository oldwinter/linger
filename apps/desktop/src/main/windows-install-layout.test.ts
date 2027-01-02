import { describe, expect, it, vi } from "vitest";

import {
  WINDOWS_CLI_CMD_WRAPPER_CONTENT,
  compareWindowsAppVersionDirs,
  createDesktopLoginItemAdapter,
  isWindowsLegacyFlatRootCleanupCandidate,
  isWindowsLegacyResourcesAppCleanupCandidate,
  parseCurrentPointer,
  parseWindowsInstallLayout,
} from "./windows-install-layout.js";

describe("parseWindowsInstallLayout", () => {
  const root = "C:\\Users\\alice\\AppData\\Local\\Programs\\LingerX";
  const uninstaller = `${root}\\Uninstall LingerX.exe`;

  it("recognizes versioned app-<version>\\LingerX.exe installations", () => {
    const execPath = `${root}\\app-0.2.9\\LingerX.exe`;
    expect(
      parseWindowsInstallLayout(
        execPath,
        (file) => file.toLowerCase() === uninstaller.toLowerCase(),
      ),
    ).toEqual({
      layout: "versioned",
      installDir: root,
      versionDir: `${root}\\app-0.2.9`,
      launcherPath: `${root}\\LingerX.exe`,
    });
  });

  it("recognizes legacy flat LingerX.exe installations", () => {
    const execPath = `${root}\\LingerX.exe`;
    expect(
      parseWindowsInstallLayout(
        execPath,
        (file) => file.toLowerCase() === uninstaller.toLowerCase(),
      ),
    ).toEqual({
      layout: "flat",
      installDir: root,
      launcherPath: execPath,
    });
  });

  it("returns undefined for portable zips without Uninstall LingerX.exe", () => {
    expect(
      parseWindowsInstallLayout(
        "C:\\Portable\\app-0.2.9\\LingerX.exe",
        () => false,
      ),
    ).toBeUndefined();
  });
});

describe("parseCurrentPointer", () => {
  it("validates current.json strictly", () => {
    expect(
      parseCurrentPointer(
        JSON.stringify({ schema: 1, version: "0.2.9", dir: "app-0.2.9" }),
      ),
    ).toEqual({ schema: 1, version: "0.2.9", dir: "app-0.2.9" });
    expect(
      parseCurrentPointer(
        JSON.stringify({ schema: 1, version: "0.2.9", dir: "../evil" }),
      ),
    ).toBeUndefined();
    expect(
      parseCurrentPointer(
        JSON.stringify({ schema: 2, version: "0.2.9", dir: "app-0.2.9" }),
      ),
    ).toBeUndefined();
    expect(parseCurrentPointer("{broken")).toBeUndefined();
  });
});

describe("isWindowsLegacyFlatRootCleanupCandidate", () => {
  it("sweeps only explicitly allowlisted legacy flat runtime files and displaced executables while preserving unknown files of any extension", () => {
    expect(isWindowsLegacyFlatRootCleanupCandidate("ffmpeg.dll")).toBe(true);
    expect(isWindowsLegacyFlatRootCleanupCandidate("dxcompiler.dll")).toBe(
      true,
    );
    expect(isWindowsLegacyFlatRootCleanupCandidate("dxil.dll")).toBe(true);
    expect(isWindowsLegacyFlatRootCleanupCandidate("locales")).toBe(true);
    expect(isWindowsLegacyFlatRootCleanupCandidate("swiftshader")).toBe(true);
    expect(
      isWindowsLegacyFlatRootCleanupCandidate("LICENSES.chromium.html"),
    ).toBe(true);
    expect(isWindowsLegacyFlatRootCleanupCandidate("version")).toBe(true);
    expect(
      isWindowsLegacyFlatRootCleanupCandidate(".LingerX-legacy-exe-12345"),
    ).toBe(true);
    expect(
      isWindowsLegacyFlatRootCleanupCandidate(".Linger-legacy-exe-12345"),
    ).toBe(true);
    expect(
      isWindowsLegacyFlatRootCleanupCandidate(".LingerX-old-launcher-nsis.exe"),
    ).toBe(true);
    expect(isWindowsLegacyFlatRootCleanupCandidate("LingerX.exe")).toBe(false);
    expect(
      isWindowsLegacyFlatRootCleanupCandidate("Uninstall LingerX.exe"),
    ).toBe(false);
    expect(isWindowsLegacyFlatRootCleanupCandidate("current.json")).toBe(false);
    expect(isWindowsLegacyFlatRootCleanupCandidate("app-0.2.9")).toBe(false);
    expect(isWindowsLegacyFlatRootCleanupCandidate("resources")).toBe(false);
    expect(isWindowsLegacyFlatRootCleanupCandidate("bin")).toBe(false);
    // Unknown user files MUST be preserved even if they share Electron extensions.
    expect(isWindowsLegacyFlatRootCleanupCandidate("custom.dll")).toBe(false);
    expect(isWindowsLegacyFlatRootCleanupCandidate("user-theme.pak")).toBe(
      false,
    );
    expect(isWindowsLegacyFlatRootCleanupCandidate("user-model.bin")).toBe(
      false,
    );
    expect(isWindowsLegacyFlatRootCleanupCandidate("user-data.dat")).toBe(
      false,
    );
    expect(isWindowsLegacyFlatRootCleanupCandidate("user-notes.txt")).toBe(
      false,
    );
    expect(isWindowsLegacyFlatRootCleanupCandidate("custom-folder")).toBe(
      false,
    );
  });
});

describe("isWindowsLegacyResourcesAppCleanupCandidate", () => {
  it("allowlists confirmed legacy resources/app entries and preserves unknown user files", () => {
    expect(isWindowsLegacyResourcesAppCleanupCandidate(0, "package.json")).toBe(
      true,
    );
    expect(isWindowsLegacyResourcesAppCleanupCandidate(0, "node_modules")).toBe(
      true,
    );
    expect(isWindowsLegacyResourcesAppCleanupCandidate(0, "user.txt")).toBe(
      false,
    );
    expect(isWindowsLegacyResourcesAppCleanupCandidate(1, "main")).toBe(true);
    expect(isWindowsLegacyResourcesAppCleanupCandidate(1, "teamhub-cli")).toBe(
      true,
    );
    expect(isWindowsLegacyResourcesAppCleanupCandidate(1, "custom-dir")).toBe(
      false,
    );
    expect(isWindowsLegacyResourcesAppCleanupCandidate(2, "native")).toBe(true);
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(
        2,
        "bundled-localmodels-kit.tgz",
      ),
    ).toBe(true);
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(
        2,
        "bundled-localmodels-runtime.tgz",
      ),
    ).toBe(true);
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(
        2,
        "teamhub-win32-x64.tar.zst",
      ),
    ).toBe(true);
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(
        2,
        "runtime-win32-x64.tar.zst",
      ),
    ).toBe(true);
    // Open-ended prefix lookalikes MUST be preserved (Finding 2).
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(2, "runtime-notes.txt"),
    ).toBe(false);
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(2, "teamhub-notes.md"),
    ).toBe(false);
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(
        2,
        "bundled-localmodels-notes.txt",
      ),
    ).toBe(false);
    expect(isWindowsLegacyResourcesAppCleanupCandidate(2, "personal.txt")).toBe(
      false,
    );
    expect(
      isWindowsLegacyResourcesAppCleanupCandidate(2, "user-backup.dat"),
    ).toBe(false);
  });
});

describe("compareWindowsAppVersionDirs and CLI wrapper", () => {
  it("orders app-* directories by SemVer so rollback retention picks the newest prior release", () => {
    const dirs = [
      "app-0.2.8",
      "app-0.2.10",
      "app-0.2.9-canary.2",
      "app-0.2.9-canary.13",
      "app-0.2.9",
      "app-0.2.9-134170000000000000",
    ];
    dirs.sort(compareWindowsAppVersionDirs);
    expect(dirs).toEqual([
      "app-0.2.8",
      "app-0.2.9-canary.2",
      "app-0.2.9-canary.13",
      "app-0.2.9",
      "app-0.2.9-134170000000000000",
      "app-0.2.10",
    ]);
  });

  it("emits pure 7-bit ASCII DisableDelayedExpansion wrapper delegating to linger-cli.exe without $INSTDIR", () => {
    expect(WINDOWS_CLI_CMD_WRAPPER_CONTENT).toContain(
      "setlocal DisableDelayedExpansion\r\n",
    );
    expect(WINDOWS_CLI_CMD_WRAPPER_CONTENT).toContain(
      'if exist "%~dp0linger-cli.exe" goto :linger_cli_shim',
    );
    expect(WINDOWS_CLI_CMD_WRAPPER_CONTENT).toContain(
      '"%~dp0linger-cli.exe" %*',
    );
    expect(WINDOWS_CLI_CMD_WRAPPER_CONTENT).toContain("goto :eof");
    expect(WINDOWS_CLI_CMD_WRAPPER_CONTENT).not.toContain("$INSTDIR");
    expect(WINDOWS_CLI_CMD_WRAPPER_CONTENT).not.toMatch(/\bcall\s+"/i);
  });
});

describe("createDesktopLoginItemAdapter", () => {
  it("models Windows single-slot AppUserModelID Run key so reconcile() overwrites in place without deleting the entry", () => {
    const versionedExe =
      "C:\\Users\\alice\\AppData\\Local\\Programs\\LingerX\\app-0.2.9\\LingerX.exe";
    const stableLauncher =
      "C:\\Users\\alice\\AppData\\Local\\Programs\\LingerX\\LingerX.exe";

    let runEntry: { path: string; args: readonly string[] } | undefined = {
      path: versionedExe,
      args: ["--background"],
    };

    const app = {
      getLoginItemSettings: vi.fn(
        (opts?: { readonly path?: string; readonly args?: string[] }) => {
          const queryPath = opts?.path ?? versionedExe;
          const queryArgs = opts?.args ?? [];
          const matches =
            runEntry !== undefined &&
            runEntry.path.toLowerCase() === queryPath.toLowerCase() &&
            runEntry.args.join(" ") === queryArgs.join(" ");
          return { openAtLogin: matches };
        },
      ),
      setLoginItemSettings: vi.fn(
        (settings: {
          readonly openAtLogin: boolean;
          readonly path?: string;
          readonly args?: string[];
        }) => {
          if (!settings.openAtLogin) {
            runEntry = undefined;
            return;
          }
          runEntry = {
            path: settings.path ?? versionedExe,
            args: settings.args ?? [],
          };
        },
      ),
    };

    const adapter = createDesktopLoginItemAdapter({
      platform: "win32",
      execPath: versionedExe,
      stableLauncherPath: stableLauncher,
      app,
    });

    expect(adapter.get()).toBe(true);
    expect(adapter.reconcile()).toBe(true);
    expect(app.setLoginItemSettings).toHaveBeenCalledTimes(1);
    expect(runEntry).toEqual({
      path: stableLauncher,
      args: ["--background"],
    });
    expect(adapter.get()).toBe(true);

    // Reconcile is idempotent once migrated.
    expect(adapter.reconcile()).toBe(false);

    // Toggling off clears the single Run value; toggling on pins stableLauncher.
    adapter.set(false);
    expect(runEntry).toBeUndefined();
    expect(adapter.get()).toBe(false);

    adapter.set(true);
    expect(runEntry).toEqual({
      path: stableLauncher,
      args: ["--background"],
    });
    expect(adapter.get()).toBe(true);
  });
});
