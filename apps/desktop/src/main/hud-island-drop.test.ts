import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { validateDropFilePath } from "./hud-island-drop.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-hud-drop-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("hud-island-drop path hardening (#1188)", () => {
  it("blocks aligned sensitive roots across macOS/Linux/Windows layouts and respects darwin case-folding", () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, "home");
    const customLingerHome = path.join(root, "custom-linger-home");
    const samples = [
      path.join(fakeHome, ".linger", "state.json"),
      path.join(fakeHome, ".lingerx", "state.json"),
      path.join(fakeHome, ".orca", "state.json"),
      path.join(fakeHome, ".simplexai", "state.json"),
      path.join(fakeHome, ".azure", "accessTokens.json"),
      path.join(fakeHome, ".config", "gh", "hosts.yml"),
      path.join(fakeHome, ".config", "LingerX", "settings.json"),
      path.join(fakeHome, ".local", "share", "LingerX", "db.sqlite"),
      path.join(
        fakeHome,
        "Library",
        "Application Support",
        "Linger",
        "config.json",
      ),
      path.join(
        fakeHome,
        "Library",
        "Application Support",
        "SimplexAI",
        "config.json",
      ),
      path.join(fakeHome, "AppData", "Roaming", "LingerX", "config.json"),
      path.join(fakeHome, "AppData", "Local", "LingerX", "config.json"),
      path.join(customLingerHome, "token.txt"),
    ];

    for (const file of samples) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "sensitive");
      expect(
        validateDropFilePath(file, {
          homeDir: fakeHome,
          env: { LINGER_HOME: customLingerHome },
          platform: "darwin",
        }),
        file,
      ).toEqual({ ok: false, reason: "unsafe_path" });
    }

    // macOS APFS case-folded sensitive directory variants are blocked on darwin.
    const darwinCaseVariants = [
      path.join(fakeHome, ".SSH", "config.txt"),
      path.join(fakeHome, "library", "keychains", "vault.txt"),
      path.join(
        fakeHome,
        "library",
        "application support",
        "lingerx",
        "state.txt",
      ),
    ];
    for (const variant of darwinCaseVariants) {
      mkdirSync(path.dirname(variant), { recursive: true });
      writeFileSync(variant, "sensitive");
      expect(
        validateDropFilePath(variant, {
          homeDir: fakeHome,
          platform: "darwin",
        }),
        variant,
      ).toEqual({ ok: false, reason: "unsafe_path" });
    }

    // Normal project file outside sensitive roots remains allowed.
    const normalFile = path.join(fakeHome, "Projects", "notes.txt");
    mkdirSync(path.dirname(normalFile), { recursive: true });
    writeFileSync(normalFile, "hello");
    expect(
      validateDropFilePath(normalFile, {
        homeDir: fakeHome,
        env: { LINGER_HOME: customLingerHome },
      }),
    ).toMatchObject({
      ok: true,
      filename: "notes.txt",
      mediaType: "text/plain",
    });
  });

  it("rejects Win32 device namespace paths before touching the filesystem", () => {
    for (const devicePath of [
      "\\\\.\\C:\\Windows\\win.ini",
      "\\\\.\\C:\\Users\\alice\\.ssh\\id_rsa",
      "//./C:/Windows/win.ini",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows\\win.ini",
      "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Windows\\win.ini",
      "\\\\.\\PhysicalDrive0",
      "\\\\.\\pipe\\docker_engine",
      "\\??\\C:\\Windows\\win.ini",
    ]) {
      expect(
        validateDropFilePath(devicePath, {
          homeDir: "C:\\Users\\alice",
          platform: "win32",
        }),
        devicePath,
      ).toEqual({ ok: false, reason: "unsafe_path" });
    }
  });
});
