import { symlinkSync, writeFileSync } from "node:fs";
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

  it("blocks symlinks and secret snippets in DownloadsWatcher, normalized/JWT/PEM secrets in ClipboardWatcher, and CJK private browser titles", () => {
    // 1. DownloadsWatcher ignores symlinks pointing outside the downloads directory
    //    and redacts secret-bearing text snippets.
    const downloadsDir = tempDirectory();
    const outsideDir = tempDirectory();
    const outsideSecretFile = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideSecretFile, "TOP_SECRET_OUTSIDE_CONTENT");

    const dlWatcher = new DownloadsWatcher({
      directory: downloadsDir,
      debounceMs: 50,
    });
    const dlEvents: SentinelEvent[] = [];
    dlWatcher.start((event) => dlEvents.push(event));

    symlinkSync(outsideSecretFile, path.join(downloadsDir, "evil-invoice.txt"));
    const pemHeader = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    writeFileSync(
      path.join(downloadsDir, "config-notes.txt"),
      `${pemHeader}\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8=\n`,
    );
    dlWatcher.scanOnce();
    dlWatcher.stop();

    // Symlink MUST NOT emit any event.
    expect(
      dlEvents.some(
        (ev) =>
          ev.source === "downloads" &&
          ev.payload.fileName === "evil-invoice.txt",
      ),
    ).toBe(false);
    // Secret-bearing regular text file may emit metadata, but snippet MUST be withheld.
    const cfgEvent = dlEvents.find(
      (ev) =>
        ev.source === "downloads" && ev.payload.fileName === "config-notes.txt",
    );
    expect(cfgEvent?.source).toBe("downloads");
    if (cfgEvent?.source === "downloads") {
      expect(cfgEvent.payload.snippet).toBeUndefined();
    }

    // 2. ClipboardWatcher blocks NFKC/CJK password managers, JWTs, and embedded multiline PEM keys.
    vi.useFakeTimers();
    let clipText = "initial";
    let clipApp = "Notes";
    const clipWatcher = new ClipboardWatcher({
      reader: {
        readText: () => clipText,
        readActiveApp: () => clipApp,
        hasConcealedFormat: () => false,
      },
      debounceMs: 100,
      pollIntervalMs: 500,
    });
    const clipEvents: SentinelEvent[] = [];
    clipWatcher.start((event) => clipEvents.push(event));

    // Obfuscated and localized password managers (fullwidth, zh-Hans Keychain Access & Passwords).
    for (const pmApp of [
      "１Ｐａｓｓｗｏｒｄ",
      "\u94a5\u5319\u4e32\u8bbf\u95ee",
      "\u5bc6\u7801",
    ]) {
      clipApp = pmApp;
      clipText = `vault entry from ${pmApp}`;
      clipWatcher.pollOnce();
      vi.advanceTimersByTime(200);
    }

    // Synthetic JWT & embedded multiline PEM key from regular app.
    clipApp = "Terminal";
    clipText =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.syntheticSignaturePayload1234567890";
    clipWatcher.pollOnce();
    vi.advanceTimersByTime(200);

    clipText = `exported key:\n${pemHeader}\nabcdefgh12345678\n`;
    clipWatcher.pollOnce();
    vi.advanceTimersByTime(200);

    expect(clipEvents).toHaveLength(0);
    clipWatcher.stop();
    vi.useRealTimers();

    // 3. BrowserContextCollector drops CJK and obfuscated private window titles.
    const browserCollector = new BrowserContextCollector();
    const browserEvents: SentinelEvent[] = [];
    browserCollector.start((event) => browserEvents.push(event));

    for (const title of [
      "\u65b0\u6807\u7b7e\u9875 - \u65e0\u75d5\u6d4f\u89c8", // zh-Hans: New Tab - Incognito
      "Docs - In\u200bcognito",
      "Research [Private]",
      "Tor Browser - Start",
    ]) {
      expect(
        browserCollector.pushContext({
          title,
          url: "https://example.org/private",
        }),
        title,
      ).toBe(false);
    }
    expect(browserEvents).toHaveLength(0);
    browserCollector.stop();
  });

  it("redacts terminal secrets, strips OAuth fragment tokens, blocks embedded Bearer/URI/JWT clipboard secrets, and ignores symlinked watch dirs", () => {
    // 1. Browser URL fragment secrets are stripped.
    const cleanFrag = sanitizeBrowserUrl(
      "https://app.example.org/callback#access_token=frag_secret_123&token_type=bearer",
    );
    expect(cleanFrag?.sanitizedUrl).toBe("https://app.example.org/callback");

    // 2. TerminalErrorCollector redacts CLI secret flags and Bearer tokens before emitting.
    const termCollector = new TerminalErrorCollector();
    const termEvents: SentinelEvent[] = [];
    termCollector.start((ev) => termEvents.push(ev));
    termCollector.handleTerminalUpdate({
      address: "t-sec",
      name: "deploy",
      state: "finished",
      cwd: "/workspace/linger",
      argv: [
        "curl",
        "--api-key",
        "term_cli_secret_777",
        "https://api.example.com",
      ],
      labels: {},
      cols: 120,
      rows: 36,
      created_ms: 1_000,
      exit_code: 1,
      status: {
        state: "error",
        msg: "HTTP 401 Authorization: Bearer term_bearer_secret_888",
      },
      status_ms: 2_000,
    });
    termCollector.stop();
    expect(termEvents).toHaveLength(1);
    const serializedTerm = JSON.stringify(termEvents[0]);
    expect(serializedTerm).not.toContain("term_cli_secret_777");
    expect(serializedTerm).not.toContain("term_bearer_secret_888");

    // 3. ClipboardWatcher blocks embedded Bearer tokens, URI credentials, embedded JWTs, and PKCS8 PEM keys.
    vi.useFakeTimers();
    let clipText = "seed";
    const clipWatcher = new ClipboardWatcher({
      reader: {
        readText: () => clipText,
        readActiveApp: () => "Terminal",
        hasConcealedFormat: () => false,
      },
      debounceMs: 50,
    });
    const clipEvents: SentinelEvent[] = [];
    clipWatcher.start((ev) => clipEvents.push(ev));
    const pkcs8Header = ["-----BEGIN ", "PKCS8 PRIVATE KEY-----"].join("");
    const embeddedJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJ1c2VyLTEifQ",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");
    for (const secretText of [
      "Authorization: Bearer clip_bearer_secret_1234",
      "postgres://admin:clip_db_pass_999@127.0.0.1:5432/app",
      `token is ${embeddedJwt}`,
      `${pkcs8Header}\nMIIBVQIBADANBgkqhkiG9w0=`,
    ]) {
      clipText = secretText;
      clipWatcher.pollOnce();
      vi.advanceTimersByTime(100);
    }
    expect(clipEvents).toHaveLength(0);
    clipWatcher.stop();
    vi.useRealTimers();

    // 4. DownloadsWatcher refuses a symlinked watch directory cleanly.
    if (process.platform !== "win32") {
      const realDir = tempDirectory();
      const linkParent = tempDirectory();
      const symlinkDir = path.join(linkParent, "linked-downloads");
      symlinkSync(realDir, symlinkDir);
      const dlEvents: SentinelEvent[] = [];
      const watcher = new DownloadsWatcher({ directory: symlinkDir });
      watcher.start((ev) => dlEvents.push(ev));
      writeFileSync(path.join(realDir, "invoice-2026.pdf"), "%PDF-1.7 test");
      watcher.scanOnce();
      watcher.stop();
      expect(dlEvents).toHaveLength(0);
    }
  });
});
