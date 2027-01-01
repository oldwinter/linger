import type { BigIntStats } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const fsSpies = vi.hoisted(() => ({
  lstatSync: vi.fn(),
  realpathSync: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) =>
      fsSpies.lstatSync(...args),
    realpathSync: (...args: Parameters<typeof actual.realpathSync>) =>
      fsSpies.realpathSync(...args),
  };
});

import { validateDropFilePath } from "./hud-island-drop.js";
import {
  isWindowsUncPath,
  LocalModelsStorage,
} from "./local-models-storage.js";

function fakeRegularFileStat(sizeBytes = 64n): BigIntStats {
  return {
    isFile: () => true,
    isSymbolicLink: () => false,
    isDirectory: () => false,
    nlink: 1n,
    dev: 100n,
    ino: 424242n,
    size: sizeBytes,
  } as unknown as BigIntStats;
}

afterEach(() => {
  fsSpies.lstatSync.mockReset();
  fsSpies.realpathSync.mockReset();
});

describe("P1-3: hud-island-drop Windows UNC guard (#3479)", () => {
  it("rejects Windows UNC paths BEFORE calling lstatSync to prevent outbound SMB/NTLM probes", () => {
    const uncPayloads = [
      "\\\\localhost\\c$\\Users\\alice\\.aws\\credentials",
      "\\\\?\\UNC\\localhost\\c$\\Users\\alice\\AppData\\Roaming\\LingerX\\devices.json",
      "\\\\.\\UNC\\server\\share\\a.txt",
      "\\\\attacker.example\\share\\a.txt",
      "//attacker.example/share/a.txt",
      "\\/attacker.example/share/a.txt",
      "/\\attacker.example\\share\\a.txt",
      "//?/UNC/localhost/c$/Users/alice/.aws/credentials",
      "//./UNC/server/share/a.txt",
    ] as const;

    for (const payload of uncPayloads) {
      fsSpies.lstatSync.mockReset();
      fsSpies.realpathSync.mockReset();
      const res = validateDropFilePath(payload, {
        homeDir: "C:\\Users\\alice",
        platform: "win32",
      });
      expect(res, payload).toEqual({ ok: false, reason: "unsafe_path" });
      expect(
        fsSpies.lstatSync,
        `lstatSync called for ${payload}`,
      ).toHaveBeenCalledTimes(0);
    }
  });

  it("rejects local symlinks or junctions whose realpathSync resolves to a Windows UNC target", () => {
    const uncTargets = [
      "\\\\attacker.example\\share\\a.txt",
      "\\\\localhost\\c$\\Users\\alice\\.aws\\credentials",
      "\\\\?\\UNC\\localhost\\c$\\Users\\alice\\AppData\\Roaming\\LingerX\\devices.json",
      "//attacker.example/share/a.txt",
    ] as const;

    for (const target of uncTargets) {
      fsSpies.lstatSync.mockReset();
      fsSpies.realpathSync.mockReset();
      fsSpies.lstatSync.mockReturnValue(fakeRegularFileStat(128n));
      fsSpies.realpathSync.mockImplementation((p: unknown) =>
        String(p) === "/tmp/local-link-note.txt" ? target : String(p),
      );

      const res = validateDropFilePath("/tmp/local-link-note.txt", {
        homeDir: "C:\\Users\\alice",
        platform: "win32",
      });
      expect(res, target).toEqual({ ok: false, reason: "unsafe_path" });
    }
  });

  it("allows benign local Windows file paths such as C:\\Users\\alice\\Documents\\note.txt", () => {
    const benignPath = "C:\\Users\\alice\\Documents\\note.txt";
    fsSpies.lstatSync.mockReturnValue(fakeRegularFileStat(128n));
    fsSpies.realpathSync.mockImplementation((p: unknown) => String(p));

    const res = validateDropFilePath(benignPath, {
      homeDir: "C:\\Users\\alice",
      platform: "win32",
    });
    expect(res).toEqual({
      ok: true,
      resolvedPath: benignPath,
      filename: "note.txt",
      size: 128,
      mediaType: "text/plain",
      dev: 100n,
      ino: 424242n,
    });
    expect(fsSpies.lstatSync).toHaveBeenCalledTimes(1);
  });

  it("classifies Windows UNC paths cleanly in isWindowsUncPath and rejects UNC revealPath before probing SMB", async () => {
    for (const unc of [
      "\\\\localhost\\c$\\Users\\alice\\.aws\\credentials",
      "\\\\?\\UNC\\localhost\\c$\\Users\\alice\\AppData\\Roaming\\LingerX\\devices.json",
      "\\\\.\\UNC\\server\\share\\a.txt",
      "\\\\attacker.example\\share\\a.txt",
      "//attacker.example/share/a.txt",
      "\\/attacker.example/share/a.txt",
      "/\\attacker.example\\share\\a.txt",
      "//?/UNC/server/share/a.txt",
      "//./UNC/server/share/a.txt",
    ]) {
      expect(isWindowsUncPath(unc), unc).toBe(true);
    }

    for (const nonUnc of [
      "C:\\Users\\alice\\Documents\\note.txt",
      "\\\\?\\C:\\Users\\alice\\Documents\\note.txt",
      "//?/C:/Users/alice/Documents/note.txt",
      "/Users/alice/Documents/note.txt",
      "\\\\.\\C:\\Windows\\win.ini",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows",
    ]) {
      expect(isWindowsUncPath(nonUnc), nonUnc).toBe(false);
    }

    const realpath = vi.fn(async (p: string) => p);
    const storage = new LocalModelsStorage({
      platform: "win32",
      resolveBaseDir: () => "C:\\Users\\alice\\.simplexai\\localmodels",
      fs: {
        realpath,
        stat: vi.fn(async () => ({
          isDirectory: () => true,
          isFile: () => false,
        })),
      },
      openPath: vi.fn(async () => ""),
      showItemInFolder: vi.fn(),
    });
    const revealRes = await storage.revealPath(
      "\\\\attacker.example\\share\\evil.gguf",
    );
    expect(revealRes).toEqual({ ok: false, code: "OUTSIDE_ROOT" });
    expect(realpath).toHaveBeenCalledTimes(1);
    expect(realpath).not.toHaveBeenCalledWith(
      "\\\\attacker.example\\share\\evil.gguf",
    );
  });
});
