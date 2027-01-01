// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const html = readFileSync("public/index.html", "utf8");
const styles = readFileSync("public/styles.css", "utf8");
const script = readFileSync("public/app.js", "utf8");

interface MountOptions {
  latestPayload?: Record<string, unknown>;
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

  runInNewContext(script, {
    window,
    document,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    navigator: { platform: "MacIntel", language: "en-US" },
    fetch: (url: string) => {
      if (url === "/latest.json") {
        return Promise.resolve(Response.json(opts.latestPayload ?? {}));
      }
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
