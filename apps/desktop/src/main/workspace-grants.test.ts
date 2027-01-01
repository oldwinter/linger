import {
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ConfigStore } from "./config.js";
import { EventBus, ModuleHost } from "./modules.js";
import {
  silentLog,
  stubModule,
  tempDirectory,
  testHost,
} from "./test-support.js";
import {
  WorkspaceGrantsModule,
  isWithinWorkspaceGrant,
  validateWorkspaceGrantPath,
} from "./workspace-grants.js";

const pickNothing = async () => undefined;

describe("WorkspaceGrantsModule", () => {
  it("grants the default folder on start for a connected computer", async () => {
    const directory = path.join(tempDirectory(), "Linger");
    const grants = new WorkspaceGrantsModule({
      pickDirectory: pickNothing,
      defaultDirectory: directory,
    });
    const host = testHost([stubModule("Config"), grants], {
      computerId: "computer_1",
    });
    await host.start();

    expect(existsSync(directory)).toBe(true);
    expect(grants.list()).toMatchObject([
      { path: realpathSync(directory), label: "Linger", access: "read_write" },
    ]);
    await host.stop("quit");
  });

  it("grants the default folder once the computer connects", async () => {
    const directory = path.join(tempDirectory(), "Linger");
    const grants = new WorkspaceGrantsModule({
      pickDirectory: pickNothing,
      defaultDirectory: directory,
    });
    const bus = new EventBus();
    const host = new ModuleHost([stubModule("Config"), grants], {
      config: new ConfigStore(path.join(tempDirectory(), "config.json"), {}),
      log: silentLog,
      bus,
    });
    await host.start();
    expect(grants.list()).toEqual([]);

    const changed = new Promise<void>((resolve) =>
      bus.on("grants.changed", () => resolve()),
    );
    bus.emit("computer.changed", "computer_1");
    await changed;
    expect(grants.list().map((g) => g.label)).toEqual(["Linger"]);
    await host.stop("quit");
  });

  it("keeps folders the user already granted", async () => {
    const existing = tempDirectory();
    const grants = new WorkspaceGrantsModule({
      pickDirectory: pickNothing,
      defaultDirectory: path.join(tempDirectory(), "Linger"),
    });
    const host = testHost([stubModule("Config"), grants], {
      computerId: "computer_1",
      workspaceGrants: [
        {
          grantId: "grant_1",
          path: existing,
          label: "mine",
          access: "read_write",
          createdAt: "2026-10-20T00:00:00.000Z",
        },
      ],
    });
    await host.start();

    expect(grants.list().map((g) => g.grantId)).toEqual(["grant_1"]);
    await host.stop("quit");
  });

  it("serializes concurrent ensureDefault calls without creating duplicates", async () => {
    const directory = path.join(tempDirectory(), "Linger");
    const grants = new WorkspaceGrantsModule({
      pickDirectory: pickNothing,
      defaultDirectory: directory,
    });
    const host = testHost([stubModule("Config"), grants], {});
    await host.start();

    await Promise.all([
      grants.ensureDefault(),
      grants.ensureDefault(),
      grants.ensureDefault(),
    ]);

    expect(grants.list()).toHaveLength(1);
    expect(grants.list()[0]?.path).toBe(realpathSync(directory));
    await host.stop("quit");
  });

  it("logs and records default workspace grant failure without throwing, then clears once a folder is added", async () => {
    const blockedPath = path.join(tempDirectory(), "Linger");
    // A regular file at the default folder path prevents mkdir from creating a directory.
    writeFileSync(blockedPath, "not a directory");
    const grants = new WorkspaceGrantsModule({
      pickDirectory: pickNothing,
      defaultDirectory: blockedPath,
    });
    const errorLog = vi.fn();
    const host = new ModuleHost([stubModule("Config"), grants], {
      config: new ConfigStore(path.join(tempDirectory(), "config.json"), {
        computerId: "computer_1",
      }),
      log: { ...silentLog, error: errorLog },
      bus: new EventBus(),
    });

    await host.start();

    expect(grants.list()).toEqual([]);
    expect(grants.defaultFailure()).toMatchObject({
      directory: blockedPath,
    });
    expect(grants.defaultFailure()?.error).toBeTruthy();
    expect(errorLog).toHaveBeenCalledWith(
      "workspace_grant.default_failed",
      expect.objectContaining({
        directory: blockedPath,
        error: expect.any(String),
      }),
    );

    // Adding a valid folder clears the recorded failure.
    const fallbackDir = tempDirectory();
    await grants.add(fallbackDir);
    expect(grants.defaultFailure()).toBeUndefined();
    await host.stop("quit");
  });

  it("enforces path-boundary containment without sibling prefix bypass or Windows case mismatch", () => {
    expect(isWithinWorkspaceGrant("/foo/bar", "/foo/bar", "linux")).toBe(true);
    expect(
      isWithinWorkspaceGrant("/foo/bar", "/foo/bar/nested/file.txt", "linux"),
    ).toBe(true);
    expect(isWithinWorkspaceGrant("/foo/bar", "/foo/bar-evil", "linux")).toBe(
      false,
    );
    expect(
      isWithinWorkspaceGrant("/foo/bar", "/foo/bar/../bar-evil", "linux"),
    ).toBe(false);
    expect(
      isWithinWorkspaceGrant(
        "\\\\?\\C:\\Users\\Alice\\Linger",
        "c:\\users\\alice\\linger\\notes.md",
        "win32",
      ),
    ).toBe(true);
    expect(
      isWithinWorkspaceGrant(
        "C:\\Users\\Alice\\Linger",
        "C:\\Users\\Alice\\Linger-Evil\\notes.md",
        "win32",
      ),
    ).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a symlink at defaultDirectory and rejects NUL bytes in add()",
    async () => {
      const target = tempDirectory();
      const parent = tempDirectory();
      const symlinkDefault = path.join(parent, "Linger");
      symlinkSync(target, symlinkDefault);

      const grants = new WorkspaceGrantsModule({
        pickDirectory: pickNothing,
        defaultDirectory: symlinkDefault,
      });
      const host = testHost([stubModule("Config"), grants], {
        computerId: "computer_1",
      });
      await host.start();

      expect(grants.list()).toEqual([]);
      expect(grants.defaultFailure()?.error).toMatch(/symlink/i);
      await expect(grants.add(`${target}\0evil`)).rejects.toThrow(
        /Workspace path is invalid/,
      );
      await host.stop("quit");
    },
  );

  it("blocks filesystem roots, home root, OS system dirs, and credential/LingerX state directories", () => {
    const posixOpts = {
      platform: "darwin" as const,
      homeDir: "/Users/alice",
      env: { LINGER_HOME: "/Users/alice/.custom-linger" },
      tempDir: "/var/folders/xx/tmp",
    };
    for (const blocked of [
      "/",
      "/etc",
      "/private/etc/ssh",
      "/System/Library",
      "/usr/local",
      "/Users/alice",
      "/Users/alice/",
      "/Users/alice/.ssh",
      "/Users/alice/.ssh/keys",
      "/Users/alice/.aws",
      "/Users/alice/.gnupg",
      "/Users/alice/.kube",
      "/Users/alice/.linger",
      "/Users/alice/.lingerx",
      "/Users/alice/.lingerx/state",
      "/Users/alice/.custom-linger",
      "/Users/alice/Library",
      "/Users/alice/Library/Keychains",
      "/Users/alice/Library/Application Support",
      "/Users/alice/Library/Application Support/LingerX",
      "/Users/alice/Library/Application Support/LingerX/computer",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(blocked, posixOpts),
        blocked,
      ).toThrow(/Refusing to grant/i);
    }

    // Legitimate workspace directories inside home remain allowed.
    for (const allowed of [
      "/Users/alice/LingerX",
      "/Users/alice/Projects/demo",
      "/Users/alice/.ssh-docs",
    ]) {
      expect(() =>
        validateWorkspaceGrantPath(allowed, posixOpts),
      ).not.toThrow();
    }

    const winOpts = {
      platform: "win32" as const,
      homeDir: "C:\\Users\\Alice",
      env: {
        SystemRoot: "C:\\Windows",
        SystemDrive: "C:",
        APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      },
      tempDir: "C:\\Users\\Alice\\AppData\\Local\\Temp",
    };
    for (const blocked of [
      "C:\\",
      "\\\\fileserver\\share",
      "C:\\Windows\\System32",
      "C:\\Program Files",
      "C:\\Users\\Alice",
      "c:\\users\\alice\\.ssh",
      "C:\\Users\\Alice\\.aws",
      "C:\\Users\\Alice\\.gnupg",
      "C:\\Users\\Alice\\.lingerx",
      "C:\\Users\\Alice\\AppData\\Roaming",
      "C:\\Users\\Alice\\AppData\\Roaming\\LingerX",
      "C:\\Users\\Alice\\AppData\\Local\\LingerX\\state",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(blocked, winOpts),
        blocked,
      ).toThrow(/Refusing to grant/i);
    }
    expect(() =>
      validateWorkspaceGrantPath("C:\\Users\\Alice\\LingerX", winOpts),
    ).not.toThrow();

    // Containment helper rejects NUL bytes, relative paths, and Win32 device paths;
    // folds case on darwin/win32 while staying case-sensitive on linux.
    expect(isWithinWorkspaceGrant("/foo/bar", "/foo/bar/a\0b", "linux")).toBe(
      false,
    );
    expect(isWithinWorkspaceGrant("foo/bar", "foo/bar/baz", "linux")).toBe(
      false,
    );
    expect(isWithinWorkspaceGrant("/foo/bar", "/foo/BAR/baz", "linux")).toBe(
      false,
    );
    expect(isWithinWorkspaceGrant("/foo/bar", "/foo/BAR/baz", "darwin")).toBe(
      true,
    );
    expect(
      isWithinWorkspaceGrant("C:\\Windows", "\\\\.\\C:\\Windows", "win32"),
    ).toBe(false);
  });

  it("blocks Win32 device namespace prefixes, extended prefixes, and macOS APFS case-folded sensitive roots (#1188)", () => {
    const winOpts = {
      platform: "win32" as const,
      homeDir: "C:\\Users\\alice",
      env: {
        SystemRoot: "C:\\Windows",
        SystemDrive: "C:",
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      },
      tempDir: "C:\\Users\\alice\\AppData\\Local\\Temp",
    };
    for (const blocked of [
      "\\\\.\\C:\\Windows",
      "\\\\.\\C:\\Users\\alice\\.ssh",
      "\\\\.\\C:\\Users\\alice\\AppData\\Roaming\\LingerX",
      "\\\\.\\C:\\Users\\alice\\Projects\\demo",
      "//./C:/Windows",
      "//./C:/Users/alice/.ssh",
      "\\\\.\\PhysicalDrive0",
      "\\\\.\\pipe\\docker_engine",
      "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows",
      "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Windows",
      "\\\\?\\UNC\\.\\C:\\Windows",
      "\\??\\C:\\Windows",
      "\\\\?\\C:\\",
      "\\\\?\\C:\\Windows",
      "//?/C:/Windows",
      "\\\\?\\C:\\Users\\alice\\.ssh",
      "\\\\?\\C:\\Users\\alice\\AppData\\Roaming\\LingerX",
      "\\\\?\\UNC\\fileserver\\share",
      "\\\\?\\UNC\\fileserver\\share\\repo",
      "\\\\fileserver\\share\\repo",
      "\\\\localhost\\c$\\Windows",
      "\\\\127.0.0.1\\c$\\Windows",
      "//localhost/c$/Windows",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(blocked, winOpts),
        blocked,
      ).toThrow(/Refusing to grant/i);
    }

    for (const allowed of [
      "C:\\Users\\alice\\Projects\\demo",
      "\\\\?\\C:\\Users\\alice\\Projects\\demo",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(allowed, winOpts),
        allowed,
      ).not.toThrow();
    }

    const darwinOpts = {
      platform: "darwin" as const,
      homeDir: "/Users/alice",
      env: { LINGER_HOME: "/Users/alice/.custom-linger" },
      tempDir: "/var/folders/xx/tmp",
    };
    for (const blocked of [
      "/system/library",
      "/applications",
      "/Users/alice/library/keychains",
      "/Users/alice/library/application support/lingerx",
      "/Users/alice/.SSH",
      "/users/alice",
      "/users/alice/",
      "/Users/alice/LIBRARY",
      "/Users/alice/library/application support",
      "/Users/alice/.ORCA",
      "/Users/alice/.CUSTOM-LINGER",
      "/PRIVATE/ETC/ssh",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(blocked, darwinOpts),
        blocked,
      ).toThrow(/Refusing to grant/i);
    }

    for (const allowed of [
      "/Users/alice/Projects/demo",
      "/Users/alice/LingerX",
      "/Users/alice/.ssh-docs",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(allowed, darwinOpts),
        allowed,
      ).not.toThrow();
    }

    // Linux keeps case-sensitive containment while still blocking exact sensitive roots.
    const linuxOpts = {
      platform: "linux" as const,
      homeDir: "/home/alice",
      env: {},
      tempDir: "/tmp",
    };
    for (const blocked of [
      "/etc",
      "/home/alice",
      "/home/alice/.ssh",
      "/home/alice/.orca",
      "/home/alice/.lingerx",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(blocked, linuxOpts),
        blocked,
      ).toThrow(/Refusing to grant/i);
    }
    expect(() =>
      validateWorkspaceGrantPath("/home/alice/Projects/demo", linuxOpts),
    ).not.toThrow();
  });

  it("blocks ancestor paths enclosing homeDir, sensitive subtrees, system roots, Windows Users, and custom protectedPaths (#1277)", () => {
    const darwinOpts = {
      platform: "darwin" as const,
      homeDir: "/Users/alice",
      env: { LINGER_HOME: "/Users/alice/.custom-linger" },
      protectedPaths: ["/opt/company/secrets"],
      tempDir: "/var/folders/xx/tmp",
    };
    for (const ancestor of [
      "/Users",
      "/users",
      "/Users/alice/.config",
      "/Users/alice/.local",
      "/Users/alice/.local/share",
      "/private",
      "/private/var",
      "/var",
      "/opt/company",
      "/opt",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(ancestor, darwinOpts),
        ancestor,
      ).toThrow(/Refusing to grant/i);
    }
    expect(() =>
      validateWorkspaceGrantPath("/opt/company-public/repo", darwinOpts),
    ).not.toThrow();
    expect(() =>
      validateWorkspaceGrantPath("/Users/alice/Projects/demo", darwinOpts),
    ).not.toThrow();

    const linuxOpts = {
      platform: "linux" as const,
      homeDir: "/home/alice",
      env: {},
      protectedPaths: ["/srv/vault/keys"],
      tempDir: "/tmp",
    };
    for (const ancestor of [
      "/home",
      "/home/alice/.config",
      "/home/alice/.local",
      "/home/alice/.local/share",
      "/var",
      "/srv/vault",
      "/srv",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(ancestor, linuxOpts),
        ancestor,
      ).toThrow(/Refusing to grant/i);
    }
    expect(() =>
      validateWorkspaceGrantPath("/home/alice/Projects/demo", linuxOpts),
    ).not.toThrow();

    const winOpts = {
      platform: "win32" as const,
      homeDir: "C:\\Users\\alice",
      env: {
        SystemRoot: "C:\\Windows",
        SystemDrive: "C:",
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      },
      protectedPaths: ["D:\\Corp\\Secrets"],
      tempDir: "C:\\Users\\alice\\AppData\\Local\\Temp",
    };
    for (const ancestor of [
      "C:\\Users",
      "c:\\users",
      "\\\\?\\C:\\Users",
      "C:\\Users\\alice\\AppData",
      "C:\\Users\\alice\\.config",
      "D:\\Corp",
    ]) {
      expect(
        () => validateWorkspaceGrantPath(ancestor, winOpts),
        ancestor,
      ).toThrow(/Refusing to grant/i);
    }
    expect(() =>
      validateWorkspaceGrantPath("D:\\Corp-Workspace\\app", winOpts),
    ).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "blocks symlinked paths into sensitive credential folders, deduplicates trailing slashes, and serializes concurrent add()",
    async () => {
      const fakeHome = tempDirectory();
      const fakeSsh = path.join(fakeHome, ".ssh");
      mkdirSync(fakeSsh, { recursive: true });
      const projectDir = path.join(fakeHome, "Projects", "app");
      mkdirSync(projectDir, { recursive: true });
      const symlinkToSsh = path.join(fakeHome, "Projects", "sneaky-link");
      symlinkSync(fakeSsh, symlinkToSsh);

      const grants = new WorkspaceGrantsModule({
        pickDirectory: pickNothing,
        homeDir: fakeHome,
      });
      const host = testHost([stubModule("Config"), grants], {});
      await host.start();

      // Symlink targeting ~/.ssh is rejected after realpath resolution.
      await expect(grants.add(symlinkToSsh)).rejects.toThrow(
        /Refusing to grant/i,
      );
      // Relative path is rejected.
      await expect(grants.add("relative/project")).rejects.toThrow(
        /Workspace path is invalid/i,
      );

      // Concurrent add() calls with trailing-slash variations produce exactly one grant.
      const [g1, g2, g3] = await Promise.all([
        grants.add(projectDir),
        grants.add(`${projectDir}/`),
        grants.add(`${projectDir}//`),
      ]);
      expect(grants.list()).toHaveLength(1);
      expect(g2.grantId).toBe(g1.grantId);
      expect(g3.grantId).toBe(g1.grantId);

      await host.stop("quit");
    },
  );
});
