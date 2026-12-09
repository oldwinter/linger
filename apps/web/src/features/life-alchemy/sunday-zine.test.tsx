import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resampleMonoTo16k } from "./sunday-zine-audio";
import { SundayZineSection } from "./sunday-zine-section";
import {
  SUNDAY_ZINE_IMPOSITION,
  buildSundayZinePanels,
  containsSensitiveSecret,
  readStoredZineMoments,
} from "./sunday-zine-storage";

const TENANT_ID = "ten_zine";
const FEATURE_DIR = path.dirname(fileURLToPath(import.meta.url));

function mockMatchMedia(reducedMotion: boolean) {
  const baseMatchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    ...baseMatchMedia(query),
    matches: reducedMotion && query.includes("prefers-reduced-motion: reduce"),
    media: query,
  }));
}

afterEach(() => {
  window.localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SundayZineSection (#11 Sunday Folding Zine & Breathing Ink Doodle)", () => {
  it("renders deterministic 4x2 A4 imposition order [5,4,3,2] inverted and [6,7,8,1] upright with 4-step folding guide", () => {
    mockMatchMedia(false);
    render(
      <SundayZineSection
        referenceDay="2026-12-09"
        tenantId={TENANT_ID}
        tickets={[]}
      />,
    );

    // Preview drawer starts collapsed to keep /library/life calm and uncluttered.
    expect(
      screen.queryByTestId("sunday-zine-a4-sheet"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("sunday-zine-toggle-preview"));

    const sheet = screen.getByTestId("sunday-zine-a4-sheet");
    const buttons = within(sheet).getAllByRole("button");
    expect(buttons).toHaveLength(8);

    const pages = buttons.map((btn) => Number(btn.getAttribute("data-page")));
    const rotations = buttons.map((btn) => btn.getAttribute("data-rotated"));
    expect(pages).toEqual([5, 4, 3, 2, 6, 7, 8, 1]);
    expect(rotations).toEqual(["180", "180", "180", "180", "0", "0", "0", "0"]);

    expect(screen.getByTestId("sunday-zine-center-slit")).toBeVisible();
    const guide = screen.getByTestId("sunday-zine-folding-guide");
    expect(within(guide).getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByTestId("sunday-zine-skill-command")).toHaveTextContent(
      "/sunday-folding-zine Compile 2026-W50 locally",
    );

    // Selecting panel P4 updates the inspector and notes inverted printing.
    fireEvent.click(buttons[1]!);
    const inspector = screen.getByTestId("sunday-zine-panel-inspector");
    expect(inspector).toHaveTextContent("P4");
    expect(inspector).toHaveTextContent("180");
  });

  it("enforces Chinese IME double-guard, blocks local secrets, and advances 4-2-6 breathing with background exit", () => {
    mockMatchMedia(false);
    vi.useFakeTimers();

    render(
      <SundayZineSection
        referenceDay="2026-12-09"
        tenantId={TENANT_ID}
        tickets={[]}
      />,
    );

    const input = screen.getByTestId("sunday-zine-moment-input");

    // IME double-guard: compositionStart + Enter (isComposing / keyCode 229) must NOT submit.
    fireEvent.change(input, {
      target: { value: "Rain tapping on the kettle lid" },
    });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { isComposing: true, key: "Enter", keyCode: 229 });
    expect(readStoredZineMoments(TENANT_ID)).toEqual([]);
    expect(
      screen.queryByTestId("sunday-zine-breathing-ritual"),
    ).not.toBeInTheDocument();

    // End composition, then Enter submits and starts 4-2-6 breathing reveal.
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });

    const stored = readStoredZineMoments(TENANT_ID);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.text).toBe("Rain tapping on the kettle lid");
    expect(stored[0]?.queueStatus).toBe("queued_local");

    const ritual = screen.getByTestId("sunday-zine-breathing-ritual");
    expect(ritual).toHaveAttribute("data-phase", "inhale");
    expect(ritual).toHaveAttribute("data-reduced-motion", "false");

    // 4s -> hold
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(ritual).toHaveAttribute("data-phase", "hold");

    // +2s (6s total) -> exhale
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(ritual).toHaveAttribute("data-phase", "exhale");

    // +6s (12s total) -> settled
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(ritual).toHaveAttribute("data-phase", "settled");

    // One-tap Continue in background dismisses ritual while keeping queued moment.
    fireEvent.click(screen.getByTestId("sunday-zine-background-btn"));
    expect(
      screen.queryByTestId("sunday-zine-breathing-ritual"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("sunday-zine-moment-queue")).toHaveTextContent(
      "Rain tapping on the kettle lid",
    );

    // Secret guard blocks API keys locally without storing them.
    fireEvent.change(input, {
      target: { value: "My key is sk-proj-supersecret123456" },
    });
    fireEvent.click(screen.getByTestId("sunday-zine-submit-btn"));
    expect(screen.getByRole("alert")).toHaveTextContent("secret or credential");
    expect(readStoredZineMoments(TENANT_ID)).toHaveLength(1);
  });

  it("honors prefers-reduced-motion: reduce by settling immediately without breathing pulse", () => {
    mockMatchMedia(true);

    render(
      <SundayZineSection
        referenceDay="2026-12-09"
        tenantId={TENANT_ID}
        tickets={[]}
      />,
    );

    const input = screen.getByTestId("sunday-zine-moment-input");
    fireEvent.change(input, {
      target: { value: "Cat sleeping on the power brick" },
    });
    fireEvent.click(screen.getByTestId("sunday-zine-submit-btn"));

    const ritual = screen.getByTestId("sunday-zine-breathing-ritual");
    expect(ritual).toHaveAttribute("data-reduced-motion", "true");
    expect(ritual).toHaveAttribute("data-phase", "settled");
  });

  it("handles missing browser voice APIs gracefully without cloud fallback and supports A4 print", async () => {
    mockMatchMedia(false);
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {
      // Ensure print sheet is synchronously mounted before window.print executes.
      expect(screen.getByTestId("sunday-zine-a4-sheet")).toBeInTheDocument();
    });

    render(
      <SundayZineSection
        referenceDay="2026-12-09"
        tenantId={TENANT_ID}
        tickets={[]}
      />,
    );

    fireEvent.click(screen.getByTestId("sunday-zine-voice-btn"));
    expect(await screen.findByRole("status")).toHaveTextContent("Local voice");

    fireEvent.click(screen.getByRole("button", { name: "Print A4 sheet" }));
    expect(printSpy).toHaveBeenCalledTimes(1);
  });

  it("verifies audio resampling, secret detector, CSS token discipline, and lazy loading in life-alchemy-page.tsx", () => {
    // 48 kHz -> 16 kHz mono resampling reduces sample count by 3x
    const samples48k = new Float32Array(48_000);
    const samples16k = resampleMonoTo16k(samples48k, 48_000);
    expect(samples16k.length).toBe(16_000);

    expect(containsSensitiveSecret("sk-proj-abcdefghijklmnop")).toBe(true);
    expect(containsSensitiveSecret("ghp_1234567890abcdef1234")).toBe(true);
    expect(containsSensitiveSecret("Warm steam above a porcelain cup")).toBe(
      false,
    );

    expect(SUNDAY_ZINE_IMPOSITION).toHaveLength(8);
    const built = buildSundayZinePanels({
      labels: {
        backColophon: "Local colophon",
        backTitle: "Colophon",
        coverSubtitle: "A4 pocket edition",
        coverTitle: "Sunday Zine",
        quietMarginCaption: "Quiet margin",
        quietMarginTitle: "Margin",
        sampleMoments: [
          {
            caption: "Sample 1",
            date: "2026-12-09",
            motif: "teacup",
            title: "Sample",
          },
        ],
      },
      moments: [],
      referenceDay: "2026-12-09",
      tickets: [],
    });
    expect(built.isSample).toBe(true);
    expect(built.realCount).toBe(0);
    expect(built.panels).toHaveLength(8);

    // Static styling token check: zero raw hex / rgb / hsl colors in Sunday Zine components.
    const sectionSrc = readFileSync(
      path.join(FEATURE_DIR, "sunday-zine-section.tsx"),
      "utf8",
    );
    const guideSrc = readFileSync(
      path.join(FEATURE_DIR, "sunday-zine-folding-guide.tsx"),
      "utf8",
    );
    for (const src of [sectionSrc, guideSrc]) {
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
      expect(src).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\s*\(/iu);
    }
    expect(sectionSrc).toContain("@media (prefers-reduced-motion: reduce)");
    expect(sectionSrc).toContain("size: A4 landscape");
    expect(sectionSrc).toContain("min-h-[44px]");

    // Static lazy-mount check: life-alchemy-page.tsx mounts SundayZineSection only via lazy import.
    const pageSrc = readFileSync(
      path.join(FEATURE_DIR, "life-alchemy-page.tsx"),
      "utf8",
    );
    expect(pageSrc).toContain('import("./sunday-zine-section")');
    expect(pageSrc).not.toMatch(/from\s+["']\.\/sunday-zine-section["']/u);
  });
});
