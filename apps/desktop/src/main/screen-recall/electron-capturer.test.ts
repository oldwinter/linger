import { describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import { CapturePipeline } from "./capture-pipeline.js";
import {
  buildMinimalProbeEnv,
  computeLumaGridFromBgraBitmap,
  createElectronScreenCapturer,
  isPrivateWindowTitle,
  probeForegroundAppName,
  selectBestCaptureSource,
  type DesktopCapturerSourceLike,
  type DesktopCapturerSourcesOptions,
  type DesktopCapturerThumbnail,
} from "./electron-capturer.js";
import { RecallStore } from "./recall-store.js";
import type { ActiveWindowInfo, ExtractedVisionMetadata } from "./types.js";

function makeSolidBgraBitmap(
  b: number,
  g: number,
  r: number,
  a = 255,
  pixelCount = 64,
): Buffer {
  const buf = Buffer.alloc(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    buf[offset] = b;
    buf[offset + 1] = g;
    buf[offset + 2] = r;
    buf[offset + 3] = a;
  }
  return buf;
}

interface FakeThumbnailOptions {
  readonly empty?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly jpegBytes?: Buffer | null;
  readonly jpegThrows?: boolean;
  readonly pngBytes?: Buffer;
  readonly pngThrows?: boolean;
  readonly bitmap?: Buffer;
  readonly resizeThrows?: boolean;
}

function makeFakeThumbnail(
  options: FakeThumbnailOptions = {},
): DesktopCapturerThumbnail {
  const empty = options.empty ?? false;
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const bitmap = options.bitmap ?? makeSolidBgraBitmap(100, 120, 140);
  const pngBytes = options.pngBytes ?? Buffer.from("fake-png-bytes");

  const thumbnail: DesktopCapturerThumbnail = {
    isEmpty: () => empty,
    getSize: () => ({ width, height }),
    toPNG: () => {
      if (options.pngThrows) throw new Error("png failed");
      return pngBytes;
    },
    resize: ({ width: w, height: h }) => {
      if (options.resizeThrows) throw new Error("resize failed");
      expect(w).toBe(8);
      expect(h).toBe(8);
      return {
        isEmpty: () => empty,
        toBitmap: () => bitmap,
      };
    },
    toBitmap: () => bitmap,
  };

  if (options.jpegBytes !== null) {
    thumbnail.toJPEG = (quality: number) => {
      if (options.jpegThrows) throw new Error("jpeg failed");
      expect(quality).toBeGreaterThanOrEqual(1);
      expect(quality).toBeLessThanOrEqual(100);
      return options.jpegBytes ?? Buffer.from(`fake-jpeg-q${quality}`);
    };
  }

  return thumbnail;
}

function makeSource(
  id: string,
  name: string,
  thumbnailOptions: FakeThumbnailOptions = {},
): DesktopCapturerSourceLike {
  return {
    id,
    name,
    thumbnail: makeFakeThumbnail(thumbnailOptions),
  };
}

describe("electron-capturer", () => {
  describe("macOS screen recording permission safety", () => {
    it("returns null without calling desktopCapturer or osascript when screen access is not granted", async () => {
      const getSources = vi.fn(async () => [
        makeSource("window:1:0", "Terminal"),
      ]);
      const execCommand = vi.fn(
        async () => "Terminal\ncom.apple.Terminal\nzsh",
      );

      for (const status of [
        "denied",
        "not-determined",
        "restricted",
        "unknown",
      ]) {
        const capturer = createElectronScreenCapturer({
          desktopCapturer: { getSources },
          platform: "darwin",
          screenAccessStatus: () => status,
          execCommand,
        });

        expect(await capturer.getActiveWindow()).toBeNull();
        expect(
          await capturer.captureActiveWindow({
            windowId: "darwin:com.apple.Terminal",
            appName: "Terminal",
            windowTitle: "zsh",
          }),
        ).toBeNull();
      }

      // Also fail closed if screenAccessStatus is omitted or throws on darwin.
      const omittedCapturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "darwin",
        execCommand,
      });
      expect(await omittedCapturer.getActiveWindow()).toBeNull();
      expect(
        await omittedCapturer.captureActiveWindow({
          windowId: "w-1",
          appName: "Terminal",
          windowTitle: "zsh",
        }),
      ).toBeNull();

      const throwingCapturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "darwin",
        screenAccessStatus: () => {
          throw new Error("TCC unavailable");
        },
        execCommand,
      });
      expect(await throwingCapturer.getActiveWindow()).toBeNull();

      expect(getSources).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();
    });
  });

  describe("active window resolution and fallbacks", () => {
    it("resolves macOS frontmost app, bundleId, and window title via osascript with <= 800ms timeout", async () => {
      const execCommand = vi.fn(
        async (_file: string, _args: readonly string[], timeoutMs: number) => {
          expect(timeoutMs).toBeLessThanOrEqual(800);
          return "Visual Studio Code\ncom.microsoft.VSCode\nelectron-capturer.ts — linger\n";
        },
      );
      const getSources = vi.fn(async () => []);

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "darwin",
        screenAccessStatus: () => "granted",
        execCommand,
        probeTimeoutMs: 5_000,
      });

      const active = await capturer.getActiveWindow();
      expect(active).toEqual({
        windowId: "darwin:com.microsoft.VSCode",
        appName: "Visual Studio Code",
        windowTitle: "electron-capturer.ts — linger",
        bundleId: "com.microsoft.VSCode",
      });
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(execCommand.mock.calls[0]?.[0]).toBe("osascript");
      expect(execCommand.mock.calls[0]?.[2]).toBe(800);
      expect(getSources).not.toHaveBeenCalled();
    });

    it("falls back to desktopCapturer window list when macOS osascript Automation is denied", async () => {
      const execCommand = vi.fn(async () => null);
      const getSources = vi.fn(async (opts: DesktopCapturerSourcesOptions) => {
        expect(opts).toEqual({
          types: ["window"],
          thumbnailSize: { width: 0, height: 0 },
          fetchWindowIcons: false,
        });
        return [
          makeSource("window:1:0", "   "),
          makeSource("window:42:0", "Pull Request #99 - Google Chrome"),
        ];
      });

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "darwin",
        screenAccessStatus: () => "granted",
        execCommand,
      });

      const active = await capturer.getActiveWindow();
      expect(active).toEqual({
        windowId: "window:42:0",
        appName: "Google Chrome",
        windowTitle: "Pull Request #99 - Google Chrome",
      });
      expect(getSources).toHaveBeenCalledTimes(1);
    });

    it("resolves Windows foreground window via PowerShell and flags InPrivate windows", async () => {
      const execCommand = vi.fn(async (file: string) => {
        expect(file).toBe("powershell.exe");
        return "262912\r\nmsedge\r\nSearch - Work - Microsoft Edge [InPrivate]\r\n";
      });
      const getSources = vi.fn(async () => []);

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "win32",
        execCommand,
      });

      const active = await capturer.getActiveWindow();
      expect(active).toEqual({
        windowId: "win32:262912",
        appName: "msedge",
        windowTitle: "Search - Work - Microsoft Edge [InPrivate]",
        isPrivate: true,
      });
      expect(getSources).not.toHaveBeenCalled();
    });

    it("resolves Linux foreground window via xdotool + xprop and supports xprop-only fallback", async () => {
      const execWithXdotool = vi.fn(
        async (file: string, args: readonly string[]) => {
          if (file === "xdotool") {
            return "62914567\nREADME.md - Visual Studio Code\n";
          }
          if (file === "xprop" && args.includes("WM_CLASS")) {
            return 'WM_CLASS(STRING) = "code", "Code"\n';
          }
          return null;
        },
      );

      const linuxCapturer = createElectronScreenCapturer({
        desktopCapturer: { getSources: vi.fn(async () => []) },
        platform: "linux",
        execCommand: execWithXdotool,
      });

      expect(await linuxCapturer.getActiveWindow()).toEqual({
        windowId: "linux:62914567",
        appName: "Code",
        windowTitle: "README.md - Visual Studio Code",
      });

      const execXpropOnly = vi.fn(
        async (file: string, args: readonly string[]) => {
          if (file === "xdotool") return null;
          if (file === "xprop" && args.includes("_NET_ACTIVE_WINDOW")) {
            return "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x3c00007\n";
          }
          if (file === "xprop" && args.includes("0x3c00007")) {
            return [
              'WM_CLASS(STRING) = "Navigator", "Firefox"',
              '_NET_WM_NAME(UTF8_STRING) = "Mozilla Firefox (Private Browsing)"',
            ].join("\n");
          }
          return null;
        },
      );

      const xpropCapturer = createElectronScreenCapturer({
        desktopCapturer: { getSources: vi.fn(async () => []) },
        platform: "linux",
        execCommand: execXpropOnly,
      });

      expect(await xpropCapturer.getActiveWindow()).toEqual({
        windowId: "linux:0x3c00007",
        appName: "Firefox",
        windowTitle: "Mozilla Firefox (Private Browsing)",
        isPrivate: true,
      });
    });

    it("auto-flags private/incognito titles across probes and fallback sources", async () => {
      expect(isPrivateWindowTitle("New Tab - Incognito")).toBe(true);
      expect(isPrivateWindowTitle("DuckDuckGo [InPrivate]")).toBe(true);
      expect(isPrivateWindowTitle("Research - Private Browsing")).toBe(true);
      expect(isPrivateWindowTitle("Brave (Private)")).toBe(true);
      expect(isPrivateWindowTitle("private-repo.ts — VS Code")).toBe(false);

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources: vi.fn(async () => []) },
        platform: "linux",
        activeWindowProbe: async () => ({
          windowId: "custom:1",
          appName: "Google Chrome",
          windowTitle: "New Tab - Incognito",
        }),
      });

      expect(await capturer.getActiveWindow()).toEqual({
        windowId: "custom:1",
        appName: "Google Chrome",
        windowTitle: "New Tab - Incognito",
        isPrivate: true,
      });
    });
  });

  describe("source matching, JPEG/PNG encoding, and 8x8 BGRA luma grid", () => {
    it("computes exact ITU-R BT.601 luma from 8x8 BGRA bitmaps", () => {
      const bitmap = Buffer.alloc(64 * 4);
      // Pixel 0: pure red (B=0, G=0, R=255) -> round(0.299 * 255) = 76
      bitmap[0] = 0;
      bitmap[1] = 0;
      bitmap[2] = 255;
      bitmap[3] = 255;
      // Pixel 1: pure green (B=0, G=255, R=0) -> round(0.587 * 255) = 150
      bitmap[4] = 0;
      bitmap[5] = 255;
      bitmap[6] = 0;
      bitmap[7] = 255;
      // Pixel 2: pure blue (B=255, G=0, R=0) -> round(0.114 * 255) = 29
      bitmap[8] = 255;
      bitmap[9] = 0;
      bitmap[10] = 0;
      bitmap[11] = 255;
      // Pixel 3: pure white -> 255
      bitmap[12] = 255;
      bitmap[13] = 255;
      bitmap[14] = 255;
      bitmap[15] = 255;
      // Remaining pixels: black -> 0

      const grid = computeLumaGridFromBgraBitmap(bitmap);
      expect(grid).toHaveLength(64);
      expect(grid?.[0]).toBe(76);
      expect(grid?.[1]).toBe(150);
      expect(grid?.[2]).toBe(29);
      expect(grid?.[3]).toBe(255);
      expect(grid?.[4]).toBe(0);

      // Resamples cleanly when bitmap has a different pixel count (e.g. 16x16 HiDPI).
      const hiDpi = makeSolidBgraBitmap(255, 255, 255, 255, 256);
      const resampled = computeLumaGridFromBgraBitmap(hiDpi);
      expect(resampled).toHaveLength(64);
      expect(resampled?.every((v) => v === 255)).toBe(true);

      // Empty bitmap yields undefined.
      expect(computeLumaGridFromBgraBitmap(Buffer.alloc(0))).toBeUndefined();
    });

    it("matches best non-empty window source, skips empty thumbnails, and falls back to primary screen", () => {
      const targetWindow: ActiveWindowInfo = {
        windowId: "darwin:com.google.Chrome",
        appName: "Google Chrome",
        windowTitle: "Architecture Docs",
      };

      const matched = selectBestCaptureSource(
        [
          makeSource("window:1:0", "Architecture Docs - Google Chrome", {
            empty: true,
          }),
          makeSource("window:2:0", "Inbox - Google Chrome"),
          makeSource("window:3:0", "Architecture Docs — Google Chrome"),
          makeSource("screen:0:0", "Entire Screen"),
        ],
        targetWindow,
      );
      expect(matched?.matchedWindow).toBe(true);
      expect(matched?.source.id).toBe("window:3:0");

      const fallbackToScreen = selectBestCaptureSource(
        [
          makeSource("window:1:0", "Unrelated App"),
          makeSource("screen:0:0", "Entire Screen", { empty: true }),
          makeSource("screen:1:0", "Screen 2"),
        ],
        targetWindow,
      );
      expect(fallbackToScreen?.matchedWindow).toBe(false);
      expect(fallbackToScreen?.source.id).toBe("screen:1:0");

      const noneAvailable = selectBestCaptureSource(
        [
          makeSource("window:1:0", "Architecture Docs", { empty: true }),
          makeSource("screen:0:0", "Entire Screen", { empty: true }),
        ],
        targetWindow,
      );
      expect(noneAvailable).toBeNull();
    });

    it("captures JPEG by default with dimensions, timestamp, and 64-element lumaGrid", async () => {
      const nowMs = Date.parse("2026-12-02T18:00:00Z");
      const getSources = vi.fn(async (opts: DesktopCapturerSourcesOptions) => {
        expect(opts).toEqual({
          types: ["window", "screen"],
          thumbnailSize: { width: 1280, height: 720 },
          fetchWindowIcons: false,
        });
        return [
          makeSource("window:10:0", "index.ts — Visual Studio Code", {
            width: 1200,
            height: 700,
            jpegBytes: Buffer.from("encoded-jpeg-frame"),
            bitmap: makeSolidBgraBitmap(0, 255, 0),
          }),
          makeSource("screen:0:0", "Entire Screen"),
        ];
      });

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "darwin",
        screenAccessStatus: () => "granted",
        now: () => nowMs,
      });

      const frame = await capturer.captureActiveWindow({
        windowId: "darwin:com.microsoft.VSCode",
        appName: "Visual Studio Code",
        windowTitle: "index.ts — Visual Studio Code",
        bundleId: "com.microsoft.VSCode",
      });

      expect(frame).not.toBeNull();
      expect(frame?.mimeType).toBe("image/jpeg");
      expect(frame?.imageBytes).toEqual(Buffer.from("encoded-jpeg-frame"));
      expect(frame?.width).toBe(1200);
      expect(frame?.height).toBe(700);
      expect(frame?.capturedAtMs).toBe(nowMs);
      expect(frame?.lumaGrid).toHaveLength(64);
      expect(frame?.lumaGrid?.every((v) => v === 150)).toBe(true);
    });

    it("falls back to PNG encoding when toJPEG is unavailable or returns empty bytes", async () => {
      const capturerMissingJpeg = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => [
            makeSource("screen:0:0", "Entire Screen", {
              jpegBytes: null,
              pngBytes: Buffer.from("encoded-png-fallback"),
              width: 800,
              height: 600,
            }),
          ],
        },
        platform: "linux",
        now: () => 1_700_000_000_000,
      });

      const frameA = await capturerMissingJpeg.captureActiveWindow({
        windowId: "linux:1",
        appName: "Terminal",
        windowTitle: "bash",
      });
      expect(frameA?.mimeType).toBe("image/png");
      expect(frameA?.imageBytes).toEqual(Buffer.from("encoded-png-fallback"));
      expect(frameA?.width).toBe(800);
      expect(frameA?.height).toBe(600);

      const capturerEmptyJpeg = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => [
            makeSource("screen:0:0", "Entire Screen", {
              jpegBytes: Buffer.alloc(0),
              pngBytes: Buffer.from("png-after-empty-jpeg"),
            }),
          ],
        },
        platform: "linux",
      });

      const frameB = await capturerEmptyJpeg.captureActiveWindow({
        windowId: "linux:1",
        appName: "Terminal",
        windowTitle: "bash",
      });
      expect(frameB?.mimeType).toBe("image/png");
      expect(frameB?.imageBytes).toEqual(Buffer.from("png-after-empty-jpeg"));
    });

    it("handles capturer/encoder errors gracefully and preserves window title on screen fallback", async () => {
      const rejectingCapturer = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => {
            throw new Error("display disconnected");
          },
        },
        platform: "linux",
        activeWindowProbe: async () => {
          throw new Error("probe crash");
        },
      });
      expect(await rejectingCapturer.getActiveWindow()).toBeNull();
      expect(
        await rejectingCapturer.captureActiveWindow({
          windowId: "linux:1",
          appName: "Terminal",
          windowTitle: "zsh",
        }),
      ).toBeNull();

      const failingEncoders = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => [
            makeSource("screen:0:0", "Entire Screen", {
              jpegThrows: true,
              pngThrows: true,
            }),
          ],
        },
        platform: "linux",
      });
      expect(
        await failingEncoders.captureActiveWindow({
          windowId: "linux:1",
          appName: "Terminal",
          windowTitle: "zsh",
        }),
      ).toBeNull();

      const screenFallback = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => [
            makeSource("window:1:0", "Slack"),
            makeSource("screen:0:0", "Entire Screen", {
              jpegBytes: Buffer.from("screen-jpeg"),
              resizeThrows: true,
            }),
          ],
        },
        platform: "linux",
      });
      const fallbackFrame = await screenFallback.captureActiveWindow({
        windowId: "linux:99",
        appName: "Z",
        windowTitle: "A",
      });
      expect(fallbackFrame?.window).toEqual({
        windowId: "linux:99",
        appName: "Z",
        windowTitle: "A",
      });
      expect(fallbackFrame?.lumaGrid).toBeUndefined();
      expect(fallbackFrame?.imageBytes).toEqual(Buffer.from("screen-jpeg"));
    });
  });

  describe("CapturePipeline integration", () => {
    it("drives visual-delta gating from 8x8 BGRA lumaGrid and enforces privacy before/after capture", async () => {
      const dataDir = tempDirectory();
      let nowMs = Date.parse("2026-12-02T19:00:00Z");
      const store = new RecallStore({ dataDir, now: () => nowMs });
      store.updateConfig({
        enabled: true,
        minCaptureGapMs: 2_000,
        visualDeltaThreshold: 0.15,
        rawFrameRetentionHours: 24,
      });

      let currentWindow: ActiveWindowInfo = {
        windowId: "darwin:com.microsoft.VSCode",
        appName: "Visual Studio Code",
        windowTitle: "capture-pipeline.ts",
      };
      let currentBitmap = makeSolidBgraBitmap(40, 40, 40);
      let currentJpeg = Buffer.from("jpeg-1");
      let currentSources: DesktopCapturerSourceLike[] = [];

      const getSources = vi.fn(async (_opts: DesktopCapturerSourcesOptions) => {
        if (currentSources.length > 0) return currentSources;
        return [
          makeSource("window:1:0", "capture-pipeline.ts — Visual Studio Code", {
            jpegBytes: currentJpeg,
            bitmap: currentBitmap,
          }),
        ];
      });

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources },
        platform: "darwin",
        screenAccessStatus: () => "granted",
        activeWindowProbe: async () => currentWindow,
        now: () => nowMs,
      });

      const indexFrame = vi.fn(
        async (): Promise<ExtractedVisionMetadata> => ({
          app_name: "Visual Studio Code",
          window_title: "capture-pipeline.ts",
          summary: "Editing capture pipeline",
          extracted_text: "computePerceptualSignature",
          visual_tags: ["code"],
          dominant_colors: ["dark"],
          urls: [],
        }),
      );

      const pipeline = new CapturePipeline({
        capturer,
        indexer: { indexFrame },
        store,
        now: () => nowMs,
      });

      // 1) Initial frame captures on window_switch with JPEG + 8x8 lumaGrid.
      const first = await pipeline.evaluateOnce();
      expect(first.kind).toBe("captured");
      expect(indexFrame).toHaveBeenCalledTimes(1);

      // 2) Same window with minor luma shift (< 15%) is skipped even with different JPEG bytes.
      nowMs += 5_000;
      currentBitmap = makeSolidBgraBitmap(48, 48, 48);
      currentJpeg = Buffer.from("jpeg-2-minor-blink");
      const unchanged = await pipeline.evaluateOnce();
      expect(unchanged.kind).toBe("skipped_unchanged");
      expect(indexFrame).toHaveBeenCalledTimes(1);

      // 3) Same window with large luma shift (> 15%) triggers visual_delta capture.
      nowMs += 5_000;
      currentBitmap = makeSolidBgraBitmap(220, 220, 220);
      currentJpeg = Buffer.from("jpeg-3-major-change");
      const changed = await pipeline.evaluateOnce();
      expect(changed.kind).toBe("captured");
      if (changed.kind === "captured") {
        expect(changed.record.capture_reason).toBe("visual_delta");
      }
      expect(indexFrame).toHaveBeenCalledTimes(2);

      // 4) Switching to an Incognito window is blocked BEFORE desktopCapturer.getSources is called.
      const callsBeforeIncognito = getSources.mock.calls.length;
      nowMs += 5_000;
      currentWindow = {
        windowId: "darwin:com.google.Chrome",
        appName: "Google Chrome",
        windowTitle: "New Tab - Incognito",
      };
      const blockedIncognito = await pipeline.evaluateOnce();
      expect(blockedIncognito.kind).toBe("skipped_privacy");
      expect(getSources).toHaveBeenCalledTimes(callsBeforeIncognito);

      // 5) Empty OS title enriched from matched window source still triggers post-capture privacy block.
      nowMs += 5_000;
      currentWindow = {
        windowId: "darwin:com.google.Chrome",
        appName: "Google Chrome",
        windowTitle: "",
      };
      currentSources = [
        makeSource("window:55:0", "Chase Online Banking - Google Chrome", {
          jpegBytes: Buffer.from("bank-frame"),
          bitmap: makeSolidBgraBitmap(180, 180, 180),
        }),
      ];
      const blockedPost = await pipeline.evaluateOnce();
      expect(blockedPost.kind).toBe("skipped_privacy");
      expect(indexFrame).toHaveBeenCalledTimes(2);
    });
  });

  describe("security hardening", () => {
    it("isolates probe subprocess environment from host secrets and loader injections", () => {
      const env = buildMinimalProbeEnv("linux", {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/tester",
        DISPLAY: ":0",
        ANTHROPIC_API_KEY: "synthetic-placeholder-key",
        AWS_SECRET_ACCESS_KEY: "synthetic-aws-secret",
        DYLD_INSERT_LIBRARIES: "/tmp/hook.dylib",
        LD_PRELOAD: "/tmp/hook.so",
      });
      expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(env.DISPLAY).toBe(":0");
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
      expect(env.LD_PRELOAD).toBeUndefined();
    });

    it("rejects flag-like X11 window IDs from xdotool before calling xprop -id", async () => {
      const execCommand = vi.fn(
        async (file: string, args: readonly string[]) => {
          if (file === "xdotool") {
            return "-display\nTerminal\n";
          }
          if (file === "xprop" && args.includes("-id")) {
            throw new Error(
              `xprop -id must not be invoked with untrusted id: ${args.join(" ")}`,
            );
          }
          return null;
        },
      );

      const capturer = createElectronScreenCapturer({
        desktopCapturer: { getSources: vi.fn(async () => []) },
        platform: "linux",
        execCommand,
      });

      const active = await capturer.getActiveWindow();
      expect(active).toBeNull();
      expect(
        execCommand.mock.calls.some(
          ([file, args]) => file === "xprop" && args.includes("-id"),
        ),
      ).toBe(false);
    });

    it("fails closed on full-screen fallback when windowTitle is empty or any visible window is private", async () => {
      // 1) Visible Incognito window alongside non-matching active window blocks full-screen fallback.
      const splitScreenCapturer = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => [
            makeSource("window:1:0", "Bank Login - Incognito"),
            makeSource("screen:0:0", "Entire Screen"),
          ],
        },
        platform: "linux",
      });
      expect(
        await splitScreenCapturer.captureActiveWindow({
          windowId: "linux:42",
          appName: "Notes",
          windowTitle: "Scratchpad",
        }),
      ).toBeNull();

      // 2) Missing windowTitle with no matched window source blocks full-screen fallback.
      const emptyTitleCapturer = createElectronScreenCapturer({
        desktopCapturer: {
          getSources: async () => [makeSource("screen:0:0", "Entire Screen")],
        },
        platform: "linux",
      });
      expect(
        await emptyTitleCapturer.captureActiveWindow({
          windowId: "linux:43",
          appName: "UnknownApp",
          windowTitle: "",
        }),
      ).toBeNull();

      // 3) Visible password manager or sensitive banking/.env window alongside active
      //    window blocks full-screen fallback to prevent capturing side-by-side secrets.
      for (const sensitiveVisible of [
        "All Vaults — 1Password",
        "KeePassXC - Database.kdbx",
        "Chase Online Banking — Checking",
        "vim .env.production — zsh",
      ]) {
        const sensitiveFallback = createElectronScreenCapturer({
          desktopCapturer: {
            getSources: async () => [
              makeSource("window:9:0", sensitiveVisible),
              makeSource("screen:0:0", "Entire Screen"),
            ],
          },
          platform: "linux",
        });
        expect(
          await sensitiveFallback.captureActiveWindow({
            windowId: "linux:44",
            appName: "Notes",
            windowTitle: "Scratchpad",
          }),
          sensitiveVisible,
        ).toBeNull();
      }

      // 4) Windows PATH injection via tampered SystemRoot is ignored.
      const winEnv = buildMinimalProbeEnv("win32", {
        SystemRoot: "C:\\Windows;C:\\AttackerBin",
        TEMP: "C:\\Temp\r\nevil",
      });
      expect(winEnv.PATH).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows",
      );
      expect(winEnv.TEMP).toBeUndefined();
    });
  });

  describe("probeForegroundAppName", () => {
    it("resolves foreground application names across darwin, win32, and linux and fails safely on errors", async () => {
      expect(
        await probeForegroundAppName({
          platform: "darwin",
          execCommand: async () => "1Password\ncom.1password.1password\nVault",
        }),
      ).toBe("1Password");

      expect(
        await probeForegroundAppName({
          platform: "win32",
          execCommand: async () => "42\nKeePassXC\nVault - KeePassXC",
        }),
      ).toBe("KeePassXC");

      expect(
        await probeForegroundAppName({
          platform: "linux",
          execCommand: async (file) => {
            if (file === "xdotool") return "12345\nBitwarden";
            if (file === "xprop") {
              return 'WM_CLASS(STRING) = "bitwarden", "Bitwarden"';
            }
            return null;
          },
        }),
      ).toBe("Bitwarden");

      expect(
        await probeForegroundAppName({
          platform: "darwin",
          execCommand: async () => {
            throw new Error("osascript failed");
          },
        }),
      ).toBeUndefined();
    });
  });
});
