import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HerdrCoreTerminal } from "../herdr-core/types.js";
import { tempDirectory } from "../test-support.js";
import {
  BrowserContextCollector,
  classifyDownloadCategory,
  ClipboardWatcher,
  DownloadsWatcher,
  sanitizeBrowserUrl,
  TerminalErrorCollector,
} from "./collectors.js";
import type { SentinelEvent } from "./types.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("sentinel collectors", () => {
  it("ClipboardWatcher debounces diffs and skips empty, huge, concealed, secret, and password-manager copies", () => {
    vi.useFakeTimers();
    let text = "Initial clipboard before opt-in";
    let activeApp = "Notes";
    let concealed = false;

    const watcher = new ClipboardWatcher({
      reader: {
        readText: () => text,
        readActiveApp: () => activeApp,
        hasConcealedFormat: () => concealed,
      },
      debounceMs: 300,
      pollIntervalMs: 1_000,
      maxTextLength: 500,
    });

    const events: SentinelEvent[] = [];
    watcher.start((event) => events.push(event));

    // Pre-existing clipboard text does not emit.
    watcher.pollOnce();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);

    // Concealed pasteboard data is skipped.
    concealed = true;
    text = "Top secret concealed token";
    watcher.pollOnce();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);
    concealed = false;

    // Password manager copy is skipped.
    activeApp = "1Password";
    text = "copied from password vault";
    watcher.pollOnce();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);

    // High-entropy API key is skipped even from a regular app.
    activeApp = "Terminal";
    text = "sk-proj_1234567890abcdefghij123456";
    watcher.pollOnce();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);

    // Oversized text is skipped.
    text = "x".repeat(600);
    watcher.pollOnce();
    vi.advanceTimersByTime(500);
    expect(events).toHaveLength(0);

    // Rapid edits debounce into the latest legitimate text.
    activeApp = "Safari";
    text = "Draft quote first";
    watcher.pollOnce();
    vi.advanceTimersByTime(100);
    text = "Meeting action item: finalize Q4 architecture doc by Friday";
    watcher.pollOnce();
    vi.advanceTimersByTime(350);

    expect(events).toHaveLength(1);
    expect(events[0]!.source).toBe("clipboard");
    if (events[0]!.source === "clipboard") {
      expect(events[0]!.payload.sourceApp).toBe("Safari");
      expect(events[0]!.payload.text).toContain("finalize Q4 architecture doc");
    }

    watcher.stop();
  });

  it("DownloadsWatcher detects new invoices/papers/archives and ignores partial downloads", () => {
    const dir = tempDirectory();
    writeFileSync(path.join(dir, "preexisting.pdf"), "%PDF-1.7 old");

    const watcher = new DownloadsWatcher({
      directory: dir,
      debounceMs: 50,
    });
    const events: SentinelEvent[] = [];
    watcher.start((event) => events.push(event));

    // Partial browser downloads and hidden files are ignored.
    writeFileSync(path.join(dir, "report.pdf.crdownload"), "partial");
    writeFileSync(path.join(dir, ".DS_Store"), "hidden");
    watcher.scanOnce();
    expect(events).toHaveLength(0);

    // New invoice CSV includes bounded snippet; new paper PDF is categorized.
    writeFileSync(
      path.join(dir, "stripe-invoice-nov.csv"),
      "date,amount\n2026-11-01,199.00\n",
    );
    writeFileSync(
      path.join(dir, "arxiv-paper-2612.pdf"),
      "%PDF-1.7 binary content",
    );
    watcher.scanOnce();

    expect(events).toHaveLength(2);
    const categories = events.map((ev) =>
      ev.source === "downloads" ? ev.payload.category : null,
    );
    expect(categories).toEqual(expect.arrayContaining(["invoice", "paper"]));

    const csvEvent = events.find(
      (ev) => ev.source === "downloads" && ev.payload.extension === ".csv",
    );
    expect(
      csvEvent?.source === "downloads" && csvEvent.payload.snippet,
    ).toContain("2026-11-01,199.00");

    expect(classifyDownloadCategory("bundle.tar.gz", ".gz")).toBe("archive");
    watcher.stop();
  });

  it("TerminalErrorCollector emits on herdr-core error states and deduplicates repeated polls", async () => {
    const terminals: HerdrCoreTerminal[] = [
      {
        address: "t1",
        name: "builder",
        state: "live",
        cwd: "/workspace/linger",
        argv: ["pnpm", "build"],
        labels: {},
        cols: 120,
        rows: 36,
        created_ms: 1_000,
        turn: 2,
        status: { state: "working", msg: "Building packages" },
        status_ms: 1_500,
      },
      {
        address: "t2",
        name: "test-runner",
        state: "finished",
        cwd: "/workspace/linger",
        argv: ["pnpm", "test"],
        labels: {},
        cols: 120,
        rows: 36,
        created_ms: 1_000,
        exit_code: 1,
        turn: 4,
        status: { state: "error", msg: "3 unit tests failed" },
        status_ms: 2_000,
      },
    ];

    const collector = new TerminalErrorCollector({
      provider: {
        listTerminals: async () => terminals,
      },
      pollIntervalMs: 60_000,
    });
    const events: SentinelEvent[] = [];
    collector.start((event) => events.push(event));

    await collector.pollOnce();
    await collector.pollOnce();

    expect(events).toHaveLength(1);
    expect(events[0]!.source).toBe("terminal");
    if (events[0]!.source === "terminal") {
      expect(events[0]!.payload.address).toBe("t2");
      expect(events[0]!.payload.exitCode).toBe(1);
      expect(events[0]!.payload.message).toBe("3 unit tests failed");
    }

    collector.stop();
  });

  it("BrowserContextCollector strips sensitive query parameters and drops incognito events", () => {
    const clean = sanitizeBrowserUrl(
      "https://docs.example.org/guide?page=2&access_token=secret123&api_key=xyz",
    );
    expect(clean?.domain).toBe("docs.example.org");
    expect(clean?.sanitizedUrl).toBe("https://docs.example.org/guide?page=2");

    const collector = new BrowserContextCollector();
    const events: SentinelEvent[] = [];
    collector.start((event) => events.push(event));

    expect(
      collector.pushContext({
        title: "Private Window - Banking",
        url: "https://bank.example.com",
        incognito: true,
      }),
    ).toBe(false);

    expect(
      collector.pushContext({
        title: "Attention Is All You Need",
        url: "https://arxiv.org/abs/1706.03762?session=abc",
        tabCount: 4,
        clusterLabel: "research",
      }),
    ).toBe(true);

    expect(events).toHaveLength(1);
    if (events[0]!.source === "browser") {
      expect(events[0]!.payload.domain).toBe("arxiv.org");
      expect(events[0]!.payload.url).toBe("https://arxiv.org/abs/1706.03762");
      expect(events[0]!.payload.tabCount).toBe(4);
    }

    collector.stop();
  });
});
