import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDefaultDesktopSentinelCollectors,
  ElectronClipboardCollector,
  hasConcealedClipboardFormat,
  toElectronOsClipboardFormat,
  type ElectronClipboardLike,
} from "./desktop-collectors.js";
import { AmbientSentinelModule } from "./module.js";
import type { SentinelEvent } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "linger-sentinel-desktop-collectors-"),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("hasConcealedClipboardFormat", () => {
  it("flags macOS NSPasteboard concealed and transient formats via Electron osclipboard syntax", async () => {
    const concealed: ElectronClipboardLike = {
      readText: async () => "secret",
      has: async (fmt) =>
        fmt === toElectronOsClipboardFormat("org.nspasteboard.ConcealedType"),
    };
    expect(await hasConcealedClipboardFormat(concealed)).toBe(true);

    const transient: ElectronClipboardLike = {
      readText: async () => "otp-123456",
      has: async (fmt) =>
        fmt === toElectronOsClipboardFormat("org.nspasteboard.TransientType"),
    };
    expect(await hasConcealedClipboardFormat(transient)).toBe(true);

    const plain: ElectronClipboardLike = {
      readText: async () => "hello world",
      has: async () => false,
    };
    expect(await hasConcealedClipboardFormat(plain)).toBe(false);
  });

  it("fails closed when clipboard.has rejects", async () => {
    const broken: ElectronClipboardLike = {
      readText: async () => "secret",
      has: async () => {
        throw new Error("pasteboard unavailable");
      },
    };
    expect(await hasConcealedClipboardFormat(broken)).toBe(true);
  });
});

describe("ElectronClipboardCollector and createDefaultDesktopSentinelCollectors", () => {
  it("never calls readText when clipboard holds a concealed password-manager item", async () => {
    const readText = vi.fn(async () => "super-secret-password");
    const collector = new ElectronClipboardCollector({
      clipboard: {
        readText,
        has: async (fmt) =>
          fmt === toElectronOsClipboardFormat("org.nspasteboard.ConcealedType"),
      },
      pollIntervalMs: 60_000,
      debounceMs: 0,
    });
    const events: SentinelEvent[] = [];
    collector.start((ev) => events.push(ev));
    try {
      await collector.pollOnce();
      expect(readText).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    } finally {
      collector.stop();
    }
  });

  it("seeds initial clipboard text silently and emits only on subsequent changes", async () => {
    let current = "pre-existing text";
    const collector = new ElectronClipboardCollector({
      clipboard: {
        readText: async () => current,
        has: async () => false,
      },
      pollIntervalMs: 60_000,
      debounceMs: 0,
    });
    const events: SentinelEvent[] = [];
    collector.start((ev) => events.push(ev));
    try {
      // Wait for initial seed cycle kicked off by start().
      await collector.pollOnce();
      expect(events).toEqual([]);

      current = "Meeting moved to Thursday 15:00";
      await collector.pollOnce();
      expect(events).toHaveLength(1);
      expect(events[0]?.source).toBe("clipboard");
      expect(events[0]?.summary).toContain("Meeting moved to Thursday 15:00");
    } finally {
      collector.stop();
    }
  });

  it("omits downloads collector when resolveDownloadsDir throws or returns a relative path", () => {
    const throwing = createDefaultDesktopSentinelCollectors({
      resolveDownloadsDir: () => {
        throw new Error("downloads dir unavailable");
      },
    });
    expect(throwing.downloads).toBeUndefined();

    const relative = createDefaultDesktopSentinelCollectors({
      resolveDownloadsDir: () => "relative/downloads",
    });
    expect(relative.downloads).toBeUndefined();
  });

  it("wires clipboard and downloads collectors that stay completely idle while AmbientSentinel is default-OFF", async () => {
    const dir = await makeTempDir();
    const downloadsDir = path.join(dir, "downloads");
    const readText = vi.fn(async () => "initial clipboard text");

    const collectors = createDefaultDesktopSentinelCollectors({
      clipboard: {
        readText,
        has: async () => false,
      },
      resolveDownloadsDir: () => downloadsDir,
      clipboardPollIntervalMs: 60_000,
      clipboardDebounceMs: 0,
    });
    expect(collectors.clipboard).toBeDefined();
    expect(collectors.downloads).toBeDefined();

    const sentinel = new AmbientSentinelModule({
      storeFilePath: path.join(dir, "ledger.json"),
      collectors,
    });
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    await sentinel.start({
      log,
      signal: new AbortController().signal,
      get: () => {
        throw new Error("unused");
      },
    } as unknown as Parameters<AmbientSentinelModule["start"]>[0]);

    try {
      // Strictly default-OFF: zero clipboard reads before explicit user opt-in.
      expect(sentinel.getSnapshot().config.enabled).toBe(false);
      expect(readText).not.toHaveBeenCalled();

      // Opt-in starts the clipboard collector and triggers its initial seed read.
      await sentinel.updateConfig({
        enabled: true,
        sources: { clipboard: true },
      });
      await (collectors.clipboard as ElectronClipboardCollector).pollOnce();
      expect(readText).toHaveBeenCalledTimes(1);
    } finally {
      await sentinel.stop("quit");
    }
  });
});
