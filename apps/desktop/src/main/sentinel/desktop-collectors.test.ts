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

  it("flags Windows and Linux password-manager clipboard formats", async () => {
    const crossPlatformMarkers = [
      "ExcludeClipboardContentFromMonitorProcessing",
      "CanIncludeInClipboardHistory",
      "Clipboard Viewer Ignore",
      "x-kde-passwordManagerHint",
    ] as const;

    for (const marker of crossPlatformMarkers) {
      const readText = vi.fn(async () => "vault-secret-value");
      const clipboard: ElectronClipboardLike = {
        readText,
        has: async (fmt) => fmt === toElectronOsClipboardFormat(marker),
      };
      expect(await hasConcealedClipboardFormat(clipboard)).toBe(true);

      const collector = new ElectronClipboardCollector({
        clipboard,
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
    }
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

  it("wires readActiveApp so password-manager copies are dropped and normal copies include sourceApp", async () => {
    let currentText = "initial text";
    let currentApp = "Notes";
    const readActiveApp = vi.fn(async () => currentApp);

    const collectors = createDefaultDesktopSentinelCollectors({
      clipboard: {
        readText: async () => currentText,
        has: async () => false,
      },
      readActiveApp,
      clipboardPollIntervalMs: 60_000,
      clipboardDebounceMs: 0,
    });
    const collector = collectors.clipboard as ElectronClipboardCollector;
    const events: SentinelEvent[] = [];
    collector.start((ev) => events.push(ev));
    try {
      // Seed should not probe active app.
      await collector.pollOnce();
      expect(events).toEqual([]);
      expect(readActiveApp).not.toHaveBeenCalled();

      // Unchanged idle poll should not probe active app either.
      await collector.pollOnce();
      expect(readActiveApp).not.toHaveBeenCalled();

      // Copy from a password manager without concealed format must be dropped.
      currentApp = "1Password";
      currentText = "plain-looking-passphrase-from-vault";
      await collector.pollOnce();
      expect(readActiveApp).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);

      // Switching away while the same secret remains on clipboard must not emit it.
      currentApp = "Notes";
      await collector.pollOnce();
      expect(events).toEqual([]);

      // Copy from KeePassXC on Linux/Windows is also dropped.
      currentApp = "KeePassXC";
      currentText = "another-vault-item";
      await collector.pollOnce();
      expect(events).toEqual([]);

      // Copy from a regular application emits with sourceApp populated.
      currentApp = "VS Code";
      currentText = "Release checklist updated";
      await collector.pollOnce();
      expect(events).toHaveLength(1);
      expect(events[0]?.source).toBe("clipboard");
      expect(events[0]?.summary).toContain("Copied from VS Code");
      if (events[0]?.source === "clipboard") {
        expect(events[0].payload.sourceApp).toBe("VS Code");
      }
    } finally {
      collector.stop();
    }
  });

  it("does not reuse a stale in-flight promise across rapid stop() -> start() and captures early post-restart copies", async () => {
    let currentText = "pre-existing text";
    let releaseFirstHas!: () => void;
    let firstHasBlocked = false;
    let hasCalls = 0;

    const collector = new ElectronClipboardCollector({
      clipboard: {
        readText: async () => currentText,
        has: async () => {
          hasCalls += 1;
          if (!firstHasBlocked) {
            firstHasBlocked = true;
            await new Promise<void>((resolve) => {
              releaseFirstHas = resolve;
            });
          }
          return false;
        },
      },
      pollIntervalMs: 60_000,
      debounceMs: 0,
    });

    const events1: SentinelEvent[] = [];
    const events2: SentinelEvent[] = [];

    // First start blocks inside clipboard.has() for generation 1.
    collector.start((ev) => events1.push(ev));
    expect(firstHasBlocked).toBe(true);

    // Rapidly stop and restart before generation 1's clipboard.has() resolves.
    collector.stop();
    collector.start((ev) => events2.push(ev));

    try {
      // Generation 2 must run its own seed sample immediately rather than waiting
      // on generation 1's stale promise.
      await collector.pollOnce();
      expect(events1).toEqual([]);
      expect(events2).toEqual([]);

      // User copies text right after restart -> must emit, NOT be swallowed as initial seed.
      currentText = "Urgent post-restart copy";
      await collector.pollOnce();
      expect(events2).toHaveLength(1);
      expect(events2[0]?.source).toBe("clipboard");
      expect(events2[0]?.summary).toContain("Urgent post-restart copy");

      // Resolving the stale generation 1 promise afterwards must not emit or corrupt generation 2.
      releaseFirstHas();
      await Promise.resolve();
      await Promise.resolve();
      expect(events1).toEqual([]);
      expect(hasCalls).toBeGreaterThanOrEqual(3);

      currentText = "Follow-up copy after stale resolution";
      await collector.pollOnce();
      expect(events2).toHaveLength(2);
      expect(events2[1]?.summary).toContain(
        "Follow-up copy after stale resolution",
      );
    } finally {
      collector.stop();
    }
  });
});
