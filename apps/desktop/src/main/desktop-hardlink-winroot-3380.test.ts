import { execFileSync } from "node:child_process";
import fs, {
  constants as fsConstants,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { isDisallowedAutoWorkspaceRoot } from "./companion/workspace-inspector.js";
import {
  isUnsafeWorkingTreeDiffTargetAsync,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  normalizeWorkspaceRelPath,
} from "./companion/workspace-path-guard.js";
import {
  readValidatedDropFile,
  validateDropFilePath,
} from "./hud-island-drop.js";
import { createSafeAttachmentReader } from "./imessage-attachments.js";
import { previewLocalImage } from "./local-image-preview-lingerx.js";
import {
  isDisallowedWindowsWorkspaceRoot,
  validateWorkspaceGrantPath,
} from "./workspace-grants.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function tryCreateFifo(fifoPath: string): boolean {
  if (process.platform === "win32") return false;
  try {
    execFileSync("mkfifo", [fifoPath]);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Windows workspace root ADS, trailing dots/spaces, drive-relative & NUL guards (#3380)", () => {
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

  it("blocks all Windows ADS directory aliases, trailing dot/space aliases, drive-relative paths, and NUL bytes", () => {
    const disallowedWindowsRoots = [
      // ADS directory aliases (5+ vectors)
      "C:\\Windows::$INDEX_ALLOCATION",
      "C:\\Windows:stream",
      "\\\\?\\C:\\Windows::$INDEX_ALLOCATION",
      "C:\\Users::$INDEX_ALLOCATION",
      "C:\\Program Files::$INDEX_ALLOCATION",
      "C:\\Program Files (x86)::$INDEX_ALLOCATION",
      "C:\\ProgramData::$INDEX_ALLOCATION",
      "C:\\System Volume Information::$INDEX_ALLOCATION",
      // Trailing dots/spaces on system roots
      "C:\\Windows.",
      "C:\\Windows ",
      "C:\\Windows.\\System32",
      "C:\\Users.",
      "C:\\Users ",
      "C:\\Program Files.",
      "C:\\ProgramData ",
      // Drive-relative and bare drive paths
      "C:Windows",
      "C:.",
      "C:Users",
      "C:",
      // Control characters / NUL bytes
      "/tmp/ok\0evil",
      "C:\\Users\\alice\\Projects\\demo\0evil",
    ] as const;

    for (const candidate of disallowedWindowsRoots) {
      expect(
        isDisallowedWindowsWorkspaceRoot(candidate),
        `isDisallowedWindowsWorkspaceRoot(${JSON.stringify(candidate)})`,
      ).toBe(true);
      expect(
        isDisallowedAutoWorkspaceRoot(candidate),
        `isDisallowedAutoWorkspaceRoot(${JSON.stringify(candidate)})`,
      ).toBe(true);
      expect(
        () => validateWorkspaceGrantPath(candidate, winOpts),
        `validateWorkspaceGrantPath(${JSON.stringify(candidate)})`,
      ).toThrow();
    }

    // 8 home/credential trailing-dot, trailing-space, and ADS aliases.
    const homeAndCredAliases = [
      "C:\\Users\\alice.",
      "C:\\Users\\alice ",
      "C:\\Users\\alice\\.ssh.",
      "C:\\Users\\alice\\.ssh ",
      "C:\\Users\\alice\\.ssh::$INDEX_ALLOCATION",
      "C:\\Users\\alice\\AppData\\Roaming\\LingerX.",
      "C:\\Users\\alice\\AppData\\Roaming\\LingerX::$INDEX_ALLOCATION",
      "C:\\Users\\alice\\AppData\\Roaming.",
    ] as const;

    for (const candidate of homeAndCredAliases) {
      expect(
        () => validateWorkspaceGrantPath(candidate, winOpts),
        `validateWorkspaceGrantPath(${JSON.stringify(candidate)})`,
      ).toThrow(/Refusing to grant/i);
    }

    // Benign Windows workspace roots continue to pass with 0 false positives.
    for (const allowed of [
      "C:\\Users\\alice\\Projects\\demo",
      "D:\\work\\linger",
      "\\\\?\\C:\\Users\\alice\\Projects\\demo",
    ]) {
      expect(
        isDisallowedWindowsWorkspaceRoot(allowed),
        `isDisallowedWindowsWorkspaceRoot(${allowed})`,
      ).toBe(false);
      expect(
        isDisallowedAutoWorkspaceRoot(allowed),
        `isDisallowedAutoWorkspaceRoot(${allowed})`,
      ).toBe(false);
      expect(
        () => validateWorkspaceGrantPath(allowed, winOpts),
        `validateWorkspaceGrantPath(${allowed})`,
      ).not.toThrow();
    }
  });
});

describe("Adjacent Desktop confined readers hardlink & FIFO confinement (#3380)", () => {
  it("rejects hardlinks and non-blocking FIFOs in hud-island-drop while allowing benign single-link files", async () => {
    const root = makeTempDir("linger-3380-drop-");
    const fakeHome = path.join(root, "home");
    const projectDir = path.join(fakeHome, "Projects");
    const sshDir = path.join(fakeHome, ".ssh");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(sshDir, { recursive: true });

    const secretFile = path.join(sshDir, "secret.txt");
    writeFileSync(secretFile, "SSH_SECRET_CONTENT");
    const hardlinkedDrop = path.join(projectDir, "leaked.txt");
    linkSync(secretFile, hardlinkedDrop);

    const benignFile = path.join(projectDir, "notes.txt");
    writeFileSync(benignFile, "hello drop");

    // Hardlink blocked by BOTH validateDropFilePath and readValidatedDropFile.
    expect(validateDropFilePath(hardlinkedDrop, { homeDir: fakeHome })).toEqual(
      { ok: false, reason: "unsafe_path" },
    );
    expect(await readValidatedDropFile(hardlinkedDrop, 1024)).toEqual({
      ok: false,
      reason: "unsafe_path",
    });

    // Benign single-link file passes both.
    expect(
      validateDropFilePath(benignFile, { homeDir: fakeHome }),
    ).toMatchObject({
      ok: true,
      filename: "notes.txt",
    });
    const readOk = await readValidatedDropFile(benignFile, 1024);
    expect(readOk.ok).toBe(true);
    if (readOk.ok) {
      expect(readOk.bytes.toString("utf8")).toBe("hello drop");
    }

    // FIFO must NOT hang readValidatedDropFile or validateDropFilePath.
    const fifoPath = path.join(projectDir, "hang.fifo");
    if (tryCreateFifo(fifoPath)) {
      expect(validateDropFilePath(fifoPath, { homeDir: fakeHome })).toEqual({
        ok: false,
        reason: "unsafe_path",
      });

      let timedOut = false;
      const readPromise = readValidatedDropFile(fifoPath, 1024);
      const outcome = await Promise.race([
        readPromise,
        new Promise<"TIMEOUT">((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve("TIMEOUT");
          }, 600),
        ),
      ]);
      if (timedOut) {
        // Unblock any pre-fix blocking O_RDONLY open on the FIFO so teardown exits cleanly.
        try {
          const wfd = fs.openSync(
            fifoPath,
            fsConstants.O_WRONLY | (fsConstants.O_NONBLOCK ?? 0),
          );
          fs.closeSync(wfd);
        } catch {
          // Ignore cleanup errors.
        }
        await readPromise.catch(() => undefined);
      }
      expect(timedOut).toBe(false);
      expect(outcome).toEqual({ ok: false, reason: "unsafe_path" });
    }
  });

  it("rejects hardlinks and FIFOs in previewLocalImage while allowing benign single-link images", async () => {
    const root = realpathSync(makeTempDir("linger-3380-preview-"));
    const grant = path.join(root, "allowed");
    const outside = path.join(root, "outside");
    mkdirSync(grant, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    const outsidePng = path.join(outside, "secret.png");
    writeFileSync(outsidePng, pngBytes);
    const hardlinkedPng = path.join(grant, "hl-secret.png");
    linkSync(outsidePng, hardlinkedPng);

    const benignPng = path.join(grant, "ok.png");
    writeFileSync(benignPng, pngBytes);

    const decode = vi.fn().mockResolvedValue({
      isEmpty: () => false,
      getSize: () => ({ width: 32, height: 32 }),
      toDataURL: () => "data:image/png;base64,OK",
    });

    expect(await previewLocalImage(hardlinkedPng, [grant], decode)).toEqual({
      ok: false,
    });
    expect(decode).not.toHaveBeenCalled();

    const fifoPng = path.join(grant, "pipe.png");
    if (tryCreateFifo(fifoPng)) {
      expect(await previewLocalImage(fifoPng, [grant], decode)).toEqual({
        ok: false,
      });
      expect(decode).not.toHaveBeenCalled();
    }

    expect(await previewLocalImage(benignPng, [grant], decode)).toEqual({
      ok: true,
      dataUrl: "data:image/png;base64,OK",
    });
  });

  it("rejects hardlinks and FIFOs in createSafeAttachmentReader while allowing benign single-link attachments", async () => {
    const root = makeTempDir("linger-3380-imsg-");
    const attachmentsDir = path.join(root, "Attachments");
    const outsideDir = path.join(root, "outside");
    mkdirSync(attachmentsDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, "key.txt");
    writeFileSync(outsideSecret, "IMSG_SECRET_3380");
    const hardlinkedAttachment = path.join(attachmentsDir, "hl.txt");
    linkSync(outsideSecret, hardlinkedAttachment);

    const benignAttachment = path.join(attachmentsDir, "hello.txt");
    writeFileSync(benignAttachment, "BENIGN_IMSG");

    const reader = createSafeAttachmentReader(attachmentsDir);
    expect(await reader(hardlinkedAttachment, 1024)).toBeUndefined();

    const fifoAttachment = path.join(attachmentsDir, "pipe.txt");
    if (tryCreateFifo(fifoAttachment)) {
      expect(await reader(fifoAttachment, 1024)).toBeUndefined();
    }

    const okBytes = await reader(benignAttachment, 1024);
    expect(okBytes).toBeDefined();
    expect(new TextDecoder().decode(okBytes)).toBe("BENIGN_IMSG");
  });
});

describe("isUnsafeWorkingTreeDiffTargetAsync symlink parent escape (#3380)", () => {
  it.skipIf(process.platform === "win32")(
    "marks files reachable through an escaping symlink parent directory as unsafe while allowing benign in-repo files",
    async () => {
      const root = realpathSync(makeTempDir("linger-3380-diff-parent-"));
      const repoReal = path.join(root, "repo");
      const outsideDir = path.join(root, "outside");
      mkdirSync(path.join(repoReal, "src"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      writeFileSync(path.join(outsideDir, "secret.txt"), "OUTSIDE_SECRET\n");
      symlinkSync(outsideDir, path.join(repoReal, "sub"));

      writeFileSync(path.join(repoReal, "src", "index.ts"), "export {};\n");

      // Escaping symlink parent directory must be reported unsafe (true).
      expect(
        await isUnsafeWorkingTreeDiffTargetAsync(repoReal, "sub/secret.txt"),
      ).toBe(true);

      // Symlink parent pointing into an in-repo sensitive dir is also unsafe.
      mkdirSync(path.join(repoReal, ".ssh"), { recursive: true });
      writeFileSync(path.join(repoReal, ".ssh", "id_rsa"), "KEY\n");
      symlinkSync(path.join(repoReal, ".ssh"), path.join(repoReal, "alias"));
      expect(
        await isUnsafeWorkingTreeDiffTargetAsync(repoReal, "alias/id_rsa"),
      ).toBe(true);

      // Benign in-repo file and deleted (missing) file remain safe (false).
      expect(
        await isUnsafeWorkingTreeDiffTargetAsync(repoReal, "src/index.ts"),
      ).toBe(false);
      expect(
        await isUnsafeWorkingTreeDiffTargetAsync(repoReal, "src/deleted.ts"),
      ).toBe(false);
    },
  );
});

describe("P3 defense-in-depth: pre-open nlink === 0n and Windows DOS reserved device names (#3380)", () => {
  it("rejects pre-open nlink === 0n while preserving post-open nlink === 0n and bit-63 signed NTFS FileIds", async () => {
    const root = makeTempDir("linger-3380-nlink-");
    const sample = path.join(root, "sample.txt");
    writeFileSync(sample, "ok");
    const realStat = await fsp.lstat(sample, { bigint: true });

    const withFields = (overrides: {
      readonly nlink?: bigint;
      readonly dev?: bigint;
      readonly ino?: bigint;
    }): BigIntStats =>
      Object.assign(
        Object.create(Object.getPrototypeOf(realStat) as object),
        realStat,
        overrides,
      ) as BigIntStats;

    const ntfsBit63Ino = BigInt.asIntN(64, 0x800000000000002an);
    expect(ntfsBit63Ino).toBeLessThan(0n);

    // Pre-open nlink === 0n must be rejected (virtual/network FS fail-closed).
    expect(
      isValidPreOpenRegularFileIdentity(
        withFields({ nlink: 0n, dev: 10n, ino: 1001n }),
      ),
    ).toBe(false);
    expect(
      isValidOpenedRegularFileIdentity(
        withFields({ nlink: 0n, dev: 10n, ino: 1001n }),
        withFields({ nlink: 0n, dev: 10n, ino: 1001n }),
      ),
    ).toBe(false);

    // Post-open nlink === 0n (unlinked after valid pre-open nlink === 1n) stays allowed.
    expect(
      isValidOpenedRegularFileIdentity(
        withFields({ nlink: 1n, dev: 10n, ino: 1001n }),
        withFields({ nlink: 0n, dev: 10n, ino: 1001n }),
      ),
    ).toBe(true);

    // Bit-63-set negative BigInt NTFS FileId stays allowed for nlink === 1n.
    expect(
      isValidPreOpenRegularFileIdentity(
        withFields({ nlink: 1n, dev: 42n, ino: ntfsBit63Ino }),
      ),
    ).toBe(true);
    expect(
      isValidOpenedRegularFileIdentity(
        withFields({ nlink: 1n, dev: 42n, ino: ntfsBit63Ino }),
        withFields({ nlink: 1n, dev: 42n, ino: ntfsBit63Ino }),
      ),
    ).toBe(true);
  });

  it("rejects Windows DOS reserved device names in normalizeWorkspaceRelPath with pure-ASCII folding", () => {
    const reserved = [
      "CON",
      "con",
      "PRN",
      "AUX",
      "NUL",
      "COM0",
      "COM1",
      "COM9",
      "LPT0",
      "LPT1",
      "LPT9",
      "CONIN$",
      "CONOUT$",
      "src/CON.txt",
      "src/nul.json",
      "a/b/COM1.log",
      "a/CONIN$.txt",
    ] as const;

    for (const bad of reserved) {
      const res = normalizeWorkspaceRelPath(bad);
      expect(res.ok, `normalizeWorkspaceRelPath(${bad})`).toBe(false);
    }

    // Pure-ASCII folding must NOT falsely reject non-ASCII or benign lookalikes.
    const benign = [
      "src/con\u0131n.txt",
      "src/con\u0131n$.txt",
      "src/console.ts",
      "src/config.json",
      "src/nullable.ts",
      "src/com10.txt",
      "src/lpt10.txt",
      "src/aux-helper.ts",
    ] as const;

    for (const good of benign) {
      expect(normalizeWorkspaceRelPath(good), good).toEqual({
        ok: true,
        relPath: good,
      });
    }
  });
});
