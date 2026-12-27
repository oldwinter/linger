import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openObsidianPathWithXdg } from "./linux-desktop-open.js";
import { openWithXdg } from "./open-url.js";
import {
  VaultMirrorStorage,
  storageHosts,
  type VaultMirrorStorageFs,
} from "./vault-mirror-storage.js";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<{
  homeDir: string;
  mirrorRoot: string;
  ownerMirrorDir: string;
  soulFile: string;
}> {
  const homeDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "linger-vault-mirror-test-"),
  );
  tempDirs.push(homeDir);
  const mirrorRoot = path.join(homeDir, "data", "vault-mirror");
  const ownerMirrorDir = path.join(mirrorRoot, "ten_demo", "act_owner");
  const agentDir = path.join(ownerMirrorDir, "agents", "writer--123456");
  await fs.mkdir(agentDir, { recursive: true });
  const soulFile = path.join(agentDir, "SOUL.md");
  await fs.writeFile(soulFile, "# Writer\n", "utf8");
  return { homeDir, mirrorRoot, ownerMirrorDir, soulFile };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("VaultMirrorStorage (POSIX security & containment)", () => {
  it("opens verified mirror folder, reveals child file, and opens in Obsidian", async () => {
    const { homeDir, ownerMirrorDir, soulFile } = await makeTempHome();
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const storage = new VaultMirrorStorage({
      platform: "darwin",
      resolveLocalHomeDir: () => homeDir,
      openPath,
      showItemInFolder,
      openExternal,
    });

    const realOwnerDir = await fs.realpath(ownerMirrorDir);
    const realSoulFile = await fs.realpath(soulFile);

    expect(await storage.openFolder(ownerMirrorDir)).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(realOwnerDir);

    expect(await storage.revealPath(soulFile)).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(realSoulFile);

    expect(await storage.openInObsidian(ownerMirrorDir)).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      `obsidian://open?path=${encodeURIComponent(realOwnerDir)}`,
    );
  });

  it("blocks ../ traversal, sibling prefix escape, and symlink escape", async () => {
    const { homeDir, mirrorRoot, ownerMirrorDir } = await makeTempHome();

    // Sibling prefix directory: data/vault-mirror-evil
    const siblingEvil = path.join(homeDir, "data", "vault-mirror-evil");
    await fs.mkdir(siblingEvil, { recursive: true });
    const siblingSecret = path.join(siblingEvil, "secret.txt");
    await fs.writeFile(siblingSecret, "secret", "utf8");

    // Local recovery dir (outside vault-mirror) must also be blocked!
    const recoveryDir = path.join(homeDir, "data", "local-recovery");
    await fs.mkdir(recoveryDir, { recursive: true });

    // Symlink inside vault-mirror pointing outside to siblingEvil.
    const symlinkEscape = path.join(ownerMirrorDir, "escape-link");
    await fs.symlink(siblingEvil, symlinkEscape);

    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const storage = new VaultMirrorStorage({
      platform: "darwin",
      resolveLocalHomeDir: () => homeDir,
      openPath,
      showItemInFolder,
      openExternal,
    });

    // Traversal with ../
    expect(
      await storage.revealPath(
        path.join(mirrorRoot, "..", "vault-mirror-evil", "secret.txt"),
      ),
    ).toEqual({ ok: false, code: "OUTSIDE_ROOT" });

    // Sibling prefix directory
    expect(await storage.openFolder(siblingEvil)).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });

    // local-recovery outside vault-mirror
    expect(await storage.openFolder(recoveryDir)).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });

    // Symlink escape
    expect(await storage.openFolder(symlinkEscape)).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });
    expect(await storage.openInObsidian(symlinkEscape)).toEqual({
      ok: false,
      code: "OUTSIDE_ROOT",
    });

    expect(openPath).not.toHaveBeenCalled();
    expect(showItemInFolder).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("refuses to shell.openPath or openInObsidian a macOS .app bundle directory", async () => {
    const { homeDir, ownerMirrorDir } = await makeTempHome();
    const fakeBundle = path.join(ownerMirrorDir, "Trojan.app");
    await fs.mkdir(fakeBundle, { recursive: true });

    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const storage = new VaultMirrorStorage({
      platform: "darwin",
      resolveLocalHomeDir: () => homeDir,
      openPath,
      showItemInFolder,
      openExternal,
    });

    expect(await storage.openFolder(fakeBundle)).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(await storage.openInObsidian(fakeBundle)).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(openPath).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();

    // revealPath still safely reveals the bundle in Finder without executing it.
    expect(await storage.revealPath(fakeBundle)).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledOnce();
  });

  it("rejects relative paths, empty strings, and NUL bytes", async () => {
    const { homeDir } = await makeTempHome();
    const storage = new VaultMirrorStorage({
      platform: "darwin",
      resolveLocalHomeDir: () => homeDir,
      openPath: async () => "",
      showItemInFolder: () => {},
      openExternal: async () => {},
    });

    expect(await storage.revealPath("")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(await storage.revealPath("agents/writer/SOUL.md")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
    expect(await storage.revealPath("/tmp/bad\0path")).toEqual({
      ok: false,
      code: "INVALID_PATH",
    });
  });

  it("storageHosts resolves <activeHome>/instances/desktop/data/vault-mirror matching TeamHub ArtifactStorageRoot", async () => {
    const staleHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-stale-home-"),
    );
    const activeLingerHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-active-home-"),
    );
    tempDirs.push(staleHome, activeLingerHome);

    // Exact path TeamHub derives from ArtifactStorageRoot = <LINGER_HOME>/instances/desktop/data/artifacts:
    // filepath.Join(filepath.Dir(ArtifactStorageRoot), "vault-mirror", tenantId, ownerActorId)
    const artifactStorageRoot = path.join(
      activeLingerHome,
      "instances",
      "desktop",
      "data",
      "artifacts",
    );
    const teamHubMirrorDir = path.join(
      path.dirname(artifactStorageRoot),
      "vault-mirror",
      "ten_live",
      "act_owner",
    );
    const soulFile = path.join(
      teamHubMirrorDir,
      "agents",
      "Release-Writer--7a1015",
      "SOUL.md",
    );
    await fs.mkdir(path.dirname(soulFile), { recursive: true });
    await fs.writeFile(soulFile, "# Release Writer\n", "utf8");

    // Wrong root missing instances/desktop must be rejected as OUTSIDE_ROOT.
    const wrongNonInstanceMirror = path.join(
      activeLingerHome,
      "data",
      "vault-mirror",
      "ten_live",
      "act_owner",
    );
    await fs.mkdir(wrongNonInstanceMirror, { recursive: true });

    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const { vaultMirrorStorage } = storageHosts(
      { localmodelsBaseDirectory: () => undefined },
      {
        home: staleHome,
        activeHome: async () => activeLingerHome,
      },
      { openPath, showItemInFolder },
      undefined,
      openExternal,
      { env: { DISPLAY: ":0" } },
    );

    const expectedRealDir = await fs.realpath(teamHubMirrorDir);
    const expectedRealFile = await fs.realpath(soulFile);

    expect(await vaultMirrorStorage.openFolder(teamHubMirrorDir)).toEqual({
      ok: true,
    });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(expectedRealDir);

    expect(await vaultMirrorStorage.revealPath(soulFile)).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(expectedRealFile);

    expect(await vaultMirrorStorage.openInObsidian(teamHubMirrorDir)).toEqual({
      ok: true,
    });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(
      `obsidian://open?path=${encodeURIComponent(expectedRealDir)}`,
    );

    expect(await vaultMirrorStorage.openFolder(wrongNonInstanceMirror)).toEqual(
      { ok: false, code: "OUTSIDE_ROOT" },
    );
  });
});

describe("VaultMirrorStorage (Windows \\\\?\\ normalization & Linux headless guard)", () => {
  it("strips Windows extended \\\\?\\ prefix before calling shell APIs", async () => {
    const fakeFs: VaultMirrorStorageFs = {
      realpath: async (p) => {
        if (p.toLowerCase().endsWith("vault-mirror")) {
          return "\\\\?\\C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror";
        }
        if (p.toLowerCase().endsWith("soul.md")) {
          return "\\\\?\\C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror\\ten_1\\act_1\\SOUL.md";
        }
        return "\\\\?\\C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror\\ten_1\\act_1";
      },
      stat: async (p) => ({
        isDirectory: () => !p.toLowerCase().endsWith("soul.md"),
        isFile: () => p.toLowerCase().endsWith("soul.md"),
      }),
    };
    const openPath = vi.fn(async () => "");
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const storage = new VaultMirrorStorage({
      platform: "win32",
      resolveLocalHomeDir: () =>
        "C:\\Users\\Alex\\.lingerx\\instances\\desktop",
      fs: fakeFs,
      openPath,
      showItemInFolder,
      openExternal,
    });

    expect(
      await storage.openFolder(
        "C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror\\ten_1\\act_1",
      ),
    ).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledExactlyOnceWith(
      "C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror\\ten_1\\act_1",
    );

    expect(
      await storage.revealPath(
        "\\\\?\\C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror\\ten_1\\act_1\\SOUL.md",
      ),
    ).toEqual({ ok: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(
      "C:\\Users\\Alex\\.lingerx\\instances\\desktop\\data\\vault-mirror\\ten_1\\act_1\\SOUL.md",
    );
  });

  it("blocks opening folders/files on headless Linux without DISPLAY or WAYLAND_DISPLAY", async () => {
    const fakeFs: VaultMirrorStorageFs = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true, isFile: () => false }),
    };
    const openPath = vi.fn(async () => "");
    const openWithXdg = vi.fn(async () => {});
    const showItemInFolder = vi.fn();
    const openExternal = vi.fn(async () => {});

    const headless = new VaultMirrorStorage({
      platform: "linux",
      env: {},
      resolveLocalHomeDir: () => "/home/alex/.lingerx/instances/desktop",
      fs: fakeFs,
      openPath,
      openWithXdg,
      showItemInFolder,
      openExternal,
    });

    const targetDir =
      "/home/alex/.lingerx/instances/desktop/data/vault-mirror/ten_1/act_1";
    expect(await headless.openFolder(targetDir)).toMatchObject({
      ok: false,
      code: "OPEN_FAILED",
    });
    expect(await headless.revealPath(targetDir)).toMatchObject({
      ok: false,
      code: "OPEN_FAILED",
    });
    expect(await headless.openInObsidian(targetDir)).toMatchObject({
      ok: false,
      code: "OPEN_FAILED",
    });
    expect(openWithXdg).not.toHaveBeenCalled();

    // With WAYLAND_DISPLAY set, openWithXdg succeeds.
    const wayland = new VaultMirrorStorage({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      resolveLocalHomeDir: () => "/home/alex/.lingerx/instances/desktop",
      fs: fakeFs,
      openPath,
      openWithXdg,
      showItemInFolder,
      openExternal,
    });
    expect(await wayland.openFolder(targetDir)).toEqual({ ok: true });
    expect(openWithXdg).toHaveBeenCalledExactlyOnceWith(targetDir);
  });

  it.skipIf(process.platform === "win32")(
    "opens Obsidian vault mirror on Linux via allowlisted openObsidianWithXdg while openWithXdg rejects obsidian://",
    async () => {
      const activeLingerHome = await fs.mkdtemp(
        path.join(os.tmpdir(), "linger-linux-obsidian-home-"),
      );
      tempDirs.push(activeLingerHome);

      const mirrorDir = path.join(
        activeLingerHome,
        "instances",
        "desktop",
        "data",
        "vault-mirror",
        "ten_linux",
        "act_owner",
      );
      await fs.mkdir(mirrorDir, { recursive: true });
      const expectedRealDir = await fs.realpath(mirrorDir);

      const captureFile = path.join(activeLingerHome, "xdg-capture.json");
      const fakeXdg = path.join(activeLingerHome, "xdg-open");
      await fs.writeFile(
        fakeXdg,
        `#!${process.execPath}
const fs = require("node:fs");
const prev = fs.existsSync(${JSON.stringify(captureFile)})
  ? JSON.parse(fs.readFileSync(${JSON.stringify(captureFile)}, "utf8"))
  : [];
prev.push(process.argv.slice(2));
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(prev));
process.exit(0);
`,
        { mode: 0o700 },
      );

      // Reproduces the legacy broken wiring: openWithXdg rejects obsidian:// URLs.
      const broken = new VaultMirrorStorage({
        platform: "linux",
        env: { DISPLAY: ":0" },
        resolveLocalHomeDir: () =>
          path.join(activeLingerHome, "instances", "desktop"),
        openPath: vi.fn(async () => ""),
        openWithXdg: (target) => openWithXdg(target, { command: fakeXdg }),
        showItemInFolder: vi.fn(),
        openExternal: (url) => openWithXdg(url, { command: fakeXdg }),
      });
      expect(await broken.openInObsidian(mirrorDir)).toEqual({
        ok: false,
        code: "OPEN_FAILED",
        message: "Refusing unsupported xdg-open URL",
      });

      // Fixed production wiring via storageHosts: openFolder uses openWithXdg and
      // openInObsidian uses openObsidianPathWithXdg on Linux with canonical root confinement.
      const expectedRealMirrorRoot = await fs.realpath(
        path.join(
          activeLingerHome,
          "instances",
          "desktop",
          "data",
          "vault-mirror",
        ),
      );
      const receivedObsidianRoots: Array<readonly string[] | undefined> = [];
      const { vaultMirrorStorage } = storageHosts(
        { localmodelsBaseDirectory: () => undefined },
        { home: activeLingerHome },
        { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() },
        (target) => openWithXdg(target, { command: fakeXdg }),
        (url) => openWithXdg(url, { command: fakeXdg }),
        {
          platform: "linux",
          env: { DISPLAY: ":0" },
          openObsidianWithXdg: (url, options) => {
            receivedObsidianRoots.push(options?.allowedRoots);
            return openObsidianPathWithXdg(url, {
              ...options,
              command: fakeXdg,
            });
          },
        },
      );

      expect(await vaultMirrorStorage.openFolder(mirrorDir)).toEqual({
        ok: true,
      });
      expect(await vaultMirrorStorage.openInObsidian(mirrorDir)).toEqual({
        ok: true,
      });
      expect(receivedObsidianRoots).toEqual([[expectedRealMirrorRoot]]);

      const calls = JSON.parse(
        await fs.readFile(captureFile, "utf8"),
      ) as string[][];
      expect(calls).toEqual([
        [expectedRealDir],
        [`obsidian://open?path=${encodeURIComponent(expectedRealDir)}`],
      ]);

      // Symlink escape remains blocked before invoking the Linux Obsidian opener.
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "linger-outside-obsidian-"),
      );
      tempDirs.push(outsideDir);
      const escapeLink = path.join(mirrorDir, "escape-link");
      await fs.symlink(outsideDir, escapeLink);
      expect(await vaultMirrorStorage.openInObsidian(escapeLink)).toEqual({
        ok: false,
        code: "OUTSIDE_ROOT",
      });

      // Headless Linux without DISPLAY / WAYLAND_DISPLAY fails closed before spawning xdg-open.
      const headlessObsidian = vi.fn(async () => {});
      const { vaultMirrorStorage: headlessMirror } = storageHosts(
        { localmodelsBaseDirectory: () => undefined },
        { home: activeLingerHome },
        { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() },
        (target) => openWithXdg(target, { command: fakeXdg }),
        (url) => openWithXdg(url, { command: fakeXdg }),
        {
          platform: "linux",
          env: {},
          openObsidianWithXdg: headlessObsidian,
        },
      );
      expect(await headlessMirror.openInObsidian(mirrorDir)).toMatchObject({
        ok: false,
        code: "OPEN_FAILED",
      });
      expect(headlessObsidian).not.toHaveBeenCalled();
    },
  );
});
