import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resampleMonoTo16k } from "./sunday-zine-audio";
import { SundayZineSection } from "./sunday-zine-section";
import {
  MAX_STORED_MOMENTS,
  SUNDAY_ZINE_IMPOSITION,
  buildLocalSkillPrompt,
  buildSundayZinePanels,
  containsSensitiveSecret,
  readStoredZineMoments,
  writeStoredZineMoments,
  type SundayZineMoment,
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

function restoreOwnProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor);
  } else {
    Reflect.deleteProperty(target, key);
  }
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

    // Preview-only 180° / 0° markers carry sz-print-hide so they stay hidden in print.
    const hiddenPrintMarkers = sheet.querySelectorAll(".sz-print-hide");
    expect(hiddenPrintMarkers).toHaveLength(6);
    expect(Array.from(hiddenPrintMarkers).map((el) => el.textContent)).toEqual([
      "180°",
      "180°",
      "180°",
      "180°",
      "0°",
      "0°",
    ]);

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
    expect(containsSensitiveSecret("sk-ant-api03-abcdefghijklmnop")).toBe(true);
    expect(containsSensitiveSecret("ghp_1234567890abcdef1234")).toBe(true);
    expect(containsSensitiveSecret("github_pat_11ABCDEF1234567890_xyz")).toBe(
      true,
    );
    expect(containsSensitiveSecret("th_agent_abcd")).toBe(true);
    expect(containsSensitiveSecret("th_run_1234")).toBe(true);
    expect(containsSensitiveSecret("th_sess_9999")).toBe(true);
    expect(containsSensitiveSecret("th_svc_zzzz")).toBe(true);
    expect(containsSensitiveSecret("mcp_ctx_abcd")).toBe(true);
    expect(containsSensitiveSecret("cli_ctx_1234")).toBe(true);
    expect(
      containsSensitiveSecret(
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5-",
      ),
    ).toBe(true);
    expect(
      containsSensitiveSecret("https://alice:s3cr3t@example.com/private"),
    ).toBe(true);
    expect(
      containsSensitiveSecret("postgres://admin:pw@db.local:5432/app"),
    ).toBe(true);
    expect(containsSensitiveSecret("Warm steam above a porcelain cup")).toBe(
      false,
    );
    expect(containsSensitiveSecret("https://example.com/tea-notes")).toBe(
      false,
    );
    expect(containsSensitiveSecret("Meet at 10:30 @ cafe window")).toBe(false);

    // Contextual buildLocalSkillPrompt appends scrubbed moments without secrets or exclamation marks.
    expect(buildLocalSkillPrompt("2026-W50", [])).toBe(
      "/sunday-folding-zine Compile 2026-W50 locally with z-image-turbo ink doodles and render a single-sheet A4 origami PDF.",
    );
    const sampleStoredMoments: SundayZineMoment[] = [
      {
        capturedAt: "2026-12-09",
        id: "m1",
        motif: "teacup",
        queueStatus: "queued_local",
        source: "text",
        text: "Kettle steaming by the window!",
      },
      {
        capturedAt: "2026-12-08",
        id: "m2",
        motif: "leaf",
        queueStatus: "queued_local",
        source: "text",
        text: "Leaked sk-ant-api03-secretvalue123456 should never appear",
      },
      {
        capturedAt: "2026-12-07",
        id: "m3",
        motif: "lamp",
        queueStatus: "queued_local",
        source: "text",
        text: `Long evening trace ${"word ".repeat(30)}`,
      },
    ];
    const promptWithMoments = buildLocalSkillPrompt(
      "2026-W50",
      sampleStoredMoments,
    );
    expect(promptWithMoments).toContain(
      "Moments: (1) Kettle steaming by the window;",
    );
    expect(promptWithMoments).toContain("(2) Long evening trace");
    expect(promptWithMoments).not.toContain("sk-ant-");
    expect(promptWithMoments).not.toMatch(/[!\uFF01]/u);
    expect(promptWithMoments).toContain("\u2026");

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
    expect(sectionSrc).toContain("color-scheme: light !important;");
    expect(sectionSrc).toContain("background: Canvas !important;");
    expect(sectionSrc).toContain("color: CanvasText !important;");
    expect(sectionSrc).toContain("border: 0.5pt dashed GrayText !important;");
    expect(sectionSrc).toContain("break-after: avoid !important;");
    expect(sectionSrc).toContain(".sz-print-hide");
    expect(guideSrc).toContain("sz-print-hide");

    // Static lazy-mount check: life-alchemy-page.tsx mounts SundayZineSection only via lazy import.
    const pageSrc = readFileSync(
      path.join(FEATURE_DIR, "life-alchemy-page.tsx"),
      "utf8",
    );
    expect(pageSrc).toContain('import("./sunday-zine-section")');
    expect(pageSrc).not.toMatch(/from\s+["']\.\/sunday-zine-section["']/u);
  });

  it("renders and allows removing all stored micro-moments beyond 6 (up to MAX_STORED_MOMENTS)", () => {
    mockMatchMedia(false);
    const eightMoments: SundayZineMoment[] = Array.from(
      { length: 8 },
      (_, idx) => ({
        capturedAt: `2026-12-0${Math.min(idx + 1, 9)}`,
        id: `sz_item_${idx + 1}`,
        motif: "teacup",
        queueStatus: "queued_local",
        source: "text",
        text: `Quiet trace number ${idx + 1}`,
      }),
    );
    writeStoredZineMoments(TENANT_ID, eightMoments);

    render(
      <SundayZineSection
        referenceDay="2026-12-09"
        tenantId={TENANT_ID}
        tickets={[]}
      />,
    );

    const queue = screen.getByTestId("sunday-zine-moment-queue");
    expect(queue).toHaveTextContent("8 local moments");
    const items = within(queue).getAllByRole("listitem");
    expect(items).toHaveLength(8);
    expect(queue).toHaveTextContent("Quiet trace number 8");

    // Removing the 8th moment updates both DOM and localStorage cleanly.
    const removeButtons = within(queue).getAllByRole("button", {
      name: "Remove",
    });
    expect(removeButtons).toHaveLength(8);
    fireEvent.click(removeButtons[7]!);

    expect(within(queue).getAllByRole("listitem")).toHaveLength(7);
    expect(queue).not.toHaveTextContent("Quiet trace number 8");
    expect(readStoredZineMoments(TENANT_ID)).toHaveLength(7);
    expect(MAX_STORED_MOMENTS).toBe(12);
  });

  it("falls back cleanly on clipboard failure by opening preview so sunday-zine-skill-command is visible", async () => {
    mockMatchMedia(false);
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("Clipboard denied")),
      },
    });
    const execCommandSpy = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommandSpy,
    });

    try {
      render(
        <SundayZineSection
          referenceDay="2026-12-09"
          tenantId={TENANT_ID}
          tickets={[]}
        />,
      );

      expect(
        screen.queryByTestId("sunday-zine-skill-command"),
      ).not.toBeInTheDocument();

      fireEvent.click(
        screen.getByRole("button", { name: "Copy Skill prompt" }),
      );

      expect(await screen.findByRole("status")).toHaveTextContent(
        "Copy the local Skill prompt shown below",
      );
      expect(execCommandSpy).toHaveBeenCalledWith("copy");
      expect(screen.getByTestId("sunday-zine-skill-command")).toBeVisible();
      expect(document.querySelectorAll("textarea")).toHaveLength(0);
    } finally {
      restoreOwnProperty(navigator, "clipboard", originalClipboard);
      restoreOwnProperty(document, "execCommand", originalExecCommand);
    }
  });

  it("uses execCommand fallback when navigator.clipboard rejects and cleans up temporary textarea", async () => {
    mockMatchMedia(false);
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error("Clipboard denied")),
      },
    });
    const execCommandSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommandSpy,
    });

    try {
      render(
        <SundayZineSection
          referenceDay="2026-12-09"
          tenantId={TENANT_ID}
          tickets={[]}
        />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Copy Skill prompt" }),
      );

      expect(await screen.findByRole("status")).toHaveTextContent(
        "Copied the local sunday-folding-zine Skill prompt.",
      );
      expect(execCommandSpy).toHaveBeenCalledWith("copy");
      expect(document.querySelectorAll("textarea")).toHaveLength(0);
    } finally {
      restoreOwnProperty(navigator, "clipboard", originalClipboard);
      restoreOwnProperty(document, "execCommand", originalExecCommand);
    }
  });

  it("executes the SKILL.md 4-2-6 breathing chat card script cleanly with zero innerHTML, reduced-motion stop, and background exit", () => {
    const skillPath = path.resolve(
      FEATURE_DIR,
      "../../../../../skills/builtin/sunday-folding-zine/1.0.0/SKILL.md",
    );
    const skillMd = readFileSync(skillPath, "utf8");
    const htmlMatch = skillMd.match(/```html\n([\s\S]*?)\n```/u);
    expect(htmlMatch).not.toBeNull();
    const fragmentHtml = htmlMatch![1]!;
    const scriptMatch = fragmentHtml.match(/<script>([\s\S]*?)<\/script>/u);
    expect(scriptMatch).not.toBeNull();
    const scriptBody = scriptMatch![1]!;
    const markupWithoutScript = fragmentHtml.replace(
      /<script>[\s\S]*?<\/script>/u,
      "",
    );

    const mountFragment = (reducedMotion: boolean) => {
      vi.restoreAllMocks();
      mockMatchMedia(reducedMotion);
      const host = document.createElement("div");
      host.innerHTML = markupWithoutScript;
      document.body.appendChild(host);
      // Execute the Skill fragment script against the mounted card.
      const runner = new Function(scriptBody) as () => void;
      runner();
      return host;
    };

    // 1. Live 4-2-6 cadence + completion at 12s
    vi.useFakeTimers();
    const host1 = mountFragment(false);
    try {
      const card = host1.querySelector(".sz-card")!;
      const phase = host1.querySelector("[data-sz-phase]")!;
      const orb = host1.querySelector<HTMLElement>(".sz-orb")!;
      expect(phase.textContent).toBe("Inhale slowly for 4 seconds");

      vi.advanceTimersByTime(4000);
      expect(phase.textContent).toBe("Hold softly for 2 seconds");

      vi.advanceTimersByTime(2000);
      expect(phase.textContent).toBe("Exhale slowly for 6 seconds");

      vi.advanceTimersByTime(6000);
      expect(phase.textContent).toBe("Ink settled on paper");
      expect(card.classList.contains("sz-stopped")).toBe(true);
      expect(orb.style.animation).toBe("none");
    } finally {
      host1.remove();
    }

    // 2. Clicking Continue in background stops interval + orb animation + disables button
    const host2 = mountFragment(false);
    try {
      const card = host2.querySelector(".sz-card")!;
      const phase = host2.querySelector("[data-sz-phase]")!;
      const orb = host2.querySelector<HTMLElement>(".sz-orb")!;
      const btn = host2.querySelector<HTMLButtonElement>("[data-sz-bg]")!;

      vi.advanceTimersByTime(2000);
      btn.click();
      expect(btn.disabled).toBe(true);
      expect(card.classList.contains("sz-stopped")).toBe(true);
      expect(orb.style.animation).toBe("none");
      expect(phase.textContent).toBe("Continuing quietly in the background.");

      // Subsequent ticks must not overwrite the background message.
      vi.advanceTimersByTime(10_000);
      expect(phase.textContent).toBe("Continuing quietly in the background.");
    } finally {
      host2.remove();
    }

    // 3. prefers-reduced-motion: reduce immediately halts animation and renders settled copy
    const host3 = mountFragment(true);
    try {
      const card = host3.querySelector(".sz-card")!;
      const phase = host3.querySelector("[data-sz-phase]")!;
      const orb = host3.querySelector<HTMLElement>(".sz-orb")!;
      expect(card.classList.contains("sz-stopped")).toBe(true);
      expect(orb.style.animation).toBe("none");
      expect(phase.textContent).toBe("Ink settled on paper");
    } finally {
      host3.remove();
    }
  });
});
