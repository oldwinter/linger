import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DownloadLimitError,
  UpdateVerificationError,
  createDownloadDeadline,
  openFreshPartSafe,
  openResumablePartAndSeedHashSafe,
  peekSafePartSize,
  sanitizeUpdateErrorText,
  verifyPartAndPromoteSafe,
} from "./update-part-file.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-update-part-file-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("sanitizeUpdateErrorText (P1-D)", () => {
  it("redacts general POSIX paths, Windows drive paths, UNC paths, file URLs, and credentials while preserving network URLs and summaries", () => {
    const raw = [
      "Proxy connect failed via https://alice:s3cret@proxy.corp.example:8443/feed?token=tok_999",
      "HTTP/1.1 502 (1/2, application/octet-stream)",
      "open /root/.config/LingerX/secret.part",
      "stat '/srv/cache/a.part'",
      "read /workspace/x/y",
      "exec /usr/local/bin/linger-helper",
      "connect /run/linger/daemon.sock",
      "mount /mnt/private/data.part",
      "file:///root/.config/LingerX/file-url.part",
      "rename D:\\LingerX\\secret.part -> D:/LingerX/out.part",
      "open 'E:\\My Secret Dir\\bundle.part'",
      "copy \\\\server\\share\\secret.part",
      "copy '\\\\fileserver\\team share\\bundle.part'",
      "extended \\\\?\\C:\\LingerX\\secret.part",
      "upstream https://releases.example.com/linger/app-manifest.json",
    ].join("; ");

    const sanitized = sanitizeUpdateErrorText(raw);

    for (const secret of [
      "alice:s3cret",
      "s3cret",
      "tok_999",
      "/root/.config/LingerX/secret.part",
      "/srv/cache/a.part",
      "/workspace/x/y",
      "/usr/local/bin/linger-helper",
      "/run/linger/daemon.sock",
      "/mnt/private/data.part",
      "file-url.part",
      "D:\\LingerX\\secret.part",
      "D:/LingerX/out.part",
      "My Secret Dir",
      "\\\\server\\share\\secret.part",
      "\\\\fileserver\\team share",
      "\\\\?\\C:\\LingerX\\secret.part",
    ]) {
      expect(sanitized).not.toContain(secret);
    }

    expect(sanitized).toContain("https://[REDACTED]@proxy.corp.example:8443");
    expect(sanitized).toContain(
      "https://releases.example.com/linger/app-manifest.json",
    );
    expect(sanitized).toContain("HTTP/1.1 502 (1/2, application/octet-stream)");
    expect(sanitized).toContain("[REDACTED_PATH]");
  });

  it("completely redacts unquoted POSIX, Windows, UNC, and file:// paths containing spaces without swallowing trailing error codes or messages", () => {
    expect(
      sanitizeUpdateErrorText("open /Users/cdd/My Cache/LingerX/file.part"),
    ).toBe("open [REDACTED_PATH]");

    expect(
      sanitizeUpdateErrorText(
        "open /Users/cdd/My Cache/My Update.tar.zst: EACCES",
      ),
    ).toBe("open [REDACTED_PATH]: EACCES");

    expect(
      sanitizeUpdateErrorText("open C:\\Program Files\\LingerX\\pkg.part"),
    ).toBe("open [REDACTED_PATH]");

    expect(
      sanitizeUpdateErrorText(
        "open C:\\Program Files (x86)\\LingerX\\My App Setup.exe failed with EACCES",
      ),
    ).toBe("open [REDACTED_PATH] failed with EACCES");

    expect(
      sanitizeUpdateErrorText("open \\\\server\\share\\team docs\\pkg.part"),
    ).toBe("open [REDACTED_PATH]");

    expect(
      sanitizeUpdateErrorText(
        "open \\\\?\\C:\\Program Files\\LingerX\\pkg.part",
      ),
    ).toBe("open [REDACTED_PATH]");

    expect(
      sanitizeUpdateErrorText(
        "open /Users/cdd/My Cache/LingerX/file.part failed (EPERM)",
      ),
    ).toBe("open [REDACTED_PATH] failed (EPERM)");

    expect(
      sanitizeUpdateErrorText(
        "open /Users/cdd/My Cache/My Update.tar.zst failed (EPERM)",
      ),
    ).toBe("open [REDACTED_PATH] failed (EPERM)");

    expect(
      sanitizeUpdateErrorText("open /Users/cdd/My Cache/My Folder: EACCES"),
    ).toBe("open [REDACTED_PATH]: EACCES");

    expect(
      sanitizeUpdateErrorText(
        "file:///Users/cdd/My Cache/LingerX/file.part: EACCES",
      ),
    ).toBe("[REDACTED_PATH]: EACCES");

    const combined = sanitizeUpdateErrorText(
      "open /Users/cdd/My Cache/LingerX/file.part and C:\\Program Files\\LingerX\\pkg.part and \\\\server\\share\\team docs\\pkg.part; HTTP/1.1 502 (1/2, application/octet-stream)",
    );
    expect(combined).toBe(
      "open [REDACTED_PATH] and [REDACTED_PATH] and [REDACTED_PATH]; HTTP/1.1 502 (1/2, application/octet-stream)",
    );
    for (const leakedSuffix of [
      "Cache/LingerX/file.part",
      "Files\\LingerX\\pkg.part",
      "docs\\pkg.part",
    ]) {
      expect(combined).not.toContain(leakedSuffix);
    }
  });
});

describe("createDownloadDeadline (P1-A)", () => {
  it("aborts with DownloadLimitError when wall-clock deadline expires or injected clock reaches deadline", async () => {
    let clock = 1_000;
    const immediate = createDownloadDeadline({
      deadlineAt: 1_500,
      maxDurationMs: 500,
      now: () => clock,
      label: "Test download",
    });
    try {
      expect(() => immediate.check()).not.toThrow();
      clock = 1_500;
      expect(() => immediate.check()).toThrow(DownloadLimitError);
      expect(immediate.signal.aborted).toBe(true);
    } finally {
      immediate.dispose();
    }

    const wall = createDownloadDeadline({
      deadlineAt: Date.now() + 40,
      maxDurationMs: 40,
      now: () => Date.now(),
      label: "Wall download",
    });
    try {
      await new Promise<void>((resolve) => {
        if (wall.signal.aborted) {
          resolve();
          return;
        }
        wall.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      expect(wall.signal.reason).toBeInstanceOf(DownloadLimitError);
      expect(() => wall.check()).toThrow(/exceeded max duration \(40ms\)/);
    } finally {
      wall.dispose();
    }
  });
});

describe("safe .part handles and verified promotion (P1-B, P1-C)", () => {
  it("rejects symlink .part targets and unsafe POSIX modes across POSIX and Windows validation paths", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    const victimDir = makeTempDir();
    const victim = path.join(victimDir, "victim.txt");
    writeFileSync(victim, "victim-sentinel", { mode: 0o600 });

    const partLink = path.join(dir, "pkg.part");
    symlinkSync(victim, partLink);

    for (const platform of [process.platform, "win32"] as const) {
      await expect(
        peekSafePartSize(partLink, 1024, { platform }),
      ).rejects.toThrow(UpdateVerificationError);
      await expect(openFreshPartSafe(partLink, { platform })).rejects.toThrow(
        UpdateVerificationError,
      );
      await expect(
        openResumablePartAndSeedHashSafe(partLink, 15, { platform }),
      ).rejects.toThrow(UpdateVerificationError);
    }
    expect(readFileSync(victim, "utf8")).toBe("victim-sentinel");

    // Unsafe POSIX permissions (0o644) are rejected on POSIX.
    const unsafePart = path.join(dir, "unsafe.part");
    writeFileSync(unsafePart, "hello", { mode: 0o600 });
    chmodSync(unsafePart, 0o644);
    await expect(peekSafePartSize(unsafePart, 1024)).rejects.toThrow(
      /unsafe permissions/i,
    );

    // Valid regular file passes both POSIX and Windows-mode handle + realpath checks.
    const validPart = path.join(dir, "valid.part");
    const fresh = await openFreshPartSafe(validPart, { platform: "win32" });
    await fresh.write(Buffer.from("prefix-bytes"));
    await fresh.close();
    expect(await peekSafePartSize(validPart, 1024, { platform: "win32" })).toBe(
      12,
    );
    const seeded = await openResumablePartAndSeedHashSafe(validPart, 12, {
      platform: "win32",
    });
    expect(seeded).toBeDefined();
    await seeded?.handle.close();
  });

  it("detects post-verify pre-rename swaps on POSIX (open-handle inode guard) and Windows (post-rename SHA-256 re-verification)", async () => {
    if (process.platform === "win32") return;
    const goodPayload = Buffer.from("authentic-verified-update-payload-012345");
    const goodSha = createHash("sha256").update(goodPayload).digest("hex");
    const tamperedPayload = Buffer.from(
      "tampered--malicious-update-payload-01234",
    );
    expect(tamperedPayload.length).toBe(goodPayload.length);

    // 1. POSIX: swapping .part with another regular file right before rename is caught
    //    via open verifiedHandle (dev/ino) identity mismatch; target is removed.
    {
      const dir = makeTempDir();
      const partPath = path.join(dir, "pkg.part");
      const targetPath = path.join(dir, "pkg.tar.zst");
      writeFileSync(partPath, goodPayload, { mode: 0o600 });

      await expect(
        verifyPartAndPromoteSafe(
          partPath,
          targetPath,
          { size: goodPayload.length, sha256: goodSha },
          {
            platform: process.platform,
            beforeRename: async () => {
              rmSync(partPath, { force: true });
              writeFileSync(partPath, tamperedPayload, { mode: 0o600 });
            },
          },
        ),
      ).rejects.toThrow(UpdateVerificationError);
      expect(existsSync(targetPath)).toBe(false);
    }

    // 2. POSIX: swapping .part with a symlink right before rename is caught and unlinked without touching victim.
    {
      const dir = makeTempDir();
      const victimDir = makeTempDir();
      const victimPath = path.join(victimDir, "victim.bin");
      writeFileSync(victimPath, goodPayload, { mode: 0o600 });
      const partPath = path.join(dir, "pkg.part");
      const targetPath = path.join(dir, "pkg.tar.zst");
      writeFileSync(partPath, goodPayload, { mode: 0o600 });

      await expect(
        verifyPartAndPromoteSafe(
          partPath,
          targetPath,
          { size: goodPayload.length, sha256: goodSha },
          {
            platform: process.platform,
            beforeRename: async () => {
              rmSync(partPath, { force: true });
              symlinkSync(victimPath, partPath);
            },
          },
        ),
      ).rejects.toThrow(UpdateVerificationError);
      expect(existsSync(targetPath)).toBe(false);
      expect(readFileSync(victimPath)).toEqual(goodPayload);
    }

    // 3. Windows semantics: swapping .part after handle close and before rename is caught
    //    by post-rename safe re-open + full SHA-256 re-verification; target is removed.
    {
      const dir = makeTempDir();
      const partPath = path.join(dir, "pkg.part");
      const targetPath = path.join(dir, "pkg.tar.zst");
      writeFileSync(partPath, goodPayload, { mode: 0o600 });

      await expect(
        verifyPartAndPromoteSafe(
          partPath,
          targetPath,
          { size: goodPayload.length, sha256: goodSha },
          {
            platform: "win32",
            beforeRename: async () => {
              rmSync(partPath, { force: true });
              writeFileSync(partPath, tamperedPayload, { mode: 0o600 });
            },
          },
        ),
      ).rejects.toThrow(UpdateVerificationError);
      expect(existsSync(targetPath)).toBe(false);
    }

    // 4. Windows semantics: swapping .part with a symlink right before rename is rejected and cleaned up.
    {
      const dir = makeTempDir();
      const victimDir = makeTempDir();
      const victimPath = path.join(victimDir, "victim.bin");
      writeFileSync(victimPath, goodPayload, { mode: 0o600 });
      const partPath = path.join(dir, "pkg.part");
      const targetPath = path.join(dir, "pkg.tar.zst");
      writeFileSync(partPath, goodPayload, { mode: 0o600 });

      await expect(
        verifyPartAndPromoteSafe(
          partPath,
          targetPath,
          { size: goodPayload.length, sha256: goodSha },
          {
            platform: "win32",
            beforeRename: async () => {
              rmSync(partPath, { force: true });
              symlinkSync(victimPath, partPath);
            },
          },
        ),
      ).rejects.toThrow(UpdateVerificationError);
      expect(existsSync(targetPath)).toBe(false);
      expect(readFileSync(victimPath)).toEqual(goodPayload);
    }

    // 5. Clean Windows-semantics promotion succeeds and retains the verified target.
    {
      const dir = makeTempDir();
      const partPath = path.join(dir, "pkg.part");
      const targetPath = path.join(dir, "pkg.tar.zst");
      writeFileSync(partPath, goodPayload, { mode: 0o600 });

      await verifyPartAndPromoteSafe(
        partPath,
        targetPath,
        { size: goodPayload.length, sha256: goodSha },
        { platform: "win32" },
      );
      expect(existsSync(partPath)).toBe(false);
      expect(readFileSync(targetPath)).toEqual(goodPayload);
    }
  });

  it("uses host filesystem semantics on Windows even when simulating darwin or linux target platforms", async () => {
    const payload = Buffer.from("cross-os-simulated-part-payload");
    const sha = createHash("sha256").update(payload).digest("hex");
    for (const platform of ["darwin", "linux"] as const) {
      const dir = makeTempDir();
      const partPath = path.join(dir, `pkg-${platform}.part`);
      const targetPath = path.join(dir, `pkg-${platform}.tar.gz`);
      const fresh = await openFreshPartSafe(partPath, { platform });
      await fresh.write(payload.subarray(0, 10));
      await fresh.close();
      expect(
        await peekSafePartSize(partPath, payload.length, { platform }),
      ).toBe(10);
      const seeded = await openResumablePartAndSeedHashSafe(partPath, 10, {
        platform,
      });
      expect(seeded).toBeDefined();
      await seeded!.handle.write(payload.subarray(10));
      await seeded!.handle.close();
      await verifyPartAndPromoteSafe(
        partPath,
        targetPath,
        { size: payload.length, sha256: sha },
        { platform },
      );
      expect(existsSync(partPath)).toBe(false);
      expect(readFileSync(targetPath)).toEqual(payload);
    }
  });
});
