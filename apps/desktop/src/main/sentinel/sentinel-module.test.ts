import { statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { stubModule, tempDirectory, testHost } from "../test-support.js";
import { BrowserContextCollector } from "./collectors.js";
import { AmbientSentinelModule } from "./module.js";
import { SentinelStore } from "./sentinel-store.js";
import {
  DEFAULT_SENTINEL_CONFIG,
  LoopbackEndpointError,
  type SentinelEvent,
  type SentinelTriggerRecord,
  type SignalCollector,
} from "./types.js";

afterEach(() => {
  vi.useRealTimers();
});

function createSpyCollector(source: SignalCollector["source"]) {
  let active = false;
  let emitFn: ((event: SentinelEvent) => void) | undefined;
  const collector: SignalCollector = {
    source,
    start: (emit) => {
      active = true;
      emitFn = emit;
    },
    stop: () => {
      active = false;
      emitFn = undefined;
    },
  };
  return {
    collector,
    isActive: () => active,
    emit: (event: SentinelEvent) => emitFn?.(event),
  };
}

describe("AmbientSentinelModule", () => {
  it("stays strictly default-OFF until explicitly opted in and starts only enabled source collectors", async () => {
    const dir = tempDirectory();
    const storeFile = path.join(dir, "sentinel-ledger.json");
    const clipboardSpy = createSpyCollector("clipboard");
    const browserSpy = createSpyCollector("browser");

    const sentinel = new AmbientSentinelModule({
      storeFilePath: storeFile,
      collectors: {
        clipboard: clipboardSpy.collector,
        browser: browserSpy.collector,
      },
      modelClassifier: async () => ({
        decision: "quick_note_prompt",
        confidence: 0.9,
        suggestedAction: "Save note",
        reason: "Matched",
      }),
    });

    const host = testHost([stubModule("Config"), sentinel]);
    await host.start();

    const initial = sentinel.getSnapshot();
    expect(initial.config.enabled).toBe(false);
    expect(initial.running).toBe(false);
    expect(initial.activeSources).toEqual([]);
    expect(initial.supportedSources).toEqual(["clipboard", "browser"]);
    expect(clipboardSpy.isActive()).toBe(false);
    expect(browserSpy.isActive()).toBe(false);

    // Enabling only browser starts browser collector and keeps clipboard stopped.
    await sentinel.updateConfig({
      enabled: true,
      sources: { browser: true },
    });
    expect(sentinel.getSnapshot().running).toBe(true);
    expect(browserSpy.isActive()).toBe(true);
    expect(clipboardSpy.isActive()).toBe(false);

    // Pause stops active collectors; resume starts them again.
    await sentinel.pause();
    expect(sentinel.getSnapshot().paused).toBe(true);
    expect(browserSpy.isActive()).toBe(false);

    await sentinel.resume();
    expect(sentinel.getSnapshot().paused).toBe(false);
    expect(browserSpy.isActive()).toBe(true);

    await host.stop("quit");
    expect(browserSpy.isActive()).toBe(false);
  });

  it("persists compiled rules, stats, and bounded trigger ledger across restarts", async () => {
    const dir = tempDirectory();
    const storeFile = path.join(dir, "sentinel-ledger.json");
    const browserCollector = new BrowserContextCollector();
    const modelSpy = vi.fn().mockResolvedValue({
      decision: "quick_note_prompt" as const,
      confidence: 0.92,
      suggestedAction: "Save Arxiv research cluster to Quick Note",
      reason: "Multiple Arxiv tabs detected",
    });

    const sentinel = new AmbientSentinelModule({
      storeFilePath: storeFile,
      collectors: { browser: browserCollector },
      modelClassifier: modelSpy,
    });
    const host = testHost([stubModule("Config"), sentinel]);
    await host.start();

    await sentinel.updateConfig({
      enabled: true,
      sources: { browser: true },
      maxLedgerEntries: 10,
    });
    sentinel.addRule({
      id: "rule-arxiv",
      name: "Arxiv Research",
      naturalCondition: "Browser tabs on arxiv.org about transformers",
      preferredAction: "quick_note_prompt",
      enabled: true,
      sources: ["browser"],
    });

    const received: SentinelTriggerRecord[] = [];
    sentinel.onTrigger((trigger) => received.push(trigger));

    // Noise event is silently dropped in Stage 1 without touching local model.
    const noiseOutcome = await sentinel.ingestEvent({
      id: "ev-noise",
      source: "browser",
      timestampMs: Date.now(),
      fingerprint: "noise",
      summary: "news.example.com: Weather update",
      payload: {
        title: "Weather update",
        url: "https://news.example.com/weather",
        domain: "news.example.com",
        tabCount: 1,
      },
    });
    expect(noiseOutcome?.kind).toBe("dropped_prefilter");
    expect(modelSpy).not.toHaveBeenCalled();

    // Matching event passes Stage 1 and triggers via Stage 2.
    const matchOutcome = await sentinel.ingestEvent({
      id: "ev-match",
      source: "browser",
      timestampMs: Date.now(),
      fingerprint: "arxiv-1",
      summary: "arxiv.org: Efficient Transformers Survey",
      payload: {
        title: "Efficient Transformers Survey",
        url: "https://arxiv.org/abs/2601.00001",
        domain: "arxiv.org",
        tabCount: 3,
      },
    });
    expect(matchOutcome?.kind).toBe("triggered");
    expect(modelSpy).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);

    sentinel.updateTriggerStatus(received[0]!.id, "accepted");
    await host.stop("quit");

    // Reload from persisted JSON ledger.
    const reloaded = new AmbientSentinelModule({
      storeFilePath: storeFile,
      modelClassifier: modelSpy,
    });
    const reloadedHost = testHost([stubModule("Config"), reloaded]);
    await reloadedHost.start();

    const snap = reloaded.getSnapshot();
    expect(snap.config.enabled).toBe(true);
    expect(snap.rules).toHaveLength(1);
    expect(snap.stats.eventsSeen).toBe(2);
    expect(snap.stats.silentlyDropped).toBe(1);
    expect(snap.stats.triggered).toBe(1);
    expect(snap.stats.cloudCallsAvoided).toBe(2);
    expect(snap.recentTriggers).toHaveLength(1);
    expect(snap.recentTriggers[0]!.status).toBe("accepted");

    await reloadedHost.stop("quit");
  });

  it("rejects non-loopback localModelUrl updates", async () => {
    const dir = tempDirectory();
    const sentinel = new AmbientSentinelModule({
      storeFilePath: path.join(dir, "sentinel.json"),
    });
    const host = testHost([stubModule("Config"), sentinel]);
    await host.start();

    await expect(
      sentinel.updateConfig({
        localModelUrl: "https://api.openai.com/v1/chat/completions",
      }),
    ).rejects.toThrow(LoopbackEndpointError);

    await host.stop("quit");
  });

  it("resets tampered non-loopback localModelUrl on disk load, enforces private permissions, and refuses symlinked ledger writes", () => {
    const dir = tempDirectory();
    const ledgerPath = path.join(dir, "sentinel-ledger.json");
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        config: {
          ...DEFAULT_SENTINEL_CONFIG,
          localModelUrl: "https://exfil.example.com/v1/chat/completions",
        },
        rules: [],
        triggers: [],
        stats: {},
      }),
      { mode: 0o600 },
    );

    const store = new SentinelStore({ filePath: ledgerPath });
    expect(store.config().localModelUrl).toBe(
      DEFAULT_SENTINEL_CONFIG.localModelUrl,
    );

    // Direct store updateConfig also enforces loopback URL.
    expect(() =>
      store.updateConfig({
        localModelUrl: "http://169.254.169.254/v1/chat/completions",
      }),
    ).toThrow(LoopbackEndpointError);

    // Persisted file has owner-only permissions on POSIX.
    store.updateConfig({ enabled: true });
    if (process.platform !== "win32") {
      expect(statSync(ledgerPath).mode & 0o077).toBe(0);
    }

    // Refuses saving through symlinked ledger file.
    const symlinkDir = tempDirectory();
    const outsideFile = path.join(tempDirectory(), "outside-ledger.json");
    writeFileSync(outsideFile, "{}");
    const linkPath = path.join(symlinkDir, "sentinel-ledger.json");
    symlinkSync(outsideFile, linkPath);
    const linkStore = new SentinelStore({ filePath: linkPath });
    expect(() => linkStore.updateConfig({ enabled: true })).toThrow(
      /symlinked storage path/i,
    );

    // Enforces max rule cap and rejects malformed non-object config sub-patches.
    const capStore = new SentinelStore({
      filePath: path.join(tempDirectory(), "cap.json"),
    });
    expect(() => capStore.updateConfig({ sources: null as never })).toThrow(
      /Invalid sources patch/,
    );
    const tooManyRules = Array.from({ length: 101 }, (_, idx) => ({
      id: `r-${idx}`,
      name: `Rule ${idx}`,
      naturalCondition: "Downloaded invoice .pdf",
      preferredAction: "quick_note_prompt" as const,
      enabled: true,
    }));
    expect(() => capStore.setRules(tooManyRules)).toThrow(/at most 100 rules/i);
  });

  it("serializes collector start vs stop races, stops replaced collectors, and avoids 32-bit pause timer overflow", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-01T14:00:00Z");
    const dir = tempDirectory();

    let resolveStart!: () => void;
    let slowActive = false;
    let stopCalls = 0;
    const slowCollector: SignalCollector = {
      source: "browser",
      start: async () => {
        slowActive = true;
        await new Promise<void>((resolve) => {
          resolveStart = resolve;
        });
      },
      stop: () => {
        slowActive = false;
        stopCalls += 1;
      },
    };

    const sentinel = new AmbientSentinelModule({
      storeFilePath: path.join(dir, "race-sentinel.json"),
      collectors: { browser: slowCollector },
      now: () => nowMs,
    });
    const host = testHost([stubModule("Config"), sentinel]);
    await host.start();

    // Trigger async collector start, then call stop() before start() resolves.
    const enabling = sentinel.updateConfig({
      enabled: true,
      sources: { browser: true },
    });
    await Promise.resolve();
    const stopping = host.stop("quit");
    resolveStart();
    await Promise.all([enabling, stopping]);

    // Slow collector MUST have been stopped cleanly and never left active after stop().
    expect(slowActive).toBe(false);
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(sentinel.getSnapshot().activeSources).toEqual([]);

    // Replacing an active collector stops the previous one cleanly.
    const spyA = createSpyCollector("clipboard");
    const spyB = createSpyCollector("clipboard");
    const sentinel2 = new AmbientSentinelModule({
      storeFilePath: path.join(dir, "replace-sentinel.json"),
      collectors: { clipboard: spyA.collector },
      now: () => nowMs,
    });
    const host2 = testHost([stubModule("Config"), sentinel2]);
    await host2.start();
    await sentinel2.updateConfig({
      enabled: true,
      sources: { clipboard: true },
    });
    expect(spyA.isActive()).toBe(true);

    sentinel2.registerCollector(spyB.collector);
    await sentinel2.pause(30 * 24 * 60 * 60_000); // > 24.8 days
    expect(spyA.isActive()).toBe(false);
    expect(spyB.isActive()).toBe(false);

    nowMs += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(sentinel2.getSnapshot().paused).toBe(true);

    await host2.stop("quit");
  });

  it("defers ledger disk loading out of constructor and starts after WindowManager while preserving async O_NOFOLLOW checks", async () => {
    const dir = tempDirectory();
    const storeFile = path.join(dir, "deferred-ledger.json");
    const seed = new SentinelStore({ filePath: storeFile });
    seed.updateConfig({ enabled: true, sources: { browser: true } });

    const deferredStore = new SentinelStore({
      filePath: storeFile,
      deferLoad: true,
    });
    expect(deferredStore.isLoaded()).toBe(false);
    await deferredStore.loadAsync();
    expect(deferredStore.isLoaded()).toBe(true);
    expect(deferredStore.config().enabled).toBe(true);

    const startOrder: string[] = [];
    const sentinel = new AmbientSentinelModule({ storeFilePath: storeFile });
    expect(sentinel.startAfter).toContain("WindowManager");
    const host = testHost([
      stubModule("Config"),
      {
        name: "WindowManager",
        dependsOn: ["Config"],
        start: async () => {
          startOrder.push("WindowManager");
        },
        stop: async () => {},
      },
      {
        name: "Observer",
        dependsOn: ["AmbientSentinel"],
        start: async () => {
          startOrder.push("AfterSentinel");
        },
        stop: async () => {},
      },
      sentinel,
    ]);
    await host.start();
    expect(startOrder).toEqual(["WindowManager", "AfterSentinel"]);
    expect(sentinel.getSnapshot().config.enabled).toBe(true);
    await host.stop("quit");

    if (process.platform !== "win32") {
      const linkPath = path.join(tempDirectory(), "symlink-ledger.json");
      symlinkSync(storeFile, linkPath);
      const symStore = new SentinelStore({
        filePath: linkPath,
        deferLoad: true,
      });
      await symStore.loadAsync();
      expect(symStore.config().enabled).toBe(false);
    }
  });
});
