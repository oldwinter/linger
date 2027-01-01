// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync("public/index.html", "utf8");
const styles = readFileSync("public/styles.css", "utf8");
const script = readFileSync("public/app.js", "utf8");

interface MountOptions {
  latestPayload?: Record<string, unknown>;
  latestResponse?: () => Promise<Response>;
  scriptResponse?: (url: string) => Promise<Response>;
  clipboardWriteText?: (text: string) => Promise<void>;
  audioContextCtor?: unknown;
  search?: string;
}

function mountHomepage(opts: MountOptions = {}) {
  if (opts.search !== undefined) {
    window.history.replaceState({}, "", opts.search || "/");
  } else {
    window.history.replaceState({}, "", "/");
  }
  document.documentElement.innerHTML = html;

  const prevAudio = (window as unknown as Record<string, unknown>).AudioContext;
  const prevWebkitAudio = (window as unknown as Record<string, unknown>)
    .webkitAudioContext;

  if ("audioContextCtor" in opts) {
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: opts.audioContextCtor,
    });
    Object.defineProperty(window, "webkitAudioContext", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  } else {
    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(window, "webkitAudioContext", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  }

  const nav: {
    platform: string;
    language: string;
    clipboard?: { writeText: (text: string) => Promise<void> };
  } = { platform: "MacIntel", language: "en-US" };
  if (opts.clipboardWriteText) {
    nav.clipboard = { writeText: opts.clipboardWriteText };
  }

  runInNewContext(script, {
    window,
    document,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    navigator: nav,
    fetch: (url: string) => {
      if (url === "/latest.json") {
        if (opts.latestResponse) return opts.latestResponse();
        return Promise.resolve(Response.json(opts.latestPayload ?? {}));
      }
      if (opts.scriptResponse) return opts.scriptResponse(url);
      return Promise.resolve(new Response("ok"));
    },
  });

  return {
    restore() {
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        writable: true,
        value: prevAudio,
      });
      Object.defineProperty(window, "webkitAudioContext", {
        configurable: true,
        writable: true,
        value: prevWebkitAudio,
      });
    },
  };
}

describe("homepage cinematic fusion interactions", () => {
  it("switches Lake, Dunes, and Valley backdrops via pills and prev/next controls", () => {
    const mounted = mountHomepage();
    try {
      const hero = document.getElementById("overview")!;
      const lakeBtn = document.querySelector<HTMLButtonElement>(
        '[data-scene-btn="lake"]',
      )!;
      const dunesBtn = document.querySelector<HTMLButtonElement>(
        '[data-scene-btn="dunes"]',
      )!;
      const valleyBtn = document.querySelector<HTMLButtonElement>(
        '[data-scene-btn="valley"]',
      )!;
      const lakeImg = document.querySelector('[data-scene-img="lake"]')!;
      const dunesImg = document.querySelector('[data-scene-img="dunes"]')!;
      const valleyImg = document.querySelector('[data-scene-img="valley"]')!;
      const counter = document.getElementById("scene-counter-current")!;

      expect(hero.getAttribute("data-scene-index")).toBe("0");
      expect(lakeBtn.getAttribute("aria-pressed")).toBe("true");
      expect(lakeImg.classList.contains("is-active")).toBe(true);
      expect(counter.textContent).toBe("01");

      dunesBtn.click();
      expect(hero.getAttribute("data-scene-index")).toBe("1");
      expect(dunesBtn.getAttribute("aria-pressed")).toBe("true");
      expect(lakeBtn.getAttribute("aria-pressed")).toBe("false");
      expect(dunesImg.classList.contains("is-active")).toBe(true);
      expect(lakeImg.classList.contains("is-active")).toBe(false);
      expect(counter.textContent).toBe("02");

      valleyBtn.click();
      expect(hero.getAttribute("data-scene-index")).toBe("2");
      expect(valleyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(valleyImg.classList.contains("is-active")).toBe(true);
      expect(counter.textContent).toBe("03");

      // Next wraps from Valley (03) back to Lake (01).
      document.getElementById("scene-next")!.click();
      expect(hero.getAttribute("data-scene-index")).toBe("0");
      expect(lakeBtn.getAttribute("aria-pressed")).toBe("true");
      expect(counter.textContent).toBe("01");

      // Prev wraps from Lake (01) to Valley (03).
      document.getElementById("scene-prev")!.click();
      expect(hero.getAttribute("data-scene-index")).toBe("2");
      expect(valleyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(counter.textContent).toBe("03");
    } finally {
      mounted.restore();
    }
  });

  it("keeps ambient sound muted by default and toggles safely without AudioContext", () => {
    const mounted = mountHomepage({ audioContextCtor: undefined });
    try {
      const btn = document.getElementById("ambient-sound-btn")!;
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(() => btn.click()).not.toThrow();
      expect(btn.getAttribute("aria-pressed")).toBe("false");
    } finally {
      mounted.restore();
    }
  });

  it("creates Web Audio graph lazily on click, toggles cleanly, and stops on visibility hide", () => {
    const resume = vi.fn(() => Promise.resolve());
    const suspend = vi.fn(() => Promise.resolve());
    let createdCount = 0;

    class MockAudioContext {
      currentTime = 0;
      destination = {};
      constructor() {
        createdCount += 1;
      }
      createGain() {
        return {
          gain: {
            value: 0,
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
          },
          connect: vi.fn(),
        };
      }
      createOscillator() {
        return {
          frequency: { value: 0 },
          connect: vi.fn(),
          start: vi.fn(),
        };
      }
      resume = resume;
      suspend = suspend;
    }

    const mounted = mountHomepage({ audioContextCtor: MockAudioContext });
    try {
      const btn = document.getElementById("ambient-sound-btn")!;
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(createdCount).toBe(0);

      // Turn on: creates AudioContext lazily and resumes.
      btn.click();
      expect(createdCount).toBe(1);
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      expect(resume).toHaveBeenCalledTimes(1);

      // Turn off: suspends cleanly.
      btn.click();
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(suspend).toHaveBeenCalledTimes(1);

      // Turn back on (reuses existing context), then hide document.
      btn.click();
      expect(createdCount).toBe(1);
      expect(btn.getAttribute("aria-pressed")).toBe("true");

      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(suspend).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: false,
      });
      mounted.restore();
    }
  });

  it("switches all 3 Room collaboration demo steps via click and keyboard arrows", () => {
    const mounted = mountHomepage();
    try {
      const section = document.getElementById("room-demo")!;
      const stepBtns = Array.from(
        document.querySelectorAll<HTMLButtonElement>("[data-room-step]"),
      );
      const panel0 = document.getElementById("room-scene-0")!;
      const panel1 = document.getElementById("room-scene-1")!;
      const panel2 = document.getElementById("room-scene-2")!;

      expect(stepBtns).toHaveLength(3);
      expect(panel0.hidden).toBe(false);
      expect(panel1.hidden).toBe(true);
      expect(panel2.hidden).toBe(true);
      expect(
        panel0.querySelector('img[src="/assets/research.svg"]'),
      ).toBeTruthy();
      expect(
        panel0.querySelector('img[src="/assets/writer.svg"]'),
      ).toBeTruthy();

      // Click step 2 (Memory).
      stepBtns[1]!.click();
      expect(section.getAttribute("data-room-index")).toBe("1");
      expect(stepBtns[1]!.getAttribute("aria-pressed")).toBe("true");
      expect(panel0.hidden).toBe(true);
      expect(panel1.hidden).toBe(false);
      expect(panel2.hidden).toBe(true);

      // Click step 3 (Mobile approval).
      stepBtns[2]!.click();
      expect(section.getAttribute("data-room-index")).toBe("2");
      expect(stepBtns[2]!.getAttribute("aria-pressed")).toBe("true");
      expect(panel2.hidden).toBe(false);
      expect(panel2.querySelector(".room-attachment")).toBeTruthy();

      // ArrowRight wraps from step 2 back to step 0.
      stepBtns[2]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      expect(section.getAttribute("data-room-index")).toBe("0");
      expect(panel0.hidden).toBe(false);
      expect(panel2.hidden).toBe(true);
    } finally {
      mounted.restore();
    }
  });

  it("updates Hero, scenes, sound label, Room demo, installer, and FAQ across EN <-> ZH", () => {
    const mounted = mountHomepage();
    try {
      const zhBtn = document.querySelector<HTMLButtonElement>(
        '[data-lang-btn="zh"]',
      )!;
      const enBtn = document.querySelector<HTMLButtonElement>(
        '[data-lang-btn="en"]',
      )!;

      expect(document.documentElement.getAttribute("lang")).toBe("en");
      expect(
        document.querySelector('[data-i18n="heroHeadline"]')!.textContent,
      ).toContain("private AI team");

      zhBtn.click();
      expect(document.documentElement.getAttribute("lang")).toBe("zh-CN");
      expect(
        document.querySelector('[data-i18n="heroHeadline"]')!.textContent,
      ).toBe(
        "\u4f4f\u5728\u4f60\u7535\u8111\u91cc\u7684\u79c1\u4eba AI \u56e2\u961f\u3002",
      );
      expect(
        document.querySelector('[data-i18n="sceneLake"]')!.textContent,
      ).toBe("\u84dd\u8c03\u6e56\u7554");
      expect(document.getElementById("ambient-sound-label")!.textContent).toBe(
        "\u73af\u5883\u97f3",
      );
      expect(document.getElementById("room-demo-title")!.textContent).toBe(
        "\u4ece\u4e00\u53e5\u8bdd\uff0c\n\u5230\u4e00\u9875\u7b80\u62a5\u3002",
      );
      expect(document.getElementById("downloads-title")!.textContent).toBe(
        "\u83b7\u53d6 LingerX",
      );
      expect(document.getElementById("faq-title")!.textContent).toBe(
        "\u5e38\u89c1\u95ee\u9898",
      );

      enBtn.click();
      expect(document.documentElement.getAttribute("lang")).toBe("en");
      expect(document.getElementById("ambient-sound-label")!.textContent).toBe(
        "Ambient sound",
      );
      expect(document.getElementById("faq-title")!.textContent).toBe(
        "Frequently asked questions",
      );
    } finally {
      mounted.restore();
    }
  });

  it("hydrates live /latest.json release metadata with zero hardcoded prototype version", async () => {
    const mounted = mountHomepage({
      latestPayload: {
        version: "0.18.0",
        tag: "v0.18.0",
        release_url: "https://github.com/oldwinter/linger/releases/tag/v0.18.0",
        public_key_sha256: "f".repeat(64),
        macos_aarch64_url: "https://example.invalid/mac.tar.gz",
        macos_aarch64_size: 367001600,
        direct_macos_dmg_url: "https://example.invalid/mac.dmg",
        direct_macos_dmg_size: 382730240,
        direct_windows_setup_url: "https://example.invalid/win.exe",
        direct_windows_setup_size: 440401920,
        windows_x86_64_url: "https://example.invalid/win.zip",
        windows_x86_64_size: 551550976,
        linux_x86_64_url: "https://example.invalid/linux.tar.gz",
        linux_x86_64_size: 322961408,
        direct_android_apk_url: "https://example.invalid/android.apk",
        direct_android_apk_size: 67108864,
      },
    });
    try {
      await vi.waitFor(() => {
        expect(
          document.getElementById("release-pill-version")!.textContent,
        ).toBe("v0.18.0");
      });
      expect(document.getElementById("primary-download-ver")!.textContent).toBe(
        "v0.18.0",
      );
      expect(document.getElementById("matrix-version")!.textContent).toBe(
        "v0.18.0",
      );
      expect(
        document
          .getElementById("hero-release-notes-link")!
          .getAttribute("href"),
      ).toBe("https://github.com/oldwinter/linger/releases/tag/v0.18.0");
      expect(document.getElementById("ledger-key-fp")!.textContent).toBe(
        "f".repeat(64),
      );
      expect(document.getElementById("meta-macos-dmg")!.textContent).toContain(
        "v0.18.0",
      );

      // Confirm hardcoded legacy prototype version never appears in DOM or source.
      const legacyPrototypeVersion = ["0", "4", "2"].join(".");
      expect(document.body.textContent).not.toContain(legacyPrototypeVersion);
      expect(html).not.toContain(legacyPrototypeVersion);
      expect(styles).not.toContain(legacyPrototypeVersion);
      expect(script).not.toContain(legacyPrototypeVersion);

      // Resolved concrete version stays intact across EN <-> ZH switches.
      document
        .querySelector<HTMLButtonElement>('[data-lang-btn="zh"]')!
        .click();
      expect(document.getElementById("release-pill-version")!.textContent).toBe(
        "v0.18.0",
      );
      expect(document.getElementById("primary-download-ver")!.textContent).toBe(
        "v0.18.0",
      );
      expect(document.getElementById("matrix-version")!.textContent).toBe(
        "v0.18.0",
      );
    } finally {
      mounted.restore();
    }
  });

  it("binds LINGERX_DRY_RUN=1 to sh in the ledger and syncs with the OS tab", () => {
    const normalizedHtml = html.replace(/\s+/g, " ");
    expect(normalizedHtml).toContain(
      "curl -fsSL https://lingerx.oldwinter.top/install.sh | LINGERX_DRY_RUN=1 sh",
    );
    expect(normalizedHtml).not.toContain("LINGERX_DRY_RUN=1 curl");

    const mounted = mountHomepage();
    try {
      const dryRunEl = document.getElementById("ledger-dry-run-cmd")!;
      expect(dryRunEl.textContent).toBe(
        "curl -fsSL https://lingerx.oldwinter.top/install.sh | LINGERX_DRY_RUN=1 sh",
      );
      expect(dryRunEl.textContent).not.toContain("LINGERX_DRY_RUN=1 curl");

      document.getElementById("tab-windows")!.click();
      expect(dryRunEl.textContent).toBe(
        "$env:LINGERX_DRY_RUN='1'; irm https://lingerx.oldwinter.top/install.ps1 | iex",
      );

      document.getElementById("tab-unix")!.click();
      expect(dryRunEl.textContent).toBe(
        "curl -fsSL https://lingerx.oldwinter.top/install.sh | LINGERX_DRY_RUN=1 sh",
      );
    } finally {
      mounted.restore();
    }
  });

  it("preserves horizontal container padding on mobile .hero-body at max-width 720px", () => {
    const mobileMatch = styles.match(
      /@media\s*\(\s*max-width:\s*720px\s*\)\s*\{([\s\S]*?)\n\}/,
    );
    expect(mobileMatch).toBeTruthy();
    const mobileBlock = mobileMatch![1]!;
    expect(mobileBlock).toMatch(/\.container\s*\{[^}]*padding:\s*0\s+18px\s*;/);
    const heroBodyMatch = mobileBlock.match(/\.hero-body\s*\{([^}]*)\}/);
    expect(heroBodyMatch).toBeTruthy();
    const heroBodyRule = heroBodyMatch![1]!;
    expect(heroBodyRule).toMatch(/padding-block:\s*14px\s+20px\s*;/);
    expect(heroBodyRule).not.toMatch(/(?:^|[\s;])padding\s*:/);
  });

  it.each([
    [
      "HTTP 500",
      () =>
        Promise.resolve(
          new Response("server error", {
            status: 500,
          }),
        ),
    ],
    ["network rejection", () => Promise.reject(new Error("offline"))],
  ])(
    "retains localized Latest fallback without throwing when /latest.json fails (%s)",
    async (_label, latestResponse) => {
      const mounted = mountHomepage({ latestResponse });
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(
          document.getElementById("release-pill-version")!.textContent,
        ).toBe("Latest");
        expect(
          document.getElementById("primary-download-ver")!.textContent,
        ).toBe("Latest");
        expect(document.getElementById("matrix-version")!.textContent).toBe(
          "Latest",
        );

        document
          .querySelector<HTMLButtonElement>('[data-lang-btn="zh"]')!
          .click();
        expect(
          document.getElementById("release-pill-version")!.textContent,
        ).toBe("\u6700\u65b0\u7248");
        expect(
          document.getElementById("primary-download-ver")!.textContent,
        ).toBe("\u6700\u65b0\u7248");
        expect(document.getElementById("matrix-version")!.textContent).toBe(
          "\u6700\u65b0\u7248",
        );

        document
          .querySelector<HTMLButtonElement>('[data-lang-btn="en"]')!
          .click();
        expect(
          document.getElementById("release-pill-version")!.textContent,
        ).toBe("Latest");
      } finally {
        mounted.restore();
      }
    },
  );

  it("syncs copy button aria-label across copy, language switch, timer reset, and OS tab switch", async () => {
    vi.useFakeTimers();
    const mounted = mountHomepage({
      clipboardWriteText: () => Promise.resolve(),
    });
    try {
      const btn = document.getElementById("copy-cmd-btn")!;
      const label = document.getElementById("copy-cmd-label")!;
      expect(btn.getAttribute("aria-label")).toBe("Copy install command");
      expect(label.getAttribute("aria-live")).toBe("polite");

      btn.click();
      await Promise.resolve();
      expect(btn.classList.contains("is-copied")).toBe(true);
      expect(label.textContent).toBe("Copied");
      expect(btn.getAttribute("aria-label")).toBe("Copied");

      // Switching language while copied keeps copied aria-label in ZH.
      document
        .querySelector<HTMLButtonElement>('[data-lang-btn="zh"]')!
        .click();
      expect(label.textContent).toBe("\u5df2\u590d\u5236");
      expect(btn.getAttribute("aria-label")).toBe("\u5df2\u590d\u5236");

      // After 2s timeout, resets to localized idle label + aria-label.
      vi.advanceTimersByTime(2000);
      expect(btn.classList.contains("is-copied")).toBe(false);
      expect(label.textContent).toBe("\u590d\u5236");
      expect(btn.getAttribute("aria-label")).toBe(
        "\u590d\u5236\u5b89\u88c5\u547d\u4ee4",
      );

      // Copy again in EN, then switch OS tab before timeout expires.
      document
        .querySelector<HTMLButtonElement>('[data-lang-btn="en"]')!
        .click();
      btn.click();
      await Promise.resolve();
      expect(btn.getAttribute("aria-label")).toBe("Copied");

      document.getElementById("tab-windows")!.click();
      expect(btn.classList.contains("is-copied")).toBe(false);
      expect(label.textContent).toBe("Copy");
      expect(btn.getAttribute("aria-label")).toBe("Copy install command");

      // Advancing timer after tab switch keeps idle state cleanly.
      vi.advanceTimersByTime(2500);
      expect(btn.getAttribute("aria-label")).toBe("Copy install command");
    } finally {
      vi.useRealTimers();
      mounted.restore();
    }
  });

  it("uses .copy-fallback CSS class without inline style mutations for strict CSP", () => {
    expect(styles).toMatch(
      /\.copy-fallback\s*\{[^}]*position:\s*fixed;[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/,
    );
    expect(script).not.toMatch(/\.style\./);

    const mounted = mountHomepage();
    const seenClasses: string[] = [];
    const seenInlineStyles: string[] = [];
    const execCopy = vi.fn(() => {
      const area = document.querySelector("textarea");
      if (area) {
        seenClasses.push(area.className);
        seenInlineStyles.push(area.getAttribute("style") ?? "");
      }
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCopy,
    });
    try {
      document.getElementById("copy-cmd-btn")!.click();
      expect(execCopy).toHaveBeenCalledWith("copy");
      expect(seenClasses).toEqual(["copy-fallback"]);
      expect(seenInlineStyles).toEqual([""]);
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      Reflect.deleteProperty(document, "execCommand");
      mounted.restore();
    }
  });

  it("localizes ledger, preview drawer, showcase alts, region aria-labels, benchmark PASS badges, and ZH copy", async () => {
    let resolveScript!: (res: Response) => void;
    const mounted = mountHomepage({
      scriptResponse: (url) => {
        if (url === "/install.sh") {
          return new Promise<Response>((resolve) => {
            resolveScript = resolve;
          });
        }
        return Promise.resolve(new Response("boom", { status: 500 }));
      },
    });
    try {
      const zhBtn = document.querySelector<HTMLButtonElement>(
        '[data-lang-btn="zh"]',
      )!;
      const enBtn = document.querySelector<HTMLButtonElement>(
        '[data-lang-btn="en"]',
      )!;
      zhBtn.click();

      // Ledger headings and fail-closed badge.
      expect(
        document.querySelector('[data-i18n="ledgerTitle"]')!.textContent,
      ).toBe("Ed25519 \u53d1\u5e03\u7b7e\u540d\u6821\u9a8c");
      expect(
        document.querySelector('[data-i18n="ledgerFailClosed"]')!.textContent,
      ).toBe("\u6821\u9a8c\u5931\u8d25\u5373\u4e2d\u6b62");

      // Initial preview loading text before opening drawer.
      const codeEl = document.getElementById("script-preview-code")!;
      expect(codeEl.textContent).toBe("\u52a0\u8f7d\u4e2d...");

      // Open drawer in loading state and verify EN <-> ZH re-render without refetching.
      document.getElementById("preview-script-btn")!.click();
      expect(codeEl.textContent).toBe(
        "\u6b63\u5728\u52a0\u8f7d /install.sh ...",
      );
      enBtn.click();
      expect(codeEl.textContent).toBe("Loading /install.sh ...");
      zhBtn.click();
      expect(codeEl.textContent).toBe(
        "\u6b63\u5728\u52a0\u8f7d /install.sh ...",
      );

      // Loaded script stays preserved across language switches.
      resolveScript(new Response("#!/bin/sh\necho ok\n"));
      await vi.waitFor(() => {
        expect(codeEl.textContent).toBe("#!/bin/sh\necho ok\n");
      });
      enBtn.click();
      expect(codeEl.textContent).toBe("#!/bin/sh\necho ok\n");
      zhBtn.click();
      expect(codeEl.textContent).toBe("#!/bin/sh\necho ok\n");

      // Switch to Windows tab whose mock returns HTTP 500 -> localized error re-renders on language switch.
      document.getElementById("tab-windows")!.click();
      await vi.waitFor(() => {
        expect(codeEl.textContent).toBe(
          "\u65e0\u6cd5\u5728\u9875\u9762\u5185\u9884\u89c8\uff0c\u8bf7\u76f4\u63a5\u6253\u5f00 /install.ps1\u3002",
        );
      });
      enBtn.click();
      expect(codeEl.textContent).toBe(
        "Unable to preview inline. Open /install.ps1 directly.",
      );
      zhBtn.click();
      expect(codeEl.textContent).toBe(
        "\u65e0\u6cd5\u5728\u9875\u9762\u5185\u9884\u89c8\uff0c\u8bf7\u76f4\u63a5\u6253\u5f00 /install.ps1\u3002",
      );

      // All 5 showcase views update localized alt on view click and language switch.
      const showcaseKeys = ["agents", "autopilot", "wiki", "computer", "voice"];
      const showcaseImg = document.getElementById("showcase-img")!;
      for (const key of showcaseKeys) {
        document
          .querySelector<HTMLButtonElement>(`[data-showcase="${key}"]`)!
          .click();
        const zhAlt = showcaseImg.getAttribute("alt") ?? "";
        expect(zhAlt).toMatch(/[\u4e00-\u9fff]/);
        enBtn.click();
        const enAlt = showcaseImg.getAttribute("alt") ?? "";
        expect(enAlt).not.toBe(zhAlt);
        expect(enAlt).not.toMatch(/[\u4e00-\u9fff]/);
        zhBtn.click();
        expect(showcaseImg.getAttribute("alt")).toBe(zhAlt);
      }

      // Showcase & benchmark aria-labels localize cleanly in ZH.
      expect(
        document.querySelector(".showcase-section")!.getAttribute("aria-label"),
      ).toBe("\u4ea7\u54c1\u754c\u9762\u5c55\u793a");
      expect(
        document.querySelector(".showcase-tabs")!.getAttribute("aria-label"),
      ).toBe("\u4ea7\u54c1\u89c6\u56fe\u5207\u6362");
      expect(
        document.querySelector(".bench-switch")!.getAttribute("aria-label"),
      ).toBe("\u57fa\u51c6\u6d4b\u8bd5\u89c6\u56fe");
      expect(document.querySelector(".brand")!.getAttribute("aria-label")).toBe(
        "LingerX \u9996\u9875",
      );
      expect(
        document.querySelector(".github-pill")!.getAttribute("aria-label"),
      ).toBe("LingerX GitHub \u4ed3\u5e93");

      // Benchmark PASS / 5/5 PASS badges localize in ZH.
      const passBadges = Array.from(
        document.querySelectorAll("#bench-panel-qwen4 .town-badge"),
      ).map((el) => el.textContent!.trim());
      expect(passBadges).toEqual([
        "\u901a\u8fc7",
        "5/5 \u901a\u8fc7",
        "\u901a\u8fc7",
        "5/5 \u901a\u8fc7",
      ]);

      // Polished ZH copy: room heading + zero jargon ("ganpao" replaced with zero-write preview).
      expect(
        document.querySelector('[data-i18n="roomStep1Title"]')!.textContent,
      ).toBe("\u5728\u540c\u4e00\u4e2a\u623f\u95f4\u91cc\u5206\u5de5");
      expect(
        document.querySelector('[data-i18n="trust3Title"]')!.textContent,
      ).toContain("\u96f6\u5199\u5165\u9884\u89c8");
      expect(
        document.querySelector('[data-i18n="ledgerDryRun"]')!.textContent,
      ).toContain("\u96f6\u5199\u5165\u9884\u89c8");
      expect(document.body.textContent).not.toContain("\u5e72\u8dd1");
      expect(document.body.textContent).not.toContain(
        "Room \u91cc\u5206\u5de5",
      );
    } finally {
      mounted.restore();
    }
  });

  it("supports expanding and collapsing native FAQ accordion items", () => {
    const mounted = mountHomepage();
    try {
      const items = Array.from(
        document.querySelectorAll<HTMLDetailsElement>("#faq details.faq-item"),
      );
      expect(items.length).toBeGreaterThanOrEqual(4);
      for (const item of items) {
        expect(item.open).toBe(false);
        item.open = true;
        expect(item.open).toBe(true);
        expect(item.querySelector(".faq-answer")!.textContent!.trim()).not.toBe(
          "",
        );
        item.open = false;
        expect(item.open).toBe(false);
      }
    } finally {
      mounted.restore();
    }
  });
});
