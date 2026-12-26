import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import zhStoryCatalog from "@/i18n/locales/lingerx/wrapped-story.zh-CN.json";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  buildSampleWrappedSummary,
  normalizeWrappedSummary,
  type WrappedSummary,
} from "../wrapped-model";
import { WrappedLingerxPage } from "../wrapped-page";
import {
  parseWrappedStyleParam,
  readWrappedPrefs,
  writeWrappedPrefs,
} from "../wrapped-storage";
import { deriveStoryViewModel, shortModelDisplayName } from "./story-model";
import {
  buildHorizonShareCard,
  exportHorizonShareCard,
  type HorizonShareCopy,
} from "./story-share-card";
import { wrappedLingerxStoryMessages } from "./wrapped-story.messages";

function LocationProbe() {
  const loc = useLocation();
  return (
    <div data-testid="location-probe">
      {loc.pathname}
      {loc.search}
    </div>
  );
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (idx: number) => [...store.keys()][idx] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  };
}

function makeShareCopy(): HorizonShareCopy {
  return {
    locale: "en",
    brandName: "LingerX",
    wrappedBadge: "Wrapped 2026",
    sampleWatermark: "SAMPLE PREVIEW",
    mainModelLabel: "My main model",
    topAgentLabel: "My lead assistant",
    mainModelSub: "for 148 days",
    familyNames: {
      local: "Local",
      claude: "Claude",
      openai: "OpenAI",
      gemini: "Gemini",
      other: "Other",
    },
    agentsUnit: "active assistants",
    localBadge: "74% local",
    secondaryTopValue: "36",
    secondaryTopUnit: "assistant hours in a day",
    busiestHourLabel: "my busiest hour",
    messagesUnit: "messages",
    threadOrStreakValue: "462",
    threadOrStreakUnit: "messages in one thread",
    activeDaysUnit: "active days",
    topAgentDisplayName: "Another Me",
    redactedTitle: "Private Workspace",
  };
}

describe("Horizon Story model, storage & share card", () => {
  it("parses style URL params and persists style preference in wrapped-storage", () => {
    expect(parseWrappedStyleParam("theater")).toBe("theater");
    expect(parseWrappedStyleParam("1")).toBe("theater");
    expect(parseWrappedStyleParam("horizon")).toBe("horizon");
    expect(parseWrappedStyleParam("story")).toBe("horizon");
    expect(parseWrappedStyleParam("2")).toBe("horizon");
    expect(parseWrappedStyleParam("unknown")).toBeNull();

    const mem = createMemoryStorage();
    expect(readWrappedPrefs(mem).style).toBe("theater");
    writeWrappedPrefs(
      { privacyBlur: true, muted: false, style: "horizon" },
      mem,
    );
    expect(readWrappedPrefs(mem)).toEqual({
      privacyBlur: true,
      muted: false,
      style: "horizon",
    });

    expect(shortModelDisplayName("omlx/qwen3-32b-4bit")).toBe("Qwen3 32B");
    expect(shortModelDisplayName("mlx/gemma-3-27b")).toBe("Gemma 3 27B");
    expect(shortModelDisplayName("claude-sonnet-4")).toBe("Claude Sonnet 4");
    expect(shortModelDisplayName("claude-opus-4-6")).toBe("Claude Opus 4.6");
    expect(shortModelDisplayName("gpt-5.3-codex")).toBe("GPT-5.3 Codex");
    expect(shortModelDisplayName("gemini-2.5-pro")).toBe("Gemini 2.5 Pro");
  });

  it("derives all slides for rich payloads and degrades safely for sparse or legacy payloads without story field", () => {
    const rich = buildSampleWrappedSummary(2026, "year");
    const vmRich = deriveStoryViewModel(rich);
    expect(vmRich.slides).toContain("start");
    expect(vmRich.slides).toContain("families");
    expect(vmRich.slides).toContain("mainModel");
    expect(vmRich.slides).toContain("volume");
    expect(vmRich.slides).toContain("hardware");
    expect(vmRich.slides).toContain("crewFlow");
    expect(vmRich.slides).toContain("hours");
    expect(vmRich.slides).toContain("pace");
    expect(vmRich.slides).toContain("ratioDots");
    expect(vmRich.slides).toContain("nightWatch");
    expect(vmRich.slides).toContain("longestThread");
    expect(vmRich.slides).toContain("workday");
    expect(vmRich.slides).toContain("title");
    expect(vmRich.slides.at(-1)).toBe("finale");

    // Simulate an older server payload that omits `story` completely
    const legacy = normalizeWrappedSummary(
      { ...rich, story: undefined },
      2026,
      "year",
    );
    const vmLegacy = deriveStoryViewModel(legacy);
    expect(vmLegacy.slides).toContain("start");
    expect(vmLegacy.slides).toContain("mainModel");
    expect(vmLegacy.slides).toContain("hours");
    expect(vmLegacy.slides).toContain("longestThread");
    expect(vmLegacy.slides).toContain("title");
    expect(vmLegacy.slides.at(-1)).toBe("finale");

    // Empty workspace renders cleanly without NaN or broken slides
    const empty = normalizeWrappedSummary(undefined, 2026, "year");
    const vmEmpty = deriveStoryViewModel(empty);
    expect(vmEmpty.slides).toEqual(["finale"]);
  });

  it("builds Dark/Light Landscape & Portrait share card scenes with privacy masking and sample badge", async () => {
    const rich = buildSampleWrappedSummary(2026, "year");
    const vm = deriveStoryViewModel(rich);
    const copy = makeShareCopy();

    const landLight = buildHorizonShareCard(vm, "land", "light", copy, {
      privacy: false,
      isSamplePreview: false,
    });
    expect(landLight.W).toBe(1600);
    expect(landLight.H).toBe(900);
    expect(landLight.prims[0]).toMatchObject({ k: "rect", fill: "#F4F2EC" });

    const portDarkPrivacy = buildHorizonShareCard(vm, "port", "dark", copy, {
      privacy: true,
      isSamplePreview: true,
    });
    expect(portDarkPrivacy.W).toBe(900);
    expect(portDarkPrivacy.H).toBe(1548);
    expect(portDarkPrivacy.prims[0]).toMatchObject({
      k: "rect",
      fill: "#07080B",
    });
    const texts = portDarkPrivacy.prims
      .filter((p) => p.k === "text")
      .map((p) => p.s);
    expect(texts).toContain("Private Workspace");
    expect(texts.some((t) => t.includes("SAMPLE PREVIEW"))).toBe(true);
    expect(texts).not.toContain("Qwen3 32B");
    expect(texts).not.toContain("qwen3-32b");

    // Export PNG path with mocked 2D context
    const mockCtx = {
      fillStyle: "",
      font: "",
      textAlign: "left",
      textBaseline: "alphabetic",
      scale: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 80 })),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      mockCtx,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) =>
      cb(new Blob(["png"], { type: "image/png" })),
    );

    const blob = await exportHorizonShareCard(vm, "land", "light", copy, {
      privacy: false,
      isSamplePreview: false,
    });
    expect(blob.type).toBe("image/png");
    vi.restoreAllMocks();
  });

  it("contains zero developer jargon or third-party branding in EN and zh-CN story copy", () => {
    const forbidden = /\b(?:t3\s*code|worktree|git\b|daemon|commit|repo)\b/iu;
    for (const [key, msg] of Object.entries(wrappedLingerxStoryMessages)) {
      const text = typeof msg.source === "string" ? msg.source : "";
      expect(text, `EN key ${key} leaked forbidden term`).not.toMatch(
        forbidden,
      );
    }
    for (const [key, value] of Object.entries(
      zhStoryCatalog.wrappedLingerxStory,
    )) {
      expect(value, `zh-CN key ${key} leaked forbidden term`).not.toMatch(
        forbidden,
      );
    }
  });
});

describe("WrappedLingerxPage dual-style switching & Horizon Story playback", () => {
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      value: createMemoryStorage(),
    });
  });

  afterEach(async () => {
    await setLanguage("en");
    vi.restoreAllMocks();
  });

  function renderPage(initialEntry: string, summary?: WrappedSummary) {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/wrapped",
      () => summary ?? buildSampleWrappedSummary(2026, "year"),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route
                element={
                  <>
                    <WrappedLingerxPage />
                    <LocationProbe />
                  </>
                }
                path="/t/:tenantId/wrapped"
              />
              <Route element={<LocationProbe />} path="/t/:tenantId/rooms" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
  }

  it("switches smoothly between Style 1 Theater and Style 2 Horizon, persisting choice and URL query", async () => {
    renderPage("/t/ten_1/wrapped");
    const page = await screen.findByTestId("wrapped-lingerx-page");
    expect(page).toHaveAttribute("data-style", "theater");

    // Switch to Style 2 on Intro
    fireEvent.click(screen.getByTestId("wrapped-style-horizon"));
    expect(await screen.findByTestId("wrapped-story-cover")).toBeVisible();
    expect(screen.getByTestId("wrapped-lingerx-page")).toHaveAttribute(
      "data-style",
      "horizon",
    );
    expect(screen.getByTestId("location-probe").textContent).toContain(
      "style=horizon",
    );
    expect(readWrappedPrefs().style).toBe("horizon");

    // Start Style 2 Story playback and navigate slides via button and keyboard
    const startBtn = screen.getByTestId("wrapped-story-start");
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);

    const canvas = await screen.findByTestId("wrapped-story-canvas");
    expect(canvas).toHaveAttribute("data-slide", "start");

    // Pause auto-advance & verify aria-pressed toggles
    const pauseBtn = screen.getByTestId("wrapped-story-pause");
    fireEvent.click(pauseBtn);
    expect(pauseBtn).toHaveAttribute("aria-pressed", "true");

    // Advance via Next button and ArrowRight keyboard shortcut
    fireEvent.click(screen.getByTestId("wrapped-story-next"));
    expect(canvas).toHaveAttribute("data-slide", "families");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(canvas).toHaveAttribute("data-slide", "mainModel");

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(canvas).toHaveAttribute("data-slide", "families");

    // Toggle Privacy via top chrome button
    const privacyBtn = screen.getByTestId("wrapped-story-privacy-btn");
    expect(privacyBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(privacyBtn);
    expect(privacyBtn).toHaveAttribute("aria-pressed", "true");

    // Switch back to Style 1 directly from Style 2 top chrome
    fireEvent.click(screen.getByTestId("wrapped-style-theater"));
    expect(screen.getByTestId("wrapped-lingerx-page")).toHaveAttribute(
      "data-style",
      "theater",
    );
    expect(readWrappedPrefs().style).toBe("theater");
  });

  it("opens directly in Style 2 via ?style=horizon, reaches finale share card, and supports zh-CN", async () => {
    await setLanguage("zh-CN");
    renderPage("/t/ten_1/wrapped?style=horizon");

    expect(await screen.findByTestId("wrapped-story-cover")).toBeVisible();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "LingerX",
    );

    const startBtn = screen.getByTestId("wrapped-story-start");
    await waitFor(() => expect(startBtn).toBeEnabled());
    fireEvent.click(startBtn);

    const canvas = await screen.findByTestId("wrapped-story-canvas");
    // Step all the way to finale
    for (let i = 0; i < 20; i++) {
      if (canvas.getAttribute("data-slide") === "finale") break;
      fireEvent.keyDown(window, { key: "ArrowRight" });
    }
    expect(canvas).toHaveAttribute("data-slide", "finale");
    expect(screen.getByTestId("wrapped-story-share-card")).toBeVisible();

    // Toggle share card frame Dark <-> Light
    const darkBtn = screen.getByTestId("wrapped-story-frame-dark");
    const lightBtn = screen.getByTestId("wrapped-story-frame-light");
    expect(lightBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(darkBtn);
    expect(darkBtn).toHaveAttribute("aria-pressed", "true");
    expect(lightBtn).toHaveAttribute("aria-pressed", "false");
  });
});
