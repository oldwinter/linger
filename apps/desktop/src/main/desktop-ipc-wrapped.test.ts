import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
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

  it("rejects non-PNG magic bytes (e.g. JPEG or HTML disguised as PNG data URL)", async () => {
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
  });

  it("rejects payloads exceeding the 15 MB size limit", async () => {
    const userDataDir = await makeTempUserData();
    const oversized = Buffer.alloc(MAX_WALLPAPER_PNG_BYTES + 32, 0);
    oversized.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

    const result = await setWrappedWallpaper(
      { dataUrl: `data:image/png;base64,${oversized.toString("base64")}` },
      { userDataDir, platform: "darwin" },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("returns saved path and structured error when platform wallpaper call fails", async () => {
    const userDataDir = await makeTempUserData();
    const applyPlatformWallpaper = vi.fn(async () => {
      throw new Error("Permission denied by System Events");
    });

    const result = await setWrappedWallpaper(
      { dataUrl: VALID_PNG_DATA_URL, filenameHint: "emerald" },
      {
        userDataDir,
        platform: "darwin",
        now: () => 12345,
        applyPlatformWallpaper,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.path).toContain("emerald-12345.png");
    expect(result.error).toContain("System Events");
  });

  it("sanitizes filenames and rejects invalid base64", () => {
    expect(sanitizeWallpaperSlug("../../weird name!.png")).toBe("weird-name");
    expect(sanitizeWallpaperSlug("   ")).toBe("lingerx-wrapped");
    expect(() =>
      decodeValidatedPngPayload("data:image/png;base64,not-valid-base64!!!"),
    ).toThrow(/base64/i);
  });
});
