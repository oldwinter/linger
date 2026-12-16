import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_RETAINED_WALLPAPER_FILES,
  MAX_WALLPAPER_PNG_BYTES,
  decodeValidatedPngPayload,
  sanitizeWallpaperSlug,
  setWrappedWallpaper,
} from "./desktop-ipc-wrapped.js";

const VALID_1X1_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_1X1_PNG_BASE64}`;

describe("desktop-ipc-wrapped", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempUserData(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lingerx-wrapped-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("writes a valid PNG under userData/wallpapers and invokes platform applier safely", async () => {
    const userDataDir = await makeTempUserData();
    const applyPlatformWallpaper = vi.fn(async () => {});

    const result = await setWrappedWallpaper(
      {
        dataUrl: VALID_PNG_DATA_URL,
        filenameHint: "../../../evil; rm -rf /; crimson-2026.png",
      },
      {
        userDataDir,
        platform: "darwin",
        now: () => 1765840000000,
        applyPlatformWallpaper,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.path).toBeDefined();
    const wallpapersDir = path.resolve(userDataDir, "wallpapers");
    expect(path.dirname(result.path!)).toBe(wallpapersDir);
    expect(path.basename(result.path!)).toBe(
      "evil-rm-rf-crimson-2026-1765840000000.png",
    );

    const written = await readFile(result.path!);
    expect(written.equals(Buffer.from(VALID_1X1_PNG_BASE64, "base64"))).toBe(
      true,
    );
    expect(applyPlatformWallpaper).toHaveBeenCalledWith(result.path, "darwin");
  });

  it("rotates generated PNGs with a bounded cap of at most 2 files on disk", async () => {
    const userDataDir = await makeTempUserData();
    const applyPlatformWallpaper = vi.fn(async () => {});
    const wallpapersDir = path.resolve(userDataDir, "wallpapers");

    const timestamps = [1001, 1002, 1003, 1004, 1005];
    let lastPath = "";
    for (const ts of timestamps) {
      const res = await setWrappedWallpaper(
        {
          dataUrl: VALID_PNG_DATA_URL,
          filenameHint: "lingerx-wrapped-2026-crimson",
        },
        {
          userDataDir,
          platform: "darwin",
          now: () => ts,
          applyPlatformWallpaper,
        },
      );
      expect(res.ok).toBe(true);
      lastPath = res.path!;
    }

    const entries = await readdir(wallpapersDir);
    expect(entries.length).toBeLessThanOrEqual(MAX_RETAINED_WALLPAPER_FILES);
    expect(entries).toContain(path.basename(lastPath));
  });

  it("deletes temporary PNG files immediately when write fails", async () => {
    const userDataDir = await makeTempUserData();
    const wallpapersDir = path.resolve(userDataDir, "wallpapers");

    const result = await setWrappedWallpaper(
      { dataUrl: VALID_PNG_DATA_URL, filenameHint: "broken" },
      {
        userDataDir,
        platform: "darwin",
        now: () => 55555,
        writeTempFile: async (tmpPath, data) => {
          await writeFile(tmpPath, data.subarray(0, 4));
          throw new Error("ENOSPC: no space left on device");
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(result.path).toBeUndefined();
    expect(result.error).toMatch(/ENOSPC|Failed to save/i);
    const entries = await readdir(wallpapersDir);
    expect(entries).toEqual([]);
  });

  it("rejects non-PNG magic bytes and non-PNG data URL schemes", async () => {
    const userDataDir = await makeTempUserData();
    const fakeJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
    ]).toString("base64");
    const applyPlatformWallpaper = vi.fn(async () => {});

    const result = await setWrappedWallpaper(
      { dataUrl: `data:image/png;base64,${fakeJpeg}` },
      { userDataDir, platform: "darwin", applyPlatformWallpaper },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/PNG header/i);
    expect(applyPlatformWallpaper).not.toHaveBeenCalled();

    const wrongMime = await setWrappedWallpaper(
      { dataUrl: `data:image/jpeg;base64,${VALID_1X1_PNG_BASE64}` },
      { userDataDir, platform: "darwin", applyPlatformWallpaper },
    );
    expect(wrongMime.ok).toBe(false);
    expect(wrongMime.error).toMatch(/image\/png/i);
  });

  it("rejects oversized base64 strings before decoding and payloads over 15 MB", async () => {
    const userDataDir = await makeTempUserData();
    const oversized = Buffer.alloc(MAX_WALLPAPER_PNG_BYTES + 32, 0);
    oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

    const result = await setWrappedWallpaper(
      { dataUrl: `data:image/png;base64,${oversized.toString("base64")}` },
      { userDataDir, platform: "darwin" },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();

    // Direct pre-decode length check on decodeValidatedPngPayload
    const hugeBase64 = "A".repeat(
      Math.ceil(MAX_WALLPAPER_PNG_BYTES / 3) * 4 + 8,
    );
    expect(() =>
      decodeValidatedPngPayload(`data:image/png;base64,${hugeBase64}`),
    ).toThrow(/15 MB/i);
  });

  it("rejects unknown extra fields, forbidden prototype keys, and symlinked wallpapersDir", async () => {
    const userDataDir = await makeTempUserData();
    const outsideDir = await makeTempUserData();

    const extraField = await setWrappedWallpaper(
      { dataUrl: VALID_PNG_DATA_URL, unexpected: true },
      { userDataDir, platform: "darwin" },
    );
    expect(extraField.ok).toBe(false);

    const polluted = JSON.parse(
      `{"dataUrl":"${VALID_PNG_DATA_URL}","__proto__":{"polluted":true}}`,
    ) as unknown;
    const pollutedRes = await setWrappedWallpaper(polluted, {
      userDataDir,
      platform: "darwin",
    });
    expect(pollutedRes.ok).toBe(false);

    await symlink(outsideDir, path.join(userDataDir, "wallpapers"));
    const escapeRes = await setWrappedWallpaper(
      { dataUrl: VALID_PNG_DATA_URL, filenameHint: "escape" },
      { userDataDir, platform: "darwin" },
    );
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.error).toMatch(/escapes userData/i);
  });

  it("returns saved path and structured error when platform wallpaper call fails while keeping rotation bounded", async () => {
    const userDataDir = await makeTempUserData();
    const wallpapersDir = path.resolve(userDataDir, "wallpapers");
    const applyPlatformWallpaper = vi.fn(async () => {
      throw new Error("Permission denied by System Events");
    });

    let lastResult = await setWrappedWallpaper(
      { dataUrl: VALID_PNG_DATA_URL, filenameHint: "emerald" },
      {
        userDataDir,
        platform: "darwin",
        now: () => 12341,
        applyPlatformWallpaper,
      },
    );
    for (const ts of [12342, 12343, 12345]) {
      lastResult = await setWrappedWallpaper(
        { dataUrl: VALID_PNG_DATA_URL, filenameHint: "emerald" },
        {
          userDataDir,
          platform: "darwin",
          now: () => ts,
          applyPlatformWallpaper,
        },
      );
    }

    expect(lastResult.ok).toBe(false);
    expect(lastResult.path).toContain("emerald-12345.png");
    expect(lastResult.error).toContain("System Events");
    const entries = await readdir(wallpapersDir);
    expect(entries.length).toBeLessThanOrEqual(MAX_RETAINED_WALLPAPER_FILES);
    expect(entries).toContain("emerald-12345.png");
  });

  it("sanitizes filenames, rejects bare base64 without PNG data URL prefix, and rejects invalid base64", async () => {
    const userDataDir = await makeTempUserData();
    const applyPlatformWallpaper = vi.fn(async () => {});

    expect(sanitizeWallpaperSlug("../../weird name!.png")).toBe("weird-name");
    expect(sanitizeWallpaperSlug("   ")).toBe("lingerx-wrapped");
    expect(() =>
      decodeValidatedPngPayload("data:image/png;base64,not-valid-base64!!!"),
    ).toThrow(/base64/i);

    // R2-P2-1: Strictly reject bare base64 payloads missing data:image/png;base64, prefix.
    expect(() => decodeValidatedPngPayload(VALID_1X1_PNG_BASE64)).toThrow(
      /data:image\/png;base64,/i,
    );
    const bareRes = await setWrappedWallpaper(
      { dataUrl: VALID_1X1_PNG_BASE64, filenameHint: "bare-b64" },
      { userDataDir, platform: "darwin", applyPlatformWallpaper },
    );
    expect(bareRes.ok).toBe(false);
    expect(bareRes.error).toMatch(/data:image\/png;base64,/i);
    expect(applyPlatformWallpaper).not.toHaveBeenCalled();
  });

  it("serializes concurrent setWrappedWallpaper calls without ENOENT races or pruning unrelated .tmp files", async () => {
    const userDataDir = await makeTempUserData();
    const wallpapersDir = path.resolve(userDataDir, "wallpapers");
    const timestamps = [2001, 2002, 2003, 2004, 2005, 2006];
    const applyOrder: string[] = [];

    const results = await Promise.all(
      timestamps.map((ts, idx) =>
        setWrappedWallpaper(
          {
            dataUrl: VALID_PNG_DATA_URL,
            filenameHint: `lingerx-wrapped-2026-palette-${idx}`,
          },
          {
            userDataDir,
            platform: "darwin",
            now: () => ts,
            writeTempFile: async (tmpPath, data) => {
              // Stagger writes to maximize overlap if serialization were broken.
              await new Promise((r) => setTimeout(r, (6 - idx) * 8));
              await writeFile(tmpPath, data);
            },
            applyPlatformWallpaper: async (filePath) => {
              // Verify the target PNG still exists when applied (never prematurely pruned).
              const buf = await readFile(filePath);
              expect(buf.byteLength).toBeGreaterThan(8);
              applyOrder.push(path.basename(filePath));
            },
          },
        ),
      ),
    );

    for (const res of results) {
      expect(res.ok).toBe(true);
      expect(res.error).toBeUndefined();
    }
    expect(applyOrder).toHaveLength(timestamps.length);

    const entries = await readdir(wallpapersDir);
    const pngs = entries.filter((name) => name.endsWith(".png"));
    const tmps = entries.filter((name) => name.endsWith(".tmp"));
    expect(tmps).toEqual([]);
    expect(pngs.length).toBeLessThanOrEqual(MAX_RETAINED_WALLPAPER_FILES);
    // The last wallpaper applied to the desktop must never be pruned away.
    expect(pngs).toContain(applyOrder.at(-1)!);

    // Also verify retention pruning never sweeps an unrelated .tmp file.
    const externalTmp = path.join(wallpapersDir, ".external-other.tmp");
    await writeFile(externalTmp, "in-flight");
    const followUp = await setWrappedWallpaper(
      {
        dataUrl: VALID_PNG_DATA_URL,
        filenameHint: "lingerx-wrapped-2026-final",
      },
      {
        userDataDir,
        platform: "darwin",
        now: () => 2007,
        applyPlatformWallpaper: async () => {},
      },
    );
    expect(followUp.ok).toBe(true);
    const afterEntries = await readdir(wallpapersDir);
    expect(afterEntries).toContain(".external-other.tmp");
    expect(
      afterEntries.filter((name) => name.endsWith(".png")).length,
    ).toBeLessThanOrEqual(MAX_RETAINED_WALLPAPER_FILES);
  });
});
