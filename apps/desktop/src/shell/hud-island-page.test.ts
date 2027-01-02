// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import {
  localizePage,
  resolvePageMessages,
  type ResolvedPageMessages,
} from "../i18n/page.js";
import type {
  HudDecisionRequest,
  HudDecisionResult,
  HudDropHandoffRequest,
  HudDropHandoffResult,
  HudSnapshot,
} from "../shared/hud-island.js";
import { hudIslandMessages } from "./hud-island.messages.js";

const shellFile = (name: string): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );

const rawPage = shellFile("hud-island.html");
const messagesRuntime = shellFile("messages.html");

function defaultSnapshot(overrides: Partial<HudSnapshot> = {}): HudSnapshot {
  return {
    state: "ambient",
    theme: "light",
    inset: 16,
    anchor: "top-center",
    hasCustomPosition: false,
    online: true,
    statusTone: "online",
    statusLabel: "Online · Idle",
    needsYouItems: [],
    dropTargets: [
      { roomId: "room-am", label: "Another Me", isDefault: true },
      { roomId: "room-rev", label: "Reviewer" },
    ],
    selectedDropTargetId: "room-am",
    ...overrides,
  };
}

interface MountOptions {
  language?: "en" | "zh-CN";
  platform?: "darwin" | "win32" | "linux";
  initialSnapshot?: HudSnapshot;
  decideResult?: HudDecisionResult;
  handoffResult?: HudDropHandoffResult;
  resolvedPaths?: string[];
}

function mountHudIsland(options: MountOptions = {}) {
  const language = options.language ?? "en";
  const initial = options.initialSnapshot ?? defaultSnapshot();
  let stateListener: ((snapshot: HudSnapshot) => void) | undefined;
  let langListener: ((payload: ResolvedPageMessages) => void) | undefined;

  const getSnapshot = vi.fn(async () => initial);
  const setExpanded = vi.fn();
  const setDropActive = vi.fn();
  const focusSelf = vi.fn();
  const hide = vi.fn();
  const resetPosition = vi.fn();
  const openInLinger = vi.fn();
  const openQuickPanel = vi.fn();
  const decide = vi.fn(
    async (_req: HudDecisionRequest): Promise<HudDecisionResult> =>
      options.decideResult ?? { ok: true },
  );
  const handoffFiles = vi.fn(
    async (_req: HudDropHandoffRequest): Promise<HudDropHandoffResult> =>
      options.handoffResult ?? {
        ok: true,
        targetName: "Another Me",
        count: 1,
      },
  );
  const resolveFilePaths = vi.fn(
    (_files: readonly File[]) => options.resolvedPaths ?? ["/tmp/demo.png"],
  );
  const worldRadioAction = vi.fn();

  Object.defineProperty(window, "lingerHudIsland", {
    configurable: true,
    value: {
      platform: options.platform ?? "darwin",
      getSnapshot,
      onStateChanged: (cb: (snap: HudSnapshot) => void) => {
        stateListener = cb;
        return () => {
          stateListener = undefined;
        };
      },
      onLanguageChanged: (cb: (payload: ResolvedPageMessages) => void) => {
        langListener = cb;
        return () => {
          langListener = undefined;
        };
      },
      setExpanded,
      setDropActive,
      focusSelf,
      hide,
      resetPosition,
      openInLinger,
      openQuickPanel,
      decide,
      handoffFiles,
      resolveFilePaths,
      worldRadioAction,
    },
  });

  const page = localizePage(
    rawPage,
    messagesRuntime,
    hudIslandMessages,
    language,
  );
  const bodyMatch = /<body[^>]*>([\s\S]*)<\/body>/u.exec(page);
  expect(bodyMatch).not.toBeNull();
  const body = bodyMatch![1]!;
  const jsonMatch =
    /<script type="application\/json" id="linger-messages">([\s\S]*?)<\/script>/u.exec(
      body,
    );
  expect(jsonMatch).not.toBeNull();
  const scriptMatches = [...body.matchAll(/<script>([\s\S]*?)<\/script>/gu)];
  expect(scriptMatches.length).toBeGreaterThanOrEqual(1);

  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/gu, "");
  document.documentElement.lang = language;
  const json = document.createElement("script");
  json.type = "application/json";
  json.id = "linger-messages";
  json.textContent = jsonMatch![1]!;
  document.body.appendChild(json);

  for (const match of scriptMatches) {
    new Function(match[1]!)();
  }

  return {
    setExpanded,
    setDropActive,
    focusSelf,
    hide,
    resetPosition,
    openInLinger,
    openQuickPanel,
    decide,
    handoffFiles,
    resolveFilePaths,
    worldRadioAction,
    pushState: (snap: HudSnapshot) => stateListener?.(snap),
    pushLanguage: (nextLang: "en" | "zh-CN") => {
      langListener?.(resolvePageMessages(hudIslandMessages, nextLang));
    },
    pushRawLanguage: (payload: unknown) => {
      langListener?.(payload as ResolvedPageMessages);
    },
  };
}

beforeEach(() => {
  document.body.innerHTML = "";
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function hexLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = hexLuminance(hexA);
  const l2 = hexLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("hud-island.html 5-state UI, risk gating, drag-and-drop, and motion/theme rules", () => {
  it("defines Town Light/Dark tokens, non-shrinking typography, WCAG-compliant btn-danger contrast, and prefers-reduced-motion safeguards", () => {
    expect(rawPage).toContain(
      "--app-ease-spring: cubic-bezier(0.16, 1, 0.3, 1)",
    );
    expect(rawPage).toContain('font-family: "Geist Variable"');
    expect(rawPage).toContain("font-src 'self'");
    expect(rawPage).toContain("@media (prefers-reduced-motion: reduce)");
    expect(rawPage).toContain(':root[data-theme="dark"]');

    // Prevent vertical flex compression on Needs You text rows.
    for (const selector of [
      ".ny-title",
      ".ny-summary",
      ".ny-meta",
      ".inline-feedback",
      ".shortcut-hint",
    ]) {
      const rule = new RegExp(
        `${selector.replace(".", "\\.")}\\s*\\{[^}]*flex:\\s*none`,
        "u",
      );
      expect(rawPage).toMatch(rule);
    }

    // Verify Light and Dark .btn-danger contrast ratios against WCAG AA/AAA.
    const lightBlock = /:root\s*\{([^}]*)\}/u.exec(rawPage)?.[1] ?? "";
    const darkBlock =
      /:root\[data-theme="dark"\]\s*\{([^}]*)\}/u.exec(rawPage)?.[1] ?? "";
    const lightBg =
      /--hud-risk-high-strip:\s*(#[0-9a-fA-F]{6})/u.exec(lightBlock)?.[1] ?? "";
    const lightFg =
      /--hud-danger-ink:\s*(#[0-9a-fA-F]{6})/u.exec(lightBlock)?.[1] ?? "";
    const darkBg =
      /--hud-risk-high-strip:\s*(#[0-9a-fA-F]{6})/u.exec(darkBlock)?.[1] ?? "";
    const darkFg =
      /--hud-danger-ink:\s*(#[0-9a-fA-F]{6})/u.exec(darkBlock)?.[1] ?? "";

    expect(lightBg).toBe("#c92a2a");
    expect(lightFg).toBe("#ffffff");
    expect(contrastRatio(lightBg, lightFg)).toBeGreaterThanOrEqual(4.5);

    expect(darkBg).toBe("#ff8585");
    expect(darkFg).toBe("#07080a");
    expect(contrastRatio(darkBg, darkFg)).toBeGreaterThanOrEqual(7.0);
  });

  it("renders ambient, live_pulse (+N badge), handoff_ghost, and hides reset-position button at default position", async () => {
    const hud = mountHudIsland({
      initialSnapshot: defaultSnapshot({
        state: "ambient",
        theme: "dark",
        hasCustomPosition: false,
      }),
    });
    await Promise.resolve();

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.getElementById("island")?.dataset.state).toBe("ambient");
    expect(document.getElementById("drawer")?.hidden).toBe(true);
    expect(document.getElementById("reset-pos-btn")?.hidden).toBe(true);
    expect(document.getElementById("open-drop-btn")?.hidden).toBe(false);

    hud.pushState(
      defaultSnapshot({
        state: "live_pulse",
        hasCustomPosition: true,
        livePulse: {
          activeCount: 3,
          primaryAgentLabel: "Builder",
          actionLabel: "Running",
          progressCurrent: 1,
          progressTotal: 4,
          extraCount: 2,
          completedRecently: false,
        },
      }),
    );

    expect(document.getElementById("island")?.dataset.state).toBe("live_pulse");
    expect(document.getElementById("reset-pos-btn")?.hidden).toBe(false);
    expect(document.getElementById("pill-primary")?.textContent).toBe(
      "Builder · Running",
    );
    expect(document.getElementById("pill-secondary")?.textContent).toBe("1/4");
    expect(document.getElementById("count-pill")?.textContent).toBe("+2");

    document.getElementById("reset-pos-btn")!.click();
    expect(hud.resetPosition).toHaveBeenCalledOnce();

    hud.pushState(defaultSnapshot({ state: "handoff_ghost" }));
    expect(document.getElementById("island")?.dataset.state).toBe(
      "handoff_ghost",
    );
    expect(document.getElementById("pill-primary")?.textContent).toBe(
      "Handed off to phone",
    );
  });

  it("routes drag-and-drop directly to an Agent pill slot and handles drop errors with close button + 3s auto-collapse", async () => {
    vi.useFakeTimers();
    const hud = mountHudIsland({
      language: "zh-CN",
      initialSnapshot: defaultSnapshot({ state: "drop_hungry" }),
      handoffResult: { ok: true, targetName: "Reviewer", count: 1 },
    });
    await Promise.resolve();

    // No unreachable <select id="drop-target">; direct pill slots are rendered.
    expect(document.getElementById("drop-target")).toBeNull();
    const pills = [
      ...document.querySelectorAll<HTMLButtonElement>(".drop-target-pill"),
    ];
    expect(pills.map((p) => p.dataset.roomId)).toEqual(["room-am", "room-rev"]);
    expect(pills[0]?.dataset.selected).toBe("true");

    // Drag over the specialist Agent pill and drop directly onto it.
    const reviewerPill = pills[1]!;
    reviewerPill.dispatchEvent(
      new Event("dragover", { bubbles: true, cancelable: true }),
    );
    expect(reviewerPill.dataset.selected).toBe("true");
    expect(reviewerPill.dataset.dragHover).toBe("true");

    const dropEvent = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as Event & {
      dataTransfer: { files: File[] };
    };
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [new File(["hi"], "demo.png", { type: "image/png" })] },
    });
    reviewerPill.dispatchEvent(dropEvent);
    await Promise.resolve();
    await Promise.resolve();

    expect(hud.handoffFiles).toHaveBeenCalledWith({
      targetRoomId: "room-rev",
      filePaths: ["/tmp/demo.png"],
    });
    expect(document.getElementById("drop-status")?.textContent).toBe(
      zhCN.hudIsland.handedOffTo.replace("{name}", "Reviewer"),
    );

    vi.advanceTimersByTime(1_500);
    expect(hud.setDropActive).toHaveBeenLastCalledWith(false);
  });

  it("shows explicit close button and auto-collapses after 3s on drop validation/upload errors", async () => {
    vi.useFakeTimers();
    const hud = mountHudIsland({
      initialSnapshot: defaultSnapshot({ state: "drop_hungry" }),
      handoffResult: {
        ok: false,
        message: "Files must be 20 MB or smaller.",
      },
    });
    await Promise.resolve();

    const dropEvent = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as Event & {
      dataTransfer: { files: File[] };
    };
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [new File(["x"], "huge.zip")] },
    });
    document.dispatchEvent(dropEvent);
    await Promise.resolve();
    await Promise.resolve();

    const status = document.getElementById("drop-status");
    const closeBtn = document.getElementById(
      "drop-close-btn",
    ) as HTMLButtonElement;
    expect(status?.textContent).toBe("Couldn't hand off files. Try again.");
    expect(status?.dataset.tone).toBe("error");
    expect(closeBtn.hidden).toBe(false);
    expect(closeBtn.disabled).toBe(false);

    // Auto-collapses after 3s so the HUD never stays stuck expanded.
    vi.advanceTimersByTime(2_999);
    expect(hud.setDropActive).not.toHaveBeenCalledWith(false);
    vi.advanceTimersByTime(1);
    expect(hud.setDropActive).toHaveBeenLastCalledWith(false);

    // Explicit close button also dismisses immediately on a subsequent error.
    hud.setDropActive.mockClear();
    document.dispatchEvent(dropEvent);
    await Promise.resolve();
    await Promise.resolve();
    closeBtn.click();
    expect(hud.setDropActive).toHaveBeenCalledWith(false);
  });

  it("blocks Cmd+Enter on high-risk items, renders Open in LingerX + Decline, syncs collapse signature, and renders confirmation feedback", async () => {
    const lowItem = {
      decisionId: "dec-low",
      expectedVersion: 1,
      roomId: "room-1",
      roomName: "Code",
      requesterName: "Reviewer",
      kind: "runtime_permission",
      title: "Read git log",
      riskTier: "low" as const,
      canInlineApprove: true,
      requiresSecondStepConfirm: false,
    };
    const highItem = {
      decisionId: "dec-high",
      expectedVersion: 2,
      roomId: "room-2",
      roomName: "Deploy",
      requesterName: "Ops",
      kind: "runtime_permission",
      title: "Apply production diff",
      actionSummary: "Modifies database schema",
      riskTier: "high" as const,
      canInlineApprove: true,
      requiresSecondStepConfirm: true,
    };

    const hud = mountHudIsland({
      platform: "darwin",
      initialSnapshot: defaultSnapshot({
        state: "needs_you",
        needsYouItems: [lowItem, highItem],
      }),
    });
    await Promise.resolve();

    // Starts on low-risk item #1 (1 / 2).
    expect(document.getElementById("needs-you-panel")?.dataset.risk).toBe(
      "low",
    );
    expect(document.getElementById("ny-pager-count")?.textContent).toBe(
      "1 / 2",
    );
    expect(document.getElementById("ny-approve-btn")?.hidden).toBe(false);

    // Cycle right to high-risk item #2.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(document.getElementById("needs-you-panel")?.dataset.risk).toBe(
      "high",
    );
    expect(document.getElementById("ny-action-summary")?.hidden).toBe(false);
    expect(document.getElementById("ny-high-risk-banner")?.hidden).toBe(false);
    // High-risk item hides blind Approve and shows Open in LingerX (primary) + Decline (btn-danger).
    expect(document.getElementById("ny-approve-btn")?.hidden).toBe(true);
    expect(document.getElementById("ny-high-open-btn")?.hidden).toBe(false);
    expect(document.getElementById("ny-decline-btn")?.hidden).toBe(false);
    expect(document.getElementById("ny-decline-btn")?.className).toBe(
      "btn btn-danger",
    );
    expect(document.getElementById("shortcut-hint")?.textContent).toBe(
      "Esc to collapse · Open in LingerX to review full diff",
    );

    // Repeated Cmd+Enter or Ctrl+Enter MUST NEVER submit an approval for high-risk items!
    for (const mods of [
      { metaKey: true },
      { metaKey: true },
      { ctrlKey: true },
    ]) {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...mods }),
      );
    }
    await Promise.resolve();
    expect(hud.decide).not.toHaveBeenCalled();

    // Open in LingerX opens the target room and decision.
    document.getElementById("ny-high-open-btn")!.click();
    expect(hud.openInLinger).toHaveBeenCalledWith({
      roomId: "room-2",
      decisionId: "dec-high",
    });

    // Pressing Esc collapses Needs You and syncs sorted signature to main process.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(document.getElementById("drawer")?.hidden).toBe(true);
    expect(hud.setExpanded).toHaveBeenLastCalledWith(false, undefined, {
      collapsedNeedsYouSignature: "dec-high,dec-low",
    });

    // Polling with same items keeps drawer collapsed; unseen item re-expands.
    hud.pushState(
      defaultSnapshot({
        state: "needs_you",
        needsYouItems: [lowItem, highItem],
      }),
    );
    expect(document.getElementById("drawer")?.hidden).toBe(true);

    hud.pushState(
      defaultSnapshot({
        state: "needs_you",
        needsYouItems: [
          lowItem,
          highItem,
          { ...lowItem, decisionId: "dec-new", title: "New item" },
        ],
      }),
    );
    expect(document.getElementById("drawer")?.hidden).toBe(false);

    // Declining high-risk item works cleanly.
    document.getElementById("ny-decline-btn")!.click();
    await Promise.resolve();
    expect(hud.decide).toHaveBeenCalledWith({
      decisionId: "dec-high",
      expectedVersion: 2,
      decision: "deny",
    });

    // Cycle back to low-risk item #1 and verify Cmd+Enter approves directly.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        bubbles: true,
      }),
    );
    await Promise.resolve();
    expect(hud.decide).toHaveBeenLastCalledWith({
      decisionId: "dec-low",
      expectedVersion: 1,
      decision: "approve",
    });

    // Confirmation feedback panel stays visible during the 1.2s hold state.
    hud.pushState(
      defaultSnapshot({
        state: "needs_you",
        needsYouItems: [],
        decisionFeedback: {
          decisionId: "dec-low",
          decision: "approve",
          title: "Read git log",
          requesterName: "Reviewer",
        },
      }),
    );
    expect(document.getElementById("drawer")?.hidden).toBe(false);
    expect(document.getElementById("decision-confirm-panel")?.hidden).toBe(
      false,
    );
    expect(document.getElementById("confirm-title")?.textContent).toBe(
      "Approved",
    );

    // Live language update translates labels cleanly in place.
    hud.pushLanguage("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.getElementById("confirm-title")?.textContent).toBe(
      zhCN.hudIsland.approvedDone,
    );

    hud.pushState(
      defaultSnapshot({
        state: "needs_you",
        needsYouItems: [highItem],
      }),
    );
    expect(document.getElementById("shortcut-hint")?.textContent).toBe(
      zhCN.hudIsland.shortcutHintHighMac,
    );
    expect(zhCN.hudIsland.shortcutHintHighMac).toContain(
      `Esc ${zhCN.hudIsland.collapseHud}`,
    );
    expect(zhCN.hudIsland.shortcutHintHighOther).toContain(
      `Esc ${zhCN.hudIsland.collapseHud}`,
    );
  });

  it("deduplicates setExpanded IPC calls when identical snapshots re-render", async () => {
    const snap = defaultSnapshot({
      state: "ambient",
      theme: "light",
    });
    const hud = mountHudIsland({ initialSnapshot: snap });
    await Promise.resolve();

    const callsAfterMount = hud.setExpanded.mock.calls.length;
    expect(callsAfterMount).toBe(1);

    // Identical snapshots must not echo redundant setExpanded IPC messages.
    hud.pushState(snap);
    hud.pushState(defaultSnapshot({ state: "ambient", theme: "light" }));
    expect(hud.setExpanded.mock.calls.length).toBe(callsAfterMount);

    // Transitioning to drop_hungry changes expanded state and emits once.
    hud.pushState(defaultSnapshot({ state: "drop_hungry" }));
    expect(hud.setExpanded.mock.calls.length).toBe(callsAfterMount + 1);
    hud.pushState(defaultSnapshot({ state: "drop_hungry" }));
    expect(hud.setExpanded.mock.calls.length).toBe(callsAfterMount + 1);
  });

  it("opens the LingerX main window on short-click (<4px) of the ambient/live_pulse pill while ignoring drags and control buttons", async () => {
    const hud = mountHudIsland({
      initialSnapshot: defaultSnapshot({ state: "ambient" }),
    });
    await Promise.resolve();

    const pillPrimary = document.getElementById("pill-primary")!;
    const hideBtn = document.getElementById("hide-btn")!;

    // Dragging >= 4px does not open the main window.
    pillPrimary.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        clientX: 40,
        clientY: 20,
      }),
    );
    pillPrimary.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        clientX: 48,
        clientY: 20,
      }),
    );
    expect(hud.openInLinger).not.toHaveBeenCalled();

    // Clicking a control button inside .pill-controls does not open the main window.
    hideBtn.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        clientX: 300,
        clientY: 20,
      }),
    );
    hideBtn.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        clientX: 300,
        clientY: 20,
      }),
    );
    expect(hud.openInLinger).not.toHaveBeenCalled();

    // Short-click (<4px) on ambient pill opens/focuses the main window.
    pillPrimary.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        clientX: 60,
        clientY: 20,
      }),
    );
    pillPrimary.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        clientX: 62,
        clientY: 21,
      }),
    );
    expect(hud.openInLinger).toHaveBeenCalledTimes(1);

    // Short-click (<4px) on live_pulse pill also opens/focuses the main window.
    hud.pushState(
      defaultSnapshot({
        state: "live_pulse",
        livePulse: {
          activeCount: 1,
          primaryAgentLabel: "Builder",
          actionLabel: "Running",
          extraCount: 0,
          completedRecently: false,
        },
      }),
    );
    pillPrimary.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        button: 0,
        clientX: 80,
        clientY: 24,
      }),
    );
    pillPrimary.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        clientX: 81,
        clientY: 24,
      }),
    );
    expect(hud.openInLinger).toHaveBeenCalledTimes(2);
  });

  it("allows 2-line wrapping on title/summary and keeps a concise 1-line summary visible on low-risk decisions", async () => {
    expect(rawPage).toMatch(/\.ny-title\s*\{[^}]*-webkit-line-clamp:\s*2/u);
    expect(rawPage).toMatch(/\.ny-summary\s*\{[^}]*-webkit-line-clamp:\s*2/u);
    expect(rawPage).toMatch(
      /\.needs-you-panel\[data-risk="low"\]\s+\.ny-summary\s*\{[^}]*-webkit-line-clamp:\s*1/u,
    );

    mountHudIsland({
      initialSnapshot: defaultSnapshot({
        state: "needs_you",
        needsYouItems: [
          {
            decisionId: "dec-low-summary",
            expectedVersion: 1,
            roomId: "room-1",
            roomName: "Code",
            requesterName: "Reviewer",
            kind: "runtime_permission",
            title: "Run unit test suite in apps/desktop workspace",
            actionSummary: "pnpm --filter @linger/desktop test",
            riskTier: "low",
            canInlineApprove: true,
            requiresSecondStepConfirm: false,
          },
        ],
      }),
    });
    await Promise.resolve();

    const summaryEl = document.getElementById("ny-action-summary")!;
    expect(summaryEl.hidden).toBe(false);
    expect(summaryEl.textContent).toBe("pnpm --filter @linger/desktop test");
  });

  it("expands the Raycast Activity & Quick Command Hub via toggle or Cmd+K, supports keyboard navigation, and renders cross-machine agents & progress ring", async () => {
    const hud = mountHudIsland({
      platform: "darwin",
      initialSnapshot: defaultSnapshot({
        state: "live_pulse",
        theme: "dark",
        livePulse: {
          activeCount: 3,
          primaryAgentLabel: "Builder",
          actionLabel: "Running",
          progressCurrent: 2,
          progressTotal: 4,
          extraCount: 2,
          completedRecently: false,
        },
        activeAgents: [
          {
            id: "local/builder",
            label: "Builder",
            status: "working",
            detail: "Running desktop vitest suite",
            isRemote: false,
            progressPercent: 50,
            roomId: "room-build",
          },
          {
            id: "mac-mini/reviewer",
            label: "Reviewer",
            status: "blocked",
            detail: "Waiting on approval",
            machine: "Mac mini M4",
            isRemote: true,
            roomId: "room-rev",
            terminal: { computerId: "mac-mini", address: "reviewer" },
          },
        ],
        waitingWorkItemsCount: 2,
        blockedTerminalsCount: 1,
        quickPanelShortcut: "⌘⌥Space",
      }),
    });
    await Promise.resolve();

    const blocked = document.getElementById("blocked-terminal-btn")!;
    expect(blocked.hidden).toBe(false);
    blocked.click();
    expect(hud.openInLinger).toHaveBeenCalledWith({
      terminal: { computerId: "mac-mini", address: "reviewer" },
    });
    hud.openInLinger.mockClear();
    // Progress ring renders in live_pulse with fractional arc and hidden checkmark.
    const ring = document.getElementById("progress-ring")!;
    const check = document.getElementById("progress-ring-check")!;
    expect(ring.hasAttribute("hidden")).toBe(false);
    expect(check.hasAttribute("hidden")).toBe(true);
    expect(ring.dataset.complete).toBeUndefined();

    // Open Hub via Cmd+K keyboard shortcut.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }),
    );
    expect(document.getElementById("drawer")?.hidden).toBe(false);
    expect(document.getElementById("hub-panel")?.hidden).toBe(false);

    const rows = [
      ...document.querySelectorAll<HTMLButtonElement>("#hub-list .hub-row"),
    ];
    // 2 active agents + 4 quick commands.
    expect(rows.length).toBe(6);
    expect(rows[0]?.dataset.selected).toBe("true");
    // Remote machine chip is displayed for cross-machine agent.
    const machineChips = [
      ...document.querySelectorAll<HTMLElement>(".machine-chip"),
    ];
    expect(machineChips.map((el) => el.textContent)).toContain("Mac mini M4");
    expect(machineChips[0]?.dataset.remote).toBe("true");
    // Quick Panel shortcut keycap is displayed.
    expect(document.getElementById("hub-list")?.textContent).toContain(
      "⌘⌥Space",
    );

    // ArrowDown moves selection to Reviewer (index 1) and Enter jumps directly to its terminal.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    expect(rows[1]?.dataset.selected).toBe("true");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(hud.openInLinger).toHaveBeenCalledWith({
      terminal: { computerId: "mac-mini", address: "reviewer" },
    });
    expect(document.getElementById("hub-panel")?.hidden).toBe(true);

    // Re-open via toggle button and click Ask Another Me command -> openQuickPanel("ask").
    document.getElementById("toggle-expand-btn")!.click();
    expect(document.getElementById("hub-panel")?.hidden).toBe(false);
    const askRow = document.querySelector<HTMLButtonElement>(
      '#hub-list .hub-row[data-command="ask"]',
    )!;
    askRow.click();
    expect(hud.openQuickPanel).toHaveBeenCalledWith("ask");

    // Completed live_pulse turns progress ring complete with checkmark visible.
    hud.pushState(
      defaultSnapshot({
        state: "live_pulse",
        livePulse: {
          activeCount: 0,
          primaryAgentLabel: "Builder",
          actionLabel: "Completed",
          progressCurrent: 4,
          progressTotal: 4,
          extraCount: 0,
          completedRecently: true,
        },
      }),
    );
    expect(ring.dataset.complete).toBe("true");
    expect(check.hasAttribute("hidden")).toBe(false);
  });

  it("hides HUD close icon during drop_hungry (single close control), cycles drop targets with arrows, and shows waiting counter in ambient pill", async () => {
    const hud = mountHudIsland({
      initialSnapshot: defaultSnapshot({
        state: "ambient",
        waitingWorkItemsCount: 2,
      }),
    });
    await Promise.resolve();

    const metaDot = document.getElementById("pill-meta-dot")!;
    expect(metaDot.hidden).toBe(false);
    expect(metaDot.textContent).toBe("2 waiting");

    hud.pushState(defaultSnapshot({ state: "drop_hungry" }));
    expect(document.getElementById("drop-close-btn")?.hidden).toBe(false);
    expect(document.getElementById("hide-btn")?.hidden).toBe(true);

    const pills = [
      ...document.querySelectorAll<HTMLButtonElement>(".drop-target-pill"),
    ];
    expect(pills[0]?.dataset.selected).toBe("true");
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(pills[1]?.dataset.selected).toBe("true");
  });

  it("keeps the World Radio clock intact when the city or station overflows (#2094)", async () => {
    const hud = mountHudIsland();
    await Promise.resolve();
    const primary = document.getElementById("pill-primary")!;
    const update = (city: string, localTime: string) =>
      hud.pushState(
        defaultSnapshot({
          worldRadio: {
            enabled: true,
            playing: false,
            buffering: true,
            muted: false,
            sourceMode: "world-radio",
            airGapped: false,
            stationId: "sample",
            stationName: "Sample FM",
            countryCode: "AU",
            city,
            localTime,
          },
        }),
      );

    for (const time of ["10:32", "≈10:32"]) {
      update("New South Wales", time);
      const clock = primary.querySelector(
        ".radio-pill-location > .radio-pill-clock",
      );
      expect(clock?.textContent?.trim()).toBe(time);
      expect(
        primary.querySelector(".radio-pill-line")?.getAttribute("title"),
      ).toBe(`New South Wales ${time} · Sample FM`);
    }
    expect(rawPage).toMatch(/\.radio-pill-location\s*\{[^}]*display:\s*flex/u);
    expect(rawPage).toMatch(/\.radio-pill-clock\s*\{[^}]*flex:\s*none/u);
    expect(rawPage).toMatch(
      /\.radio-pill-city[^{]*\{[^}]*text-overflow:\s*ellipsis/u,
    );

    update("Australia", "");
    expect(primary.querySelector(".radio-pill-clock")).toBeNull();
    expect(primary.textContent).toBe("Australia · Sample FM");
    update("", "10:32");
    expect(primary.textContent).toBe("10:32 · Sample FM");
    update("", "");
    expect(primary.textContent).toBe("Sample FM");

    hud.pushState(defaultSnapshot());
    expect(primary.textContent).toBe("Online · Idle");
    expect(primary.querySelector(".radio-pill-line")).toBeNull();
  });

  it("renders Raycast Braun World Radio pill, hover-expanded mini-card, flat paused wave, recall pulse, and preserves priority over radio", async () => {
    vi.useFakeTimers();
    // Aesthetic tokens: hairline borders & zero purple gradients.
    expect(rawPage).toContain(
      "--hud-radio-hairline: rgba(255, 255, 255, 0.08)",
    );
    expect(rawPage).toContain("--hud-radio-hairline: rgba(26, 26, 22, 0.1)");
    expect(rawPage).not.toMatch(
      /linear-gradient[^;]*purple|linear-gradient[^;]*#7c3aed|linear-gradient[^;]*#a855f7/iu,
    );

    const hud = mountHudIsland({
      initialSnapshot: defaultSnapshot({
        state: "ambient",
        theme: "dark",
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "🇯🇵JP",
          localTime: "03:14",
          icyTitle: "Nujabes — Feather",
          weatherLabel: "Clear 14°C",
          breakMode: {
            active: true,
            watchingCount: 2,
            recalled: false,
          },
        },
      }),
    });
    await Promise.resolve();

    // Collapsed pill: 2-letter mono ISO keycap (stripped of any flag emojis), single truncated line, active 4-bar wave, hairline controls.
    expect(document.getElementById("radio-iso-keycap")?.hidden).toBe(false);
    expect(document.getElementById("radio-iso-keycap")?.textContent).toBe("JP");
    expect(document.getElementById("pill-primary")?.textContent).toBe(
      "Tokyo 03:14 · J-Wave 81.3",
    );
    expect(document.getElementById("radio-wave")?.dataset.active).toBe("true");
    expect(document.getElementById("radio-next-btn")?.hidden).toBe(false);
    expect(document.getElementById("radio-toggle-btn")?.hidden).toBe(false);
    expect(document.getElementById("drawer")?.hidden).toBe(true);

    // Clicking pill hairline buttons dispatches next / toggle.
    document.getElementById("radio-next-btn")!.click();
    document.getElementById("radio-toggle-btn")!.click();
    expect(hud.worldRadioAction).toHaveBeenNthCalledWith(1, "next");
    expect(hud.worldRadioAction).toHaveBeenNthCalledWith(2, "toggle");

    // Hovering expands the mini-card within HUD_EXPANDED_MAX_HEIGHT (396).
    document
      .getElementById("island")!
      .dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    vi.advanceTimersByTime(180);
    expect(document.getElementById("radio-panel")?.hidden).toBe(false);
    const expandedCall = hud.setExpanded.mock.calls.at(-1)!;
    expect(expandedCall[0]).toBe(true);
    expect(Number(expandedCall[1])).toBeLessThanOrEqual(396);

    expect(document.getElementById("radio-card-iso")?.textContent).toBe("JP");
    expect(document.getElementById("radio-card-city")?.textContent).toBe(
      "Tokyo",
    );
    expect(
      document.getElementById("radio-card-clock-weather")?.textContent,
    ).toBe("03:14 · Clear 14°C");
    expect(document.getElementById("radio-card-station")?.textContent).toBe(
      "J-Wave 81.3",
    );
    expect(document.getElementById("radio-card-icy")?.textContent).toBe(
      "Nujabes — Feather",
    );
    expect(document.getElementById("radio-source-badge")?.textContent).toBe(
      "Audio stream · ↑ 0 B",
    );
    expect(document.getElementById("radio-watching-badge")?.textContent).toBe(
      "Break · Watching 2 Agents",
    );

    // Card actions: Roam Next, Mute, Open Break Stage.
    document.getElementById("radio-card-next-btn")!.click();
    document.getElementById("radio-card-mute-btn")!.click();
    document.getElementById("radio-card-stage-btn")!.click();
    expect(hud.worldRadioAction).toHaveBeenNthCalledWith(3, "next");
    expect(hud.worldRadioAction).toHaveBeenNthCalledWith(4, "mute");
    expect(hud.worldRadioAction).toHaveBeenNthCalledWith(5, "open_stage");

    // Local Ambient + muted + Break Recall Pulse: flat wave + Local Ambient badge + warm recall banner.
    hud.pushState(
      defaultSnapshot({
        state: "ambient",
        theme: "dark",
        worldRadio: {
          enabled: true,
          playing: false,
          buffering: false,
          muted: true,
          sourceMode: "local-ambient",
          airGapped: true,
          stationId: "local-rain",
          stationName: "Rain on Cedar",
          city: "",
          countryCode: "",
          localTime: "",
          breakMode: {
            active: true,
            watchingCount: 1,
            recalled: true,
            recallReason: "Builder finished tests",
          },
        },
      }),
    );
    expect(document.getElementById("island")?.dataset.radioRecalled).toBe(
      "true",
    );
    expect(document.getElementById("radio-panel")?.hidden).toBe(false);
    expect(document.getElementById("radio-wave")?.dataset.active).toBe("false");
    expect(document.getElementById("radio-card-wave")?.dataset.active).toBe(
      "false",
    );
    expect(document.getElementById("radio-source-badge")?.textContent).toBe(
      "Local Ambient · Air-Gapped",
    );
    expect(document.getElementById("radio-recall-banner")?.hidden).toBe(false);
    expect(document.getElementById("radio-recall-title")?.textContent).toBe(
      "Agent ready — Return to desk",
    );
    expect(document.getElementById("radio-recall-reason")?.textContent).toBe(
      "An Agent needs your input",
    );

    document.getElementById("radio-recall-return-btn")!.click();
    expect(hud.worldRadioAction).toHaveBeenLastCalledWith("break_recall");

    // Bitrate-equipped world-radio stream renders explicit kbps badge without dangling arrow placeholder.
    hud.pushState(
      defaultSnapshot({
        state: "ambient",
        theme: "dark",
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "JP",
          localTime: "03:14",
          bitrateKbps: 128,
        },
      }),
    );
    document
      .getElementById("island")!
      .dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    vi.advanceTimersByTime(180);
    expect(document.getElementById("radio-source-badge")?.textContent).toBe(
      "Audio ↓ 128 kbps · ↑ 0 B",
    );

    // Strict priority: needs_you ALWAYS obscures radio pill & mini-card!
    hud.pushState(
      defaultSnapshot({
        state: "needs_you",
        needsYouItems: [
          {
            decisionId: "dec-urgent",
            expectedVersion: 1,
            roomId: "room-1",
            roomName: "Deploy",
            requesterName: "Ops",
            kind: "runtime_permission",
            title: "Run production migration",
            riskTier: "high",
            canInlineApprove: true,
            requiresSecondStepConfirm: true,
          },
        ],
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "JP",
          localTime: "03:14",
          breakMode: { active: true, watchingCount: 1, recalled: true },
        },
      }),
    );
    expect(document.getElementById("needs-you-panel")?.hidden).toBe(false);
    expect(document.getElementById("radio-panel")?.hidden).toBe(true);
    expect(document.getElementById("radio-iso-keycap")?.hidden).toBe(true);
    expect(document.getElementById("radio-next-btn")?.hidden).toBe(true);
    expect(document.getElementById("radio-toggle-btn")?.hidden).toBe(true);

    // Strict priority: drop_hungry also completely hides radio UI.
    hud.pushState(
      defaultSnapshot({
        state: "drop_hungry",
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "JP",
          localTime: "03:14",
        },
      }),
    );
    expect(document.getElementById("drop-panel")?.hidden).toBe(false);
    expect(document.getElementById("radio-panel")?.hidden).toBe(true);
    expect(document.getElementById("radio-iso-keycap")?.hidden).toBe(true);
  });

  it("localizes zh-CN World Radio recall enums, raw WMO weather labels, and bitrate badges (#1127)", async () => {
    vi.useFakeTimers();
    const hud = mountHudIsland({
      language: "zh-CN",
      initialSnapshot: defaultSnapshot({
        state: "ambient",
        theme: "dark",
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "JP",
          localTime: "03:14",
          bitrateKbps: 128,
          weatherLabel: "18\u00b0C clear",
          breakMode: {
            active: true,
            watchingCount: 1,
            recalled: true,
            recallReason: "agent_completed",
          },
        },
      }),
    });
    await Promise.resolve();

    expect(document.getElementById("radio-panel")?.hidden).toBe(false);
    expect(document.getElementById("radio-recall-reason")?.textContent).toBe(
      "\u4f60\u7684 Agent \u5df2\u5b8c\u6210\u4efb\u52a1",
    );
    expect(
      document.getElementById("radio-card-clock-weather")?.textContent,
    ).toBe("03:14 \u00b7 18\u00b0C \u6674\u6717");
    expect(document.getElementById("radio-source-badge")?.textContent).toBe(
      "\u97f3\u9891 \u2193 128 kbps \u00b7 \u2191 0 B",
    );

    hud.pushState(
      defaultSnapshot({
        state: "ambient",
        theme: "dark",
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "JP",
          localTime: "03:14",
          breakMode: {
            active: true,
            watchingCount: 1,
            recalled: true,
            recallReason: "needs_you",
          },
        },
      }),
    );
    expect(document.getElementById("radio-recall-reason")?.textContent).toBe(
      "\u6709 Agent \u9700\u8981\u4f60\u5904\u7406",
    );
    expect(document.getElementById("radio-source-badge")?.textContent).toBe(
      "\u97f3\u9891\u6d41 \u00b7 \u2191 0 B",
    );

    hud.pushState(
      defaultSnapshot({
        state: "ambient",
        theme: "dark",
        worldRadio: {
          enabled: true,
          playing: true,
          buffering: false,
          muted: false,
          sourceMode: "world-radio",
          airGapped: false,
          stationId: "jp-tokyo-jwave",
          stationName: "J-Wave 81.3",
          city: "Tokyo",
          countryCode: "JP",
          localTime: "03:14",
          breakMode: {
            active: true,
            watchingCount: 0,
            recalled: true,
            recallReason: "break_timer_complete",
          },
        },
      }),
    );
    expect(document.getElementById("radio-recall-reason")?.textContent).toBe(
      "\u4f11\u6574\u8ba1\u65f6\u5df2\u7ed3\u675f",
    );
  });

  it("tolerates null activeAgents, needsYouItems, and dropTargets entries without aborting render", async () => {
    const hud = mountHudIsland({
      language: "zh-CN",
      initialSnapshot: defaultSnapshot({
        state: "ambient",
        activeAgents: [null] as unknown as HudSnapshot["activeAgents"],
        needsYouItems: [null] as unknown as HudSnapshot["needsYouItems"],
        dropTargets: [null] as unknown as HudSnapshot["dropTargets"],
      }),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.getElementById("pill-primary")?.textContent).toBe(
      "Online · Idle",
    );
    expect(document.getElementById("blocked-terminal-btn")?.hidden).toBe(true);

    // Expanding Hub with mixed [null, validAgent] renders the valid agent cleanly.
    hud.pushState(
      defaultSnapshot({
        state: "ambient",
        activeAgents: [
          null,
          {
            id: "agent-1",
            label: "Another Me",
            status: "working",
            detail: "Checking status",
          },
        ] as unknown as HudSnapshot["activeAgents"],
      }),
    );
    document.getElementById("toggle-expand-btn")!.click();
    expect(document.getElementById("hub-panel")?.hidden).toBe(false);
    expect(document.getElementById("hub-list")?.textContent).toContain(
      "Another Me",
    );

    // Null snapshot push is safely ignored without throwing.
    expect(() => hud.pushState(null as unknown as HudSnapshot)).not.toThrow();
  });
});

describe("#3600 HUD error surface sanitization", () => {
  it.each(["en", "zh-CN"] as const)(
    "falls back for prototype recall reasons and IPC error payloads (%s)",
    async (language) => {
      const leak = String.raw`127.0.0.1:18789 [::1]:18789 ws://127.0.0.1 http://0.0.0.0 http://10.0.0.5:8080 file:///home/demo/x /opt/secret/bin sk_live_synthetic token=secret_val api_key=secret_val SQLITE_CORRUPT DAEMON_UNREACHABLE C:\Users\demo\AppData\daemon.sock at ipc.js:142 Bearer sk_synthetic_placeholder`;
      const hud = mountHudIsland({
        language,
        initialSnapshot: defaultSnapshot({
          worldRadio: {
            enabled: true,
            playing: false,
            breakMode: {
              active: true,
              recalled: true,
              recallReason: "toString",
            },
          },
        } as unknown as Partial<HudSnapshot>),
        decideResult: {
          ok: false,
          code: "INTERNAL_ERROR",
          message: leak,
        } as unknown as HudDecisionResult,
        handoffResult: {
          ok: false,
          code: "INTERNAL_ERROR",
          message: leak,
        } as unknown as HudDropHandoffResult,
      });
      await Promise.resolve();
      expect(document.getElementById("radio-recall-reason")?.textContent).toBe(
        language === "zh-CN"
          ? zhCN.hudIsland.radioRecallReasonNeedsYou
          : "An Agent needs your input",
      );
      expect(
        document.getElementById("radio-recall-reason")?.textContent,
      ).not.toContain("toString");

      hud.pushState(
        defaultSnapshot({
          state: "needs_you",
          needsYouItems: [
            {
              decisionId: "d1",
              expectedVersion: 1,
              roomId: "room-am",
              roomName: "Another Me",
              requesterName: "Another Me",
              title: "Review this",
              riskTier: "low",
              canInlineApprove: true,
              kind: "approval",
              requiresSecondStepConfirm: false,
            },
          ],
        }),
      );
      expect(() =>
        (
          document.getElementById("ny-approve-btn") as HTMLButtonElement
        ).click(),
      ).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();
      expect(document.getElementById("ny-status")?.textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val|SQLITE_CORRUPT|DAEMON_UNREACHABLE|C:\\Users|file:\/\/\/etc|ipc\.js|Bearer|sk_synthetic_placeholder/,
      );

      const drop = mountHudIsland({
        language,
        initialSnapshot: defaultSnapshot({ state: "drop_hungry" }),
        handoffResult: {
          ok: false,
          code: "INTERNAL_ERROR",
          message: leak,
        } as unknown as HudDropHandoffResult,
      });
      const event = new Event("drop", {
        bubbles: true,
        cancelable: true,
      }) as Event & { dataTransfer: { files: File[] } };
      Object.defineProperty(event, "dataTransfer", {
        value: { files: [new File(["x"], "demo.txt")] },
      });
      document.dispatchEvent(event);
      await Promise.resolve();
      await Promise.resolve();
      expect(document.getElementById("drop-status")?.textContent).not.toMatch(
        /127\.0\.0\.1:18789|\[::1\]:18789|ws:\/\/127\.0\.0\.1|http:\/\/0\.0\.0\.0|10\.0\.0\.5:8080|file:\/\/\/home\/demo|\/opt\/secret\/bin|sk_live_synthetic|token=secret_val|api_key=secret_val|SQLITE_CORRUPT|DAEMON_UNREACHABLE|C:\\Users|file:\/\/\/etc|ipc\.js|Bearer|sk_synthetic_placeholder/,
      );
      expect(drop.handoffFiles).toHaveBeenCalled();
    },
  );
});

describe("#3672 nested malformed HUD dropTargets and worldRadio hardening", () => {
  it.each(["en", "zh-CN"] as const)(
    "guards non-string dropTargets[].label and worldRadio string fields without throwing (%s)",
    async (language) => {
      const hud = mountHudIsland({
        language,
        initialSnapshot: defaultSnapshot({
          state: "ambient",
          worldRadio: {
            enabled: true,
            playing: true,
            buffering: false,
            muted: false,
            countryCode: "JP",
            city: "Tokyo",
            localTime: "10:15",
            stationName: "Shibuya FM",
            sourceMode: "world-radio",
          },
        } as unknown as Partial<HudSnapshot>),
      });
      await Promise.resolve();
      await Promise.resolve();

      document.getElementById("toggle-expand-btn")!.click();

      expect(() =>
        hud.pushState(
          defaultSnapshot({
            state: "drop_hungry",
            dropTargets: [
              { roomId: "room-num", label: 12345, isDefault: true },
              { roomId: "room-obj", label: { bad: true } },
              { roomId: "room-ok", label: "Studio" },
            ] as unknown as HudSnapshot["dropTargets"],
            worldRadio: {
              enabled: true,
              playing: true,
              buffering: false,
              muted: false,
              countryCode: "JP",
              city: 123,
              localTime: 456,
              stationName: 789,
              sourceMode: "local-ambient",
            },
          } as unknown as Partial<HudSnapshot>),
        ),
      ).not.toThrow();

      const pills = [
        ...document.querySelectorAll<HTMLButtonElement>(".drop-target-pill"),
      ];
      expect(pills.map((pill) => pill.title)).toEqual([
        "Another Me",
        "Another Me",
        "Studio",
      ]);
      expect(
        pills.map(
          (pill) => pill.querySelector(".drop-target-pill-name")?.textContent,
        ),
      ).toEqual(["Another Me", "Another Me", "Studio"]);
      expect(
        pills.map(
          (pill) => pill.querySelector(".drop-target-pill-avatar")?.textContent,
        ),
      ).toEqual(["A", "A", "S"]);

      expect(() =>
        hud.pushState(
          defaultSnapshot({
            state: "ambient",
            dropTargets: [
              { roomId: "room-num", label: 12345, isDefault: true },
            ] as unknown as HudSnapshot["dropTargets"],
            worldRadio: {
              enabled: true,
              playing: true,
              buffering: false,
              muted: false,
              countryCode: "JP",
              city: 123,
              localTime: 456,
              stationName: 789,
              sourceMode: "local-ambient",
            },
          } as unknown as Partial<HudSnapshot>),
        ),
      ).not.toThrow();

      expect(() =>
        document.getElementById("toggle-expand-btn")!.click(),
      ).not.toThrow();

      const expectedFallback =
        language === "zh-CN"
          ? zhCN.hudIsland.radioSourceLocalAmbient
          : "Local Ambient";
      expect(document.getElementById("radio-card-station")?.textContent).toBe(
        expectedFallback,
      );
      expect(
        (document.getElementById("radio-card-city") as HTMLElement).hidden,
      ).toBe(true);
      expect(document.getElementById("pill-primary")?.textContent).toBe(
        expectedFallback,
      );
      expect(
        (document.getElementById("radio-card-clock-weather") as HTMLElement)
          .hidden,
      ).toBe(true);

      // When stationName differs from the Local Ambient city label, radio-card-city stays visible.
      hud.pushState(
        defaultSnapshot({
          state: "ambient",
          worldRadio: {
            enabled: true,
            playing: true,
            buffering: false,
            muted: false,
            countryCode: "JP",
            city: 123,
            localTime: 456,
            stationName: "Rain on Cedar",
            sourceMode: "local-ambient",
          },
        } as unknown as Partial<HudSnapshot>),
      );
      expect(document.getElementById("radio-card-station")?.textContent).toBe(
        "Rain on Cedar",
      );
      expect(document.getElementById("radio-card-city")?.textContent).toBe(
        expectedFallback,
      );
      expect(
        (document.getElementById("radio-card-city") as HTMLElement).hidden,
      ).toBe(false);
    },
  );
});

describe("#3710 BCP-47 and non-empty catalog hardening in hud-island.html", () => {
  it.each(["en", "zh-CN"] as const)(
    "rejects POSIX zh_CN partial catalogs, empty catalogs, and malformed entries without degrading HUD labels (%s)",
    async (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const hud = mountHudIsland({
        language,
        initialSnapshot: defaultSnapshot({
          state: "ambient",
          blockedTerminalsCount: 2,
        }),
      });
      await Promise.resolve();
      await Promise.resolve();

      const expected =
        language === "zh-CN"
          ? {
              two: zhCN.hudIsland.blockedBadge.replace("{count}", "2"),
              five: zhCN.hudIsland.blockedBadge.replace("{count}", "5"),
              expand: zhCN.hudIsland.expandHud,
              openDrop: zhCN.hudIsland.openDropPanel,
              hide: zhCN.hudIsland.hideHud,
              openInLinger: zhCN.hudIsland.openInLinger,
            }
          : {
              two: "2 blocked",
              five: "5 blocked",
              expand: "Expand",
              openDrop: "Drop files",
              hide: "Hide HUD",
              openInLinger: "Open in LingerX",
            };

      expect(document.documentElement.lang).toBe(language);
      expect(document.getElementById("pill-meta-dot")?.textContent).toBe(
        expected.two,
      );

      const badPayloads: unknown[] = [
        null,
        undefined,
        // P1-2: POSIX zh_CN partial catalog
        {
          language: "zh_CN",
          messages: {
            blockedBadge: ["zh_CN", "{count} blocked"],
            ambientIdle: ["zh_CN", "Idle"],
          },
        },
        // P1-3: empty and null-proto empty catalogs
        { language: otherLanguage, messages: {} },
        { language: otherLanguage, messages: Object.create(null) },
        // Malformed entries
        { language: otherLanguage, messages: { bogus: 123 } },
        {
          language: otherLanguage,
          messages: { expandHud: ["zh_CN", "Expand"] },
        },
      ];

      for (const bad of badPayloads) {
        expect(() => hud.pushRawLanguage(bad)).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(
        document.getElementById("toggle-expand-btn")?.getAttribute("title"),
      ).toBe(expected.expand);
      expect(
        document
          .getElementById("toggle-expand-btn")
          ?.getAttribute("aria-label"),
      ).toBe(expected.expand);
      expect(
        document.getElementById("open-drop-btn")?.getAttribute("title"),
      ).toBe(expected.openDrop);
      expect(
        document.getElementById("open-drop-btn")?.getAttribute("aria-label"),
      ).toBe(expected.openDrop);
      expect(document.getElementById("hide-btn")?.getAttribute("title")).toBe(
        expected.hide,
      );
      expect(
        document.getElementById("hide-btn")?.getAttribute("aria-label"),
      ).toBe(expected.hide);
      expect(
        document.querySelector('[data-t="openInLinger"]')?.textContent,
      ).toBe(expected.openInLinger);

      for (const rawKey of [
        "expandHud",
        "openDropPanel",
        "openInLinger",
        "hideHud",
        "blockedBadge",
      ]) {
        expect(
          document.getElementById("toggle-expand-btn")?.getAttribute("title"),
        ).not.toBe(rawKey);
        expect(
          document.getElementById("hide-btn")?.getAttribute("title"),
        ).not.toBe(rawKey);
        expect(
          document.querySelector('[data-t="openInLinger"]')?.textContent,
        ).not.toBe(rawKey);
      }

      expect(() =>
        hud.pushState(
          defaultSnapshot({ state: "ambient", blockedTerminalsCount: 5 }),
        ),
      ).not.toThrow();
      expect(document.getElementById("pill-meta-dot")?.textContent).toBe(
        expected.five,
      );

      // Subsequent valid canonicalizable BCP-47 payload still switches cleanly.
      const validOther = resolvePageMessages(hudIslandMessages, otherLanguage);
      hud.pushRawLanguage({
        language: otherLanguage === "zh-CN" ? "zh-cn" : "en-US",
        messages: validOther.messages,
      });
      expect(document.documentElement.lang).toBe(
        otherLanguage === "zh-CN" ? "zh-CN" : "en-US",
      );
      expect(
        document.getElementById("toggle-expand-btn")?.getAttribute("title"),
      ).toBe(otherLanguage === "zh-CN" ? zhCN.hudIsland.expandHud : "Expand");
      expect(document.getElementById("pill-meta-dot")?.textContent).toBe(
        otherLanguage === "zh-CN"
          ? zhCN.hudIsland.blockedBadge.replace("{count}", "5")
          : "5 blocked",
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "rejects sparse, partial, and prototype-key catalogs atomically and recovers on full catalog (%s)",
    async (language) => {
      const otherLanguage = language === "zh-CN" ? "en" : "zh-CN";
      const hud = mountHudIsland({
        language,
        initialSnapshot: defaultSnapshot({
          state: "ambient",
          blockedTerminalsCount: 3,
        }),
      });
      await Promise.resolve();
      await Promise.resolve();

      const expectedExpand =
        language === "zh-CN" ? zhCN.hudIsland.expandHud : "Expand";
      const expectedOpenInLinger =
        language === "zh-CN" ? zhCN.hudIsland.openInLinger : "Open in LingerX";
      const validOther = resolvePageMessages(
        hudIslandMessages,
        otherLanguage,
      ).messages;
      const partialMissingOne = { ...validOther } as Record<string, unknown>;
      delete partialMissingOne.expandHud;
      const protoOnly = JSON.parse(
        `{"__proto__":["${otherLanguage}","x"],"constructor":["${otherLanguage}","x"]}`,
      ) as Record<string, unknown>;
      const fullWithProto = JSON.parse(
        JSON.stringify(validOther).replace(
          /^\{/u,
          `{"__proto__":["${otherLanguage}","x"],`,
        ),
      ) as Record<string, unknown>;

      for (const badMessages of [
        { bogusKey: [otherLanguage, "x"] },
        protoOnly,
        fullWithProto,
        partialMissingOne,
      ]) {
        expect(() =>
          hud.pushRawLanguage({
            language: otherLanguage,
            messages: badMessages,
          }),
        ).not.toThrow();
      }

      expect(document.documentElement.lang).toBe(language);
      expect(
        document.getElementById("toggle-expand-btn")?.getAttribute("title"),
      ).toBe(expectedExpand);
      expect(
        document.querySelector('[data-t="openInLinger"]')?.textContent,
      ).toBe(expectedOpenInLinger);

      hud.pushRawLanguage({ language: otherLanguage, messages: validOther });
      expect(document.documentElement.lang).toBe(otherLanguage);
      expect(
        document.getElementById("toggle-expand-btn")?.getAttribute("title"),
      ).toBe(otherLanguage === "zh-CN" ? zhCN.hudIsland.expandHud : "Expand");
      expect(
        document.querySelector('[data-t="openInLinger"]')?.textContent,
      ).toBe(
        otherLanguage === "zh-CN"
          ? zhCN.hudIsland.openInLinger
          : "Open in LingerX",
      );
    },
  );
});
