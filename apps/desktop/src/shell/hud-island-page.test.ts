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
      decide,
      handoffFiles,
      resolveFilePaths,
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
    decide,
    handoffFiles,
    resolveFilePaths,
    pushState: (snap: HudSnapshot) => stateListener?.(snap),
    pushLanguage: (nextLang: "en" | "zh-CN") => {
      langListener?.(resolvePageMessages(hudIslandMessages, nextLang));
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

describe("hud-island.html 5-state UI, risk gating, drag-and-drop, and motion/theme rules", () => {
  it("defines Town Light/Dark tokens, spring easing, and prefers-reduced-motion safeguards", () => {
    expect(rawPage).toContain(
      "--app-ease-spring: cubic-bezier(0.16, 1, 0.3, 1)",
    );
    expect(rawPage).toContain("@media (prefers-reduced-motion: reduce)");
    expect(rawPage).toContain(':root[data-theme="dark"]');
  });

  it("renders ambient, live_pulse (+N badge), and handoff_ghost states cleanly", async () => {
    const hud = mountHudIsland({
      initialSnapshot: defaultSnapshot({ state: "ambient", theme: "dark" }),
    });
    await Promise.resolve();

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.getElementById("island")?.dataset.state).toBe("ambient");
    expect(document.getElementById("drawer")?.hidden).toBe(true);

    hud.pushState(
      defaultSnapshot({
        state: "live_pulse",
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
    expect(document.getElementById("pill-primary")?.textContent).toBe(
      "Builder · Running",
    );
    expect(document.getElementById("pill-secondary")?.textContent).toBe("1/4");
    expect(document.getElementById("count-pill")?.textContent).toBe("+2");

    hud.pushState(defaultSnapshot({ state: "handoff_ghost" }));
    expect(document.getElementById("island")?.dataset.state).toBe(
      "handoff_ghost",
    );
    expect(document.getElementById("pill-primary")?.textContent).toBe(
      "Handed off to phone",
    );
  });

  it("supports drag-and-drop file handoff with 1.5s confirmation and zh-CN copy", async () => {
    vi.useFakeTimers();
    const hud = mountHudIsland({
      language: "zh-CN",
      initialSnapshot: defaultSnapshot({ state: "drop_hungry" }),
    });
    await Promise.resolve();

    const select = document.getElementById("drop-target") as HTMLSelectElement;
    expect(select.value).toBe("room-am");

    const dragEnter = new Event("dragenter", {
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(dragEnter);
    expect(hud.setDropActive).toHaveBeenCalledWith(true);

    const dropEvent = new Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as Event & {
      dataTransfer: { files: File[] };
    };
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: { files: [new File(["hi"], "demo.png", { type: "image/png" })] },
    });
    document.dispatchEvent(dropEvent);
    await Promise.resolve();
    await Promise.resolve();

    expect(hud.handoffFiles).toHaveBeenCalledWith({
      targetRoomId: "room-am",
      filePaths: ["/tmp/demo.png"],
    });
    expect(document.getElementById("drop-status")?.textContent).toBe(
      zhCN.hudIsland.handedOffTo.replace("{name}", "Another Me"),
    );

    vi.advanceTimersByTime(1_500);
    expect(hud.setDropActive).toHaveBeenLastCalledWith(false);
  });

  it("requires explicit two-step confirmation for high-risk decisions and supports keyboard controls", async () => {
    const hud = mountHudIsland({
      platform: "darwin",
      initialSnapshot: defaultSnapshot({
        state: "needs_you",
        needsYouItems: [
          {
            decisionId: "dec-low",
            expectedVersion: 1,
            roomId: "room-1",
            roomName: "Code",
            requesterName: "Reviewer",
            kind: "runtime_permission",
            title: "Read git log",
            riskTier: "low",
            canInlineApprove: true,
            requiresSecondStepConfirm: false,
          },
          {
            decisionId: "dec-high",
            expectedVersion: 2,
            roomId: "room-2",
            roomName: "Deploy",
            requesterName: "Ops",
            kind: "runtime_permission",
            title: "Apply production diff",
            actionSummary: "Modifies database schema",
            riskTier: "high",
            canInlineApprove: true,
            requiresSecondStepConfirm: true,
          },
        ],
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

    // Cycle right to high-risk item #2.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    expect(document.getElementById("needs-you-panel")?.dataset.risk).toBe(
      "high",
    );
    expect(document.getElementById("ny-action-summary")?.hidden).toBe(false);
    expect(document.getElementById("ny-action-summary")?.textContent).toBe(
      "Modifies database schema",
    );

    // 1st click on high-risk Approve MUST arm confirmation banner, NOT submit blindly!
    document.getElementById("ny-approve-btn")!.click();
    expect(hud.decide).not.toHaveBeenCalled();
    expect(document.getElementById("ny-high-risk-banner")?.hidden).toBe(false);

    // Pressing Esc cancels high-risk confirmation before collapsing.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(document.getElementById("ny-high-risk-banner")?.hidden).toBe(true);
    expect(document.getElementById("drawer")?.hidden).toBe(false);

    // Arm again via Cmd+Enter (never blind submit!), then confirm via 2nd click.
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        metaKey: true,
        bubbles: true,
      }),
    );
    expect(hud.decide).not.toHaveBeenCalled();
    expect(document.getElementById("ny-high-risk-banner")?.hidden).toBe(false);

    document.getElementById("ny-confirm-high-btn")!.click();
    await Promise.resolve();
    expect(hud.decide).toHaveBeenCalledWith({
      decisionId: "dec-high",
      expectedVersion: 2,
      decision: "approve",
      confirmedHighRisk: true,
    });

    // Cycle back to low-risk item #1 and verify Cmd+Backspace declines directly.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Backspace",
        metaKey: true,
        bubbles: true,
      }),
    );
    await Promise.resolve();
    expect(hud.decide).toHaveBeenLastCalledWith({
      decisionId: "dec-low",
      expectedVersion: 1,
      decision: "deny",
      confirmedHighRisk: false,
    });

    // Clicking Open in LingerX and Reset Position invokes expected IPC actions.
    document.getElementById("ny-open-btn")!.click();
    expect(hud.openInLinger).toHaveBeenCalledWith({
      roomId: "room-1",
      decisionId: "dec-low",
    });

    document.getElementById("reset-pos-btn")!.click();
    expect(hud.resetPosition).toHaveBeenCalledOnce();

    // Live language update translates labels cleanly in place.
    hud.pushLanguage("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(document.getElementById("ny-risk-badge")?.textContent).toBe(
      zhCN.hudIsland.riskLow,
    );
  });
});
