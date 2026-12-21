// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetOpenKitchenStoreForTests } from "@/features/open-kitchen/open-kitchen-store";
import type {
  CuaHumanTakeoverState,
  OpenKitchenBridgeApi,
  OpenKitchenSnapshot,
  OpenKitchenTakeoverInput,
  OpenKitchenWindow,
} from "@/features/open-kitchen/open-kitchen-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhTakeoverShard from "@/i18n/locales/lingerx/cua-human-takeover.zh-CN.json";

import { cuaHumanTakeoverMessages } from "./cua-human-takeover.messages";
import { CuaHumanTakeoverBanner } from "./cua-human-takeover-banner";
import {
  computeCountdownPercent,
  computeDisplayRemainingMs,
  formatRemainingSeconds,
} from "./cua-human-takeover-model";
import { CuaHumanTakeoverSettingsSection } from "./cua-human-takeover-settings-section";
import { resetCuaHumanTakeoverStoreForTests } from "./cua-human-takeover-store";

const FORBIDDEN_JARGON_RE =
  /\b(?:CUA|CGEventTap|HID|hook|debounce|uiruntime)\b/iu;

function installMockOpenKitchenBridge(initial?: Partial<OpenKitchenSnapshot>) {
  const subscribers = new Set<(snap: OpenKitchenSnapshot) => void>();
  const sentInputs: Array<{
    sessionId: string;
    input: OpenKitchenTakeoverInput;
  }> = [];
  let snapshot: OpenKitchenSnapshot = {
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    sessions: [],
    humanTakeover: {
      status: "monitoring",
      paused: false,
      manualHold: false,
      remainingMs: 0,
      resumeDelayMs: 3000,
      activeOperations: 1,
      updatedAt: "2026-12-22T08:00:00Z",
    },
    humanTakeoverPrefs: {
      enabled: true,
      resumeDelaySeconds: 3,
    },
    updatedAt: "2026-12-22T08:00:00Z",
    ...initial,
  };

  const emit = (next: OpenKitchenSnapshot) => {
    snapshot = next;
    for (const cb of subscribers) cb(snapshot);
  };

  const bridge: OpenKitchenBridgeApi = {
    getState: vi.fn(async () => snapshot),
    subscribe: vi.fn((cb) => {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    }),
    setWatching: vi.fn(async () => ({ ok: true, snapshot })),
    startTakeover: vi.fn(async () => ({ ok: true, snapshot })),
    resumeTakeover: vi.fn(async () => ({ ok: true, snapshot })),
    sendTakeoverInput: vi.fn(async (sessionId, input) => {
      sentInputs.push({ sessionId, input });
      if (input.type === "human_takeover_prefs") {
        const nextPrefs = {
          enabled:
            input.enabled ?? snapshot.humanTakeoverPrefs?.enabled ?? true,
          resumeDelaySeconds:
            input.resumeDelaySeconds ??
            snapshot.humanTakeoverPrefs?.resumeDelaySeconds ??
            3,
        };
        emit({ ...snapshot, humanTakeoverPrefs: nextPrefs });
      } else if (input.type === "human_takeover_control") {
        if (input.action === "resume_now") {
          emit({
            ...snapshot,
            humanTakeover: {
              ...(snapshot.humanTakeover ?? {
                status: "monitoring",
                paused: false,
                manualHold: false,
                remainingMs: 0,
                resumeDelayMs: 3000,
                activeOperations: 1,
                updatedAt: "2026-12-22T08:00:01Z",
              }),
              status: "monitoring",
              paused: false,
              manualHold: false,
              remainingMs: 0,
              updatedAt: "2026-12-22T08:00:02Z",
            },
          });
        } else if (input.action === "keep_control") {
          emit({
            ...snapshot,
            humanTakeover: {
              ...(snapshot.humanTakeover ?? {
                status: "paused_manual",
                paused: true,
                manualHold: true,
                remainingMs: 0,
                resumeDelayMs: 3000,
                activeOperations: 1,
                updatedAt: "2026-12-22T08:00:01Z",
              }),
              status: "paused_manual",
              paused: true,
              manualHold: true,
              remainingMs: 0,
              updatedAt: "2026-12-22T08:00:02Z",
            },
          });
        } else if (input.action === "stop_control") {
          emit({
            ...snapshot,
            humanTakeover: {
              status: "idle",
              paused: false,
              manualHold: false,
              remainingMs: 0,
              resumeDelayMs: 3000,
              activeOperations: 0,
              updatedAt: "2026-12-22T08:00:03Z",
            },
          });
        }
      }
      return { ok: true, snapshot };
    }),
    stopSession: vi.fn(async () => ({ ok: true, snapshot })),
    listProfileSites: vi.fn(async () => ({
      profileIsolated: true,
      sites: [],
    })),
    clearSiteSession: vi.fn(async () => ({ ok: true })),
    clearAllSessions: vi.fn(async () => ({ ok: true })),
  };

  (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };
  return { bridge, emit, sentInputs, getSnapshot: () => snapshot };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  resetOpenKitchenStoreForTests();
  resetCuaHumanTakeoverStoreForTests();
  delete (window as OpenKitchenWindow).lingerDesktop;
  document.documentElement.className = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("cua-human-takeover model & zero-jargon copy", () => {
  it("computes monotonic countdown and progress percentage safely", () => {
    expect(computeDisplayRemainingMs(3000, 1000, 1400)).toBe(2600);
    expect(computeDisplayRemainingMs(3000, 1000, 5000)).toBe(0);
    expect(computeDisplayRemainingMs(3000, 1000, 800)).toBe(3000);
    expect(formatRemainingSeconds(2450)).toBe("2.5");
    expect(formatRemainingSeconds(0)).toBe("0.0");
    expect(computeCountdownPercent(1500, 3000)).toBe(50);
    expect(computeCountdownPercent(0, 3000)).toBe(0);
  });

  it("contains zero developer jargon across both English and zh-CN catalogs", () => {
    for (const [key, msg] of Object.entries(cuaHumanTakeoverMessages)) {
      const text = typeof msg.source === "string" ? msg.source : "";
      expect(text, `EN ${key}`).not.toMatch(FORBIDDEN_JARGON_RE);
    }
    for (const [key, value] of Object.entries(
      zhTakeoverShard.cuaHumanTakeover,
    )) {
      expect(value, `zh-CN ${key}`).not.toMatch(FORBIDDEN_JARGON_RE);
      expect(
        value,
        `zh-CN ${key} uses standard computer-use copy`,
      ).not.toContain("\u684c\u9762\u64cd\u4f5c");
      expect(value, `zh-CN ${key} avoids polite pronoun`).not.toContain(
        "\u60a8",
      );
    }
  });
});

describe("CuaHumanTakeoverSettingsSection", () => {
  it("renders switch, all 5 delay presets, privacy assurance, and persists updates via daemon bridge", async () => {
    await setLanguage("zh-CN");
    const { sentInputs } = installMockOpenKitchenBridge();

    render(<CuaHumanTakeoverSettingsSection />);

    expect(screen.getByTestId("cua-human-takeover-settings")).toBeVisible();
    const toggle = screen.getByTestId("cua-human-takeover-toggle");
    expect(toggle).toBeChecked();
    expect(screen.getByTestId("cua-human-takeover-delay-3")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByTestId("cua-human-takeover-privacy-note"),
    ).toHaveTextContent(zhTakeoverShard.cuaHumanTakeover.privacyNote);

    // Switch auto-resume preset from 3s to 5s, then manual-only (0).
    fireEvent.click(screen.getByTestId("cua-human-takeover-delay-5"));
    await waitFor(() =>
      expect(screen.getByTestId("cua-human-takeover-delay-5")).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );

    fireEvent.click(screen.getByTestId("cua-human-takeover-delay-0"));
    await waitFor(() =>
      expect(screen.getByTestId("cua-human-takeover-delay-0")).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );

    // Disable master switch -> delay radio buttons become disabled.
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(screen.getByTestId("cua-human-takeover-delay-3")).toBeDisabled();

    expect(sentInputs).toEqual([
      {
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_prefs", resumeDelaySeconds: 5 },
      },
      {
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_prefs", resumeDelaySeconds: 0 },
      },
      {
        sessionId: "cua:human-takeover",
        input: { type: "human_takeover_prefs", enabled: false },
      },
    ]);
  });
});

describe("CuaHumanTakeoverBanner", () => {
  it("renders nothing when unpaused (zero visual noise)", () => {
    const idleState: CuaHumanTakeoverState = {
      status: "monitoring",
      paused: false,
      manualHold: false,
      remainingMs: 0,
      resumeDelayMs: 3000,
      activeOperations: 1,
      updatedAt: "2026-12-22T08:00:00Z",
    };

    const { container } = render(
      <CuaHumanTakeoverBanner stateOverride={idleState} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("displays countdown progress, handles Keep Control -> Manual Hold -> Resume Now, and supports all 3 themes", async () => {
    await setLanguage("zh-CN");
    const pausedCountdown: CuaHumanTakeoverState = {
      status: "paused_countdown",
      paused: true,
      manualHold: false,
      remainingMs: 2800,
      resumeDelayMs: 3000,
      lastInputKind: "pointer",
      activeOperations: 1,
      updatedAt: "2026-12-22T08:00:01Z",
    };
    const { emit, sentInputs, getSnapshot } = installMockOpenKitchenBridge({
      humanTakeover: pausedCountdown,
    });

    for (const themeClass of ["", "dark", "dark black"]) {
      document.documentElement.className = themeClass;
      const { unmount } = render(<CuaHumanTakeoverBanner />);

      const banner = await screen.findByTestId("cua-human-takeover-banner");
      expect(banner).toHaveAttribute("data-state", "paused_countdown");
      expect(
        screen.getByTestId("cua-human-takeover-status-text"),
      ).toHaveTextContent(
        /\u4f60\u6b63\u5728\u64cd\u4f5c\u7535\u8111\uff0c\u52a9\u624b\u5df2\u6682\u505c.*\u505c\u624b 3 \u79d2\u540e\u81ea\u52a8\u7ee7\u7eed/u,
      );
      expect(screen.getByTestId("cua-human-takeover-progress")).toHaveAttribute(
        "role",
        "progressbar",
      );
      expect(
        screen.getByTestId("cua-human-takeover-resume-btn"),
      ).toHaveTextContent(
        zhTakeoverShard.cuaHumanTakeover.bannerResumeNowAction,
      );
      expect(
        screen.getByTestId("cua-human-takeover-keep-btn"),
      ).toHaveTextContent(
        zhTakeoverShard.cuaHumanTakeover.bannerKeepControlAction,
      );
      unmount();
    }

    // Re-render and exercise Keep Control -> Manual Hold -> Resume Now live flow.
    render(<CuaHumanTakeoverBanner />);
    await screen.findByTestId("cua-human-takeover-banner");

    fireEvent.click(screen.getByTestId("cua-human-takeover-keep-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("cua-human-takeover-banner")).toHaveAttribute(
        "data-state",
        "paused_manual",
      ),
    );
    expect(screen.queryByTestId("cua-human-takeover-progress")).toBeNull();
    expect(screen.getByTestId("cua-human-takeover-stop-btn")).toHaveTextContent(
      zhTakeoverShard.cuaHumanTakeover.bannerStopControlAction,
    );

    // Click Resume Now -> banner disappears cleanly!
    fireEvent.click(screen.getByTestId("cua-human-takeover-resume-btn"));
    await waitFor(() =>
      expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull(),
    );

    // Emit another pause -> Stop Control terminates cleanly.
    act(() => {
      emit({
        ...getSnapshot(),
        humanTakeover: {
          ...pausedCountdown,
          status: "paused_manual",
          manualHold: true,
          remainingMs: 0,
          updatedAt: "2026-12-22T08:00:05Z",
        },
      });
    });
    const stopBtn = await screen.findByTestId("cua-human-takeover-stop-btn");
    fireEvent.click(stopBtn);
    await waitFor(() =>
      expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull(),
    );

    expect(sentInputs.map((entry) => entry.input)).toEqual([
      { type: "human_takeover_control", action: "keep_control" },
      { type: "human_takeover_control", action: "resume_now" },
      { type: "human_takeover_control", action: "stop_control" },
    ]);
  });
});
