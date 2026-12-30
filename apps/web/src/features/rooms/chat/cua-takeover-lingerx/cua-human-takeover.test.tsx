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

import { resetThemeForTest, setThemePreference } from "@/app/theme";
import {
  resetOpenKitchenStoreForTests,
  sendOpenKitchenTakeoverInput,
} from "@/features/open-kitchen/open-kitchen-store";
import type {
  CuaHumanTakeoverState,
  OpenKitchenBridgeApi,
  OpenKitchenSnapshot,
  OpenKitchenTakeoverInput,
  OpenKitchenWindow,
} from "@/features/open-kitchen/open-kitchen-types";
import { RoomOpenKitchenDockSlot } from "@/features/open-kitchen/room-open-kitchen-dock-slot";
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
import {
  resetCuaHumanTakeoverStoreForTests,
  updateCuaHumanTakeoverPrefs,
} from "./cua-human-takeover-store";

const FORBIDDEN_JARGON_RE =
  /\b(?:CUA|CGEventTap|HID|hook|debounce|uiruntime|compatibility mode)\b|\u517c\u5bb9\u964d\u7ea7\u6a21\u5f0f/iu;

function installMockOpenKitchenBridge(initial?: Partial<OpenKitchenSnapshot>) {
  const subscribers = new Set<(snap: OpenKitchenSnapshot) => void>();
  const sentInputs: Array<{
    sessionId: string;
    input: OpenKitchenTakeoverInput;
  }> = [];
  let seq = 1;
  let snapshot: OpenKitchenSnapshot = {
    daemonInstanceId: "inst-test-1",
    stateSeq: seq,
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    sessions: [],
    humanTakeover: {
      daemonInstanceId: "inst-test-1",
      stateSeq: seq,
      status: "monitoring",
      paused: false,
      manualHold: false,
      remainingMs: 0,
      resumeDelayMs: 3000,
      activeOperations: 1,
      activeRoomIds: ["room-A"],
      listenerHealth: "active",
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
    seq += 1;
    const nextSeq =
      next.stateSeq !== undefined && next.stateSeq > seq ? next.stateSeq : seq;
    seq = nextSeq;
    snapshot = {
      ...next,
      daemonInstanceId: next.daemonInstanceId ?? "inst-test-1",
      stateSeq: nextSeq,
    };
    for (const cb of subscribers) cb(snapshot);
  };

  const emitRaw = (next: OpenKitchenSnapshot) => {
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
  return { bridge, emit, emitRaw, sentInputs, getSnapshot: () => snapshot };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  resetThemeForTest();
  resetOpenKitchenStoreForTests();
  resetCuaHumanTakeoverStoreForTests();
  delete (window as OpenKitchenWindow).lingerDesktop;
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themeVariant;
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

    render(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);

    const toggle = await waitFor(() => {
      const el = screen.getByTestId("cua-human-takeover-toggle");
      expect(el).not.toBeDisabled();
      return el;
    });
    expect(toggle).toBeChecked();
    expect(screen.getByTestId("cua-human-takeover-delay-3")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByTestId("cua-human-takeover-privacy-note"),
    ).toHaveTextContent(zhTakeoverShard.cuaHumanTakeover.privacyNote);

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

  it("refuses fake saves in plain Web, disables remote computer edits, and surfaces listener degradation honestly (P1-07, P1-08)", async () => {
    await setLanguage("zh-CN");
    delete (window as OpenKitchenWindow).lingerDesktop;

    // Plain Web must return ok=false (UNSUPPORTED) and never claim success.
    const webRes = await updateCuaHumanTakeoverPrefs({ resumeDelaySeconds: 0 });
    expect(webRes.ok).toBe(false);
    expect(webRes.code).toBe("UNSUPPORTED");

    const { unmount } = render(<CuaHumanTakeoverSettingsSection />);
    expect(screen.getByTestId("cua-human-takeover-settings")).toHaveAttribute(
      "data-availability",
      "web",
    );
    expect(screen.getByTestId("cua-human-takeover-toggle")).toBeDisabled();
    expect(screen.getByTestId("cua-human-takeover-delay-0")).toBeDisabled();
    expect(screen.getByTestId("cua-human-takeover-delay-0")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(
      screen.getByTestId("cua-human-takeover-unavailable-notice"),
    ).toHaveTextContent(zhTakeoverShard.cuaHumanTakeover.unavailableWebNotice);
    unmount();

    // Remote computer selection on Desktop must stay disabled with honest notice.
    installMockOpenKitchenBridge({
      humanTakeover: {
        status: "monitoring",
        paused: false,
        manualHold: false,
        remainingMs: 0,
        resumeDelayMs: 3000,
        activeOperations: 1,
        listenerHealth: "unavailable",
        listenerDegraded: true,
        listenerDegradedReason: "helper_exited",
        updatedAt: "2026-12-22T08:00:01Z",
      },
    });
    const remoteView = render(
      <CuaHumanTakeoverSettingsSection hostAvailability="remote" />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("cua-human-takeover-settings")).toHaveAttribute(
        "data-availability",
        "remote",
      ),
    );
    expect(screen.getByTestId("cua-human-takeover-toggle")).toBeDisabled();
    expect(
      screen.getByTestId("cua-human-takeover-unavailable-notice"),
    ).toHaveTextContent(
      zhTakeoverShard.cuaHumanTakeover.unavailableRemoteNotice,
    );
    remoteView.unmount();

    // Local computer with unavailable/degraded listener surfaces honest warning!
    render(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);
    const degradedNotice = await screen.findByTestId(
      "cua-human-takeover-degraded-notice",
    );
    expect(degradedNotice).toHaveAttribute(
      "data-listener-health",
      "unavailable",
    );
    expect(degradedNotice).toHaveTextContent(
      zhTakeoverShard.cuaHumanTakeover.listenerUnavailableNotice,
    );
  });
});

describe("CuaHumanTakeoverBanner & Room Scoping / Stale GET Ordering", () => {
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

  it("scopes control errors and pending actions to the current room and pause", async () => {
    const resume = vi.fn().mockResolvedValue({ ok: false });
    function banner(roomId: string, pauseId: string) {
      return (
        <CuaHumanTakeoverBanner
          onResumeNow={resume}
          roomId={roomId}
          stateOverride={{
            activeOperations: 1,
            activeRoomIds: ["A", "B"],
            manualHold: true,
            paused: true,
            pauseId,
            remainingMs: 0,
            resumeDelayMs: 3000,
            status: "paused_manual",
            updatedAt: "2026-12-22T08:00:01Z",
          }}
        />
      );
    }
    const { rerender } = render(banner("A", "one"));
    const button = () => screen.getByTestId("cua-human-takeover-resume-btn");
    fireEvent.click(button());
    expect(await screen.findByRole("alert")).toBeVisible();
    rerender(banner("B", "one"));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(button());
    expect(await screen.findByRole("alert")).toBeVisible();
    rerender(banner("B", "two"));
    expect(screen.queryByRole("alert")).toBeNull();

    let finishResume: (result: { ok: boolean }) => void;
    const pending = new Promise<{ ok: boolean }>((resolve) => {
      finishResume = resolve;
    });
    resume.mockReturnValueOnce(pending);
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    rerender(banner("B", "three"));
    expect(button()).toBeEnabled();
    await act(async () => finishResume({ ok: false }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("applies real product light/dark/black theme attributes and exercises Keep Control -> Resume Now -> Stop Control (P2-06)", async () => {
    await setLanguage("zh-CN");
    const pausedCountdown: CuaHumanTakeoverState = {
      pauseId: "pause-test-1",
      status: "paused_countdown",
      paused: true,
      manualHold: false,
      remainingMs: 2800,
      resumeDelayMs: 3000,
      lastInputKind: "pointer",
      activeOperations: 1,
      activeRoomIds: ["room-A"],
      updatedAt: "2026-12-22T08:00:01Z",
    };
    const { emit, sentInputs, getSnapshot } = installMockOpenKitchenBridge({
      humanTakeover: pausedCountdown,
    });

    const themes = [
      { pref: "light" as const, theme: "light", variant: undefined },
      { pref: "dark" as const, theme: "dark", variant: undefined },
      { pref: "black" as const, theme: "dark", variant: "black" },
    ];
    for (const entry of themes) {
      setThemePreference(entry.pref);
      expect(document.documentElement.dataset.theme).toBe(entry.theme);
      expect(document.documentElement.dataset.themeVariant).toBe(entry.variant);

      const { unmount } = render(<CuaHumanTakeoverBanner roomId="room-A" />);
      const banner = await screen.findByTestId("cua-human-takeover-banner");
      expect(banner).toHaveAttribute("data-state", "paused_countdown");
      expect(banner).toHaveAttribute("data-pause-id", "pause-test-1");
      expect(
        screen.getByTestId("cua-human-takeover-status-text"),
      ).toHaveTextContent(
        /\u4f60\u6b63\u5728\u64cd\u4f5c\u7535\u8111\uff0c\u52a9\u624b\u5df2\u6682\u505c.*\u505c\u624b 3 \u79d2\u540e\u81ea\u52a8\u7ee7\u7eed/u,
      );
      expect(screen.getByTestId("cua-human-takeover-progress")).toHaveAttribute(
        "role",
        "progressbar",
      );
      expect(screen.getByTestId("cua-human-takeover-resume-btn")).toBeVisible();
      expect(screen.getByTestId("cua-human-takeover-keep-btn")).toBeVisible();
      unmount();
    }

    render(<CuaHumanTakeoverBanner roomId="room-A" />);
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

    fireEvent.click(screen.getByTestId("cua-human-takeover-resume-btn"));
    await waitFor(() =>
      expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull(),
    );

    act(() => {
      emit({
        ...getSnapshot(),
        humanTakeover: {
          ...pausedCountdown,
          pauseId: "pause-test-2",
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
      {
        type: "human_takeover_control",
        action: "keep_control",
        pauseId: "pause-test-1",
        roomId: "room-A",
        scope: "room",
      },
      {
        type: "human_takeover_control",
        action: "resume_now",
        pauseId: "pause-test-1",
        roomId: "room-A",
        scope: "room",
      },
      {
        type: "human_takeover_control",
        action: "stop_control",
        pauseId: "pause-test-2",
        roomId: "room-A",
        scope: "room",
      },
    ]);
  });

  it("hides banner in unrelated rooms and prevents stale in-flight GET from resurrecting a dismissed banner (P1-09, P1-10)", async () => {
    let emitSSE: ((snap: OpenKitchenSnapshot) => void) | undefined;
    let resolvePendingGet: ((snap: OpenKitchenSnapshot) => void) | undefined;
    const sent: Array<{ sessionId: string; input: OpenKitchenTakeoverInput }> =
      [];

    const pausedSnap: OpenKitchenSnapshot = {
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [],
      humanTakeover: {
        pauseId: "pause-room-a-1",
        paused: true,
        status: "paused_manual",
        activeOperations: 1,
        activeRoomIds: ["room-A"],
        manualHold: true,
        remainingMs: 0,
        resumeDelayMs: 3000,
        updatedAt: "2026-12-22T08:00:00Z",
      },
      updatedAt: "2026-12-22T08:00:00Z",
    };
    const idleSnap: OpenKitchenSnapshot = {
      ...pausedSnap,
      humanTakeover: {
        ...pausedSnap.humanTakeover!,
        pauseId: undefined,
        paused: false,
        status: "monitoring",
        manualHold: false,
        updatedAt: "2026-12-22T08:00:02Z",
      },
      updatedAt: "2026-12-22T08:00:02Z",
    };

    const bridge: OpenKitchenBridgeApi = {
      getState: vi.fn(
        () =>
          new Promise<OpenKitchenSnapshot>((resolve) => {
            resolvePendingGet = resolve;
          }),
      ),
      subscribe: vi.fn((cb) => {
        emitSSE = cb;
        return () => {};
      }),
      setWatching: vi.fn(async () => ({ ok: true })),
      startTakeover: vi.fn(async () => ({ ok: true })),
      resumeTakeover: vi.fn(async () => ({ ok: true })),
      sendTakeoverInput: vi.fn(async (sessionId, input) => {
        sent.push({ sessionId, input });
        return { ok: true, snapshot: idleSnap };
      }),
      stopSession: vi.fn(async () => ({ ok: true })),
      listProfileSites: vi.fn(async () => ({
        profileIsolated: true,
        sites: [],
      })),
      clearSiteSession: vi.fn(async () => ({ ok: true })),
      clearAllSessions: vi.fn(async () => ({ ok: true })),
    };
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    const slot = (roomId: string) => (
      <RoomOpenKitchenDockSlot
        dock={{ roomId, standalone: true, entries: [] }}
      />
    );
    const view = render(slot("room-A"));
    act(() => {
      emitSSE?.(pausedSnap);
    });
    await screen.findByTestId("cua-human-takeover-banner");

    // Switching to an unrelated room MUST hide the banner completely!
    view.rerender(slot("unrelated-room-B"));
    expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();

    // Switching back to room-A shows the banner and sends room-scoped Stop.
    view.rerender(slot("room-A"));
    fireEvent.click(await screen.findByTestId("cua-human-takeover-stop-btn"));
    await waitFor(() =>
      expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull(),
    );
    expect(sent).toEqual([
      {
        sessionId: "cua:human-takeover",
        input: {
          type: "human_takeover_control",
          action: "stop_control",
          pauseId: "pause-room-a-1",
          roomId: "room-A",
          scope: "room",
        },
      },
    ]);

    // Deliver newer idle SSE, then resolve the stale in-flight initial GET:
    // the stale GET MUST be dropped and never resurrect the banner!
    act(() => {
      emitSSE?.(idleSnap);
    });
    await act(async () => {
      resolvePendingGet?.(pausedSnap);
    });
    expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();
  });

  it.each(["same", "restart", "disconnect", "bridge-swap"] as const)(
    "never resurrects dismissed banner or Stop button on late %s response (P1-10)",
    async (mode) => {
      const makeSnap = (
        daemonInstanceId: string,
        stateSeq: number,
        paused: boolean,
      ): OpenKitchenSnapshot => ({
        daemonInstanceId,
        stateSeq,
        available: true,
        packInstalled: true,
        airgapEnabled: false,
        sessions: [],
        humanTakeoverPrefs: { enabled: true, resumeDelaySeconds: 3 },
        humanTakeover: {
          daemonInstanceId,
          stateSeq,
          paused,
          pauseId: paused ? `p-${daemonInstanceId}` : undefined,
          status: paused ? "paused_manual" : "monitoring",
          activeRoomIds: ["A"],
          pausedRoomIds: paused ? ["A"] : [],
          activeOperations: 1,
          manualHold: paused,
          remainingMs: 0,
          resumeDelayMs: 3000,
          updatedAt: "2026-12-22T08:00:00Z",
        },
        updatedAt: "2026-12-22T08:00:00Z",
      });

      const createBridge = () => {
        let emitFn: ((snap: OpenKitchenSnapshot) => void) | undefined;
        let resolveGet: ((snap: OpenKitchenSnapshot) => void) | undefined;
        let resolveMut:
          | ((res: { ok: boolean; snapshot?: OpenKitchenSnapshot }) => void)
          | undefined;
        const api: OpenKitchenBridgeApi = {
          subscribe: vi.fn((cb) => {
            emitFn = cb;
            return () => {};
          }),
          getState: vi.fn(
            () =>
              new Promise<OpenKitchenSnapshot>((resolve) => {
                resolveGet = resolve;
              }),
          ),
          setWatching: vi.fn(async () => ({ ok: true })),
          startTakeover: vi.fn(async () => ({ ok: true })),
          resumeTakeover: vi.fn(async () => ({ ok: true })),
          sendTakeoverInput: vi.fn(
            () =>
              new Promise<{ ok: boolean; snapshot?: OpenKitchenSnapshot }>(
                (resolve) => {
                  resolveMut = resolve;
                },
              ),
          ),
          stopSession: vi.fn(async () => ({ ok: true })),
          listProfileSites: vi.fn(async () => ({
            profileIsolated: true,
            sites: [],
          })),
          clearSiteSession: vi.fn(async () => ({ ok: true })),
          clearAllSessions: vi.fn(async () => ({ ok: true })),
        };
        (window as OpenKitchenWindow).lingerDesktop = { openKitchen: api };
        return {
          emit: (snap: OpenKitchenSnapshot) => act(() => emitFn?.(snap)),
          finishGet: (snap: OpenKitchenSnapshot) =>
            act(async () => resolveGet?.(snap)),
          finishMut: (res: { ok: boolean; snapshot?: OpenKitchenSnapshot }) =>
            act(async () => resolveMut?.(res)),
        };
      };

      const slot = (
        <RoomOpenKitchenDockSlot
          dock={{ roomId: "A", standalone: true, entries: [] }}
        />
      );
      const b1 = createBridge();
      const view = render(slot);
      const paused = makeSnap("one", 8, true);
      b1.emit(paused);
      await screen.findByTestId("cua-human-takeover-banner");

      if (mode === "bridge-swap") {
        const job = sendOpenKitchenTakeoverInput("cua:human-takeover", {
          type: "human_takeover_control",
          pauseId: "p-one",
          roomId: "A",
          scope: "room",
          action: "keep_control",
        });
        view.unmount();
        const b2 = createBridge();
        render(slot);
        b2.emit(makeSnap("two", 1, false));
        expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();
        await b1.finishMut({ ok: true, snapshot: makeSnap("one", 9, true) });
        await job;
      } else {
        b1.emit(
          mode === "disconnect"
            ? {
                available: false,
                packInstalled: false,
                airgapEnabled: false,
                sessions: [],
                updatedAt: "2026-12-22T08:00:05Z",
              }
            : mode === "restart"
              ? makeSnap("two", 1, false)
              : makeSnap("one", 9, false),
        );
        expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();
        await b1.finishGet(paused);
      }

      expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();
      expect(screen.queryByTestId("cua-human-takeover-stop-btn")).toBeNull();
    },
  );

  it("hides banner when activeRoomIds is omitted and never borrows another room's urgent session (P1-09)", async () => {
    const { emit } = installMockOpenKitchenBridge();
    render(
      <RoomOpenKitchenDockSlot
        dock={{ roomId: "A", standalone: true, entries: [] }}
      />,
    );
    act(() => {
      emit({
        daemonInstanceId: "one",
        stateSeq: 10,
        available: true,
        packInstalled: true,
        airgapEnabled: false,
        sessions: [
          {
            sessionId: "B-urgent",
            roomId: "B",
            state: "needs_takeover",
            canTakeOver: true,
            interactive: true,
            isolated: true,
            frameSeq: 1,
            updatedAt: "2026-12-22T08:00:00Z",
          },
        ],
        humanTakeover: {
          daemonInstanceId: "one",
          stateSeq: 10,
          paused: true,
          pauseId: "p-one",
          status: "paused_manual",
          activeOperations: 1,
          manualHold: true,
          remainingMs: 0,
          resumeDelayMs: 3000,
          updatedAt: "2026-12-22T08:00:00Z",
        },
        updatedAt: "2026-12-22T08:00:00Z",
      });
    });
    expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();
  });

  it("shows plain-human unavailable notice with manual Stop while running unpaused (P1-07)", async () => {
    await setLanguage("zh-CN");
    const { emit, sentInputs } = installMockOpenKitchenBridge();
    render(
      <RoomOpenKitchenDockSlot
        dock={{ roomId: "A", standalone: true, entries: [] }}
      />,
    );
    act(() => {
      emit({
        daemonInstanceId: "one",
        stateSeq: 12,
        available: true,
        packInstalled: true,
        airgapEnabled: false,
        sessions: [],
        humanTakeover: {
          daemonInstanceId: "one",
          stateSeq: 12,
          paused: false,
          status: "monitoring",
          activeRoomIds: ["A"],
          activeOperations: 1,
          roomStates: {
            A: {
              status: "monitoring",
              paused: false,
              manualHold: false,
              faultStopToken: "ft-room-a-single",
              remainingMs: 0,
              activeOperations: 1,
            },
          },
          manualHold: false,
          remainingMs: 0,
          resumeDelayMs: 3000,
          listenerHealth: "unavailable",
          listenerDegraded: true,
          updatedAt: "2026-12-22T08:00:00Z",
        },
        updatedAt: "2026-12-22T08:00:00Z",
      });
    });

    const notice = await screen.findByTestId(
      "cua-human-takeover-banner-degraded",
    );
    expect(notice.textContent).toBe(
      zhTakeoverShard.cuaHumanTakeover.bannerListenerUnavailableCopy,
    );
    expect(notice.textContent).not.toMatch(FORBIDDEN_JARGON_RE);
    const stopBtn = screen.getByTestId("cua-human-takeover-stop-btn");
    fireEvent.click(stopBtn);
    await waitFor(() => expect(sentInputs).toHaveLength(1));
    expect(sentInputs[0]!.input).toEqual({
      type: "human_takeover_control",
      action: "stop_control",
      reason: "listener_unavailable",
      faultStopToken: "ft-room-a-single",
      roomId: "A",
      scope: "room",
    });
  });

  it("rejects equal-seq pre-disconnect replay, handles A running unavailable while B paused, isolates per-room modes, and drops old bridge mutations (P1-07, P1-09, P1-10, R3-P2-01)", async () => {
    await setLanguage("zh-CN");
    const makeSnap = (
      daemonInstanceId: string,
      stateSeq: number,
      paused: boolean,
    ): OpenKitchenSnapshot => ({
      daemonInstanceId,
      stateSeq,
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [],
      humanTakeoverPrefs: { enabled: true, resumeDelaySeconds: 3 },
      humanTakeover: {
        daemonInstanceId,
        stateSeq,
        paused,
        ...(paused ? { pauseId: `p-${daemonInstanceId}` } : {}),
        status: paused ? "paused_manual" : "monitoring",
        activeRoomIds: ["A"],
        activeOperations: 1,
        manualHold: paused,
        remainingMs: 0,
        resumeDelayMs: 3000,
        updatedAt: "2026-12-22T09:00:00Z",
      },
      updatedAt: "2026-12-22T09:00:00Z",
    });

    // 1) Replaying equal-seq pre-disconnect snapshot one/8 MUST NOT resurrect banner.
    const b1 = installMockOpenKitchenBridge();
    const view1 = render(
      <RoomOpenKitchenDockSlot
        dock={{ roomId: "A", standalone: true, entries: [] }}
      />,
    );
    const pausedOne8 = makeSnap("one", 8, true);
    act(() => b1.emitRaw(pausedOne8));
    await screen.findByTestId("cua-human-takeover-banner");

    act(() =>
      b1.emitRaw({
        available: false,
        packInstalled: true,
        airgapEnabled: false,
        sessions: [],
        updatedAt: "2026-12-22T09:00:01Z",
      }),
    );
    expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();

    // Exact equal-seq replay one/8 must be rejected!
    act(() => b1.emitRaw(pausedOne8));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();

    // 2) Room B paused while Room A is running unpaused with listener unavailable:
    //    Room A MUST show unavailable warning + Stop WITH Room A's faultStopToken
    //    and WITHOUT Room B's pauseId!
    act(() =>
      b1.emitRaw({
        ...makeSnap("one", 9, true),
        humanTakeover: {
          ...makeSnap("one", 9, true).humanTakeover!,
          activeRoomIds: ["A", "B"],
          activeOperations: 2,
          pausedRoomIds: ["B"],
          roomPauseIds: { B: "p-room-b" },
          roomStates: {
            A: {
              status: "monitoring",
              paused: false,
              manualHold: false,
              faultStopToken: "ft-room-a-gen7",
              remainingMs: 0,
              activeOperations: 1,
            },
            B: {
              status: "paused_manual",
              paused: true,
              manualHold: true,
              pauseId: "p-room-b",
              remainingMs: 0,
              activeOperations: 1,
            },
          },
          monitorGeneration: 7,
          listenerHealth: "unavailable",
          listenerDegraded: true,
        },
      }),
    );
    const unavailableBanner = await screen.findByTestId(
      "cua-human-takeover-banner",
    );
    expect(unavailableBanner).toHaveAttribute(
      "data-state",
      "listener_unavailable",
    );
    expect(unavailableBanner).toHaveAttribute("data-pause-id", "");
    fireEvent.click(screen.getByTestId("cua-human-takeover-stop-btn"));
    await waitFor(() => expect(b1.sentInputs).toHaveLength(1));
    expect(b1.sentInputs[0]!.input).toEqual({
      type: "human_takeover_control",
      action: "stop_control",
      reason: "listener_unavailable",
      faultStopToken: "ft-room-a-gen7",
      monitorGeneration: 7,
      roomId: "A",
      scope: "room",
    });

    // 3) Room A paused_manual while Room B paused_countdown: Room A MUST render
    //    its own roomStates.A (paused_manual), NEVER Room B's countdown!
    act(() =>
      b1.emitRaw({
        ...makeSnap("one", 10, true),
        humanTakeover: {
          ...makeSnap("one", 10, true).humanTakeover!,
          status: "paused_countdown",
          manualHold: false,
          remainingMs: 2800,
          activeRoomIds: ["A", "B"],
          pausedRoomIds: ["A", "B"],
          roomPauseIds: { A: "p-a", B: "p-b" },
          roomStates: {
            A: {
              status: "paused_manual",
              paused: true,
              manualHold: true,
              pauseId: "p-a",
              remainingMs: 0,
              activeOperations: 1,
            },
            B: {
              status: "paused_countdown",
              paused: true,
              manualHold: false,
              pauseId: "p-b",
              remainingMs: 2800,
              activeOperations: 1,
            },
          },
        },
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("cua-human-takeover-banner")).toHaveAttribute(
        "data-state",
        "paused_manual",
      );
    });
    expect(screen.queryByTestId("cua-human-takeover-progress")).toBeNull();
    expect(
      screen.getByTestId("cua-human-takeover-status-text").textContent,
    ).toBe(zhTakeoverShard.cuaHumanTakeover.bannerManualCopy);
    view1.unmount();

    // 4) Replacing window.lingerDesktop.openKitchen in-place without unmounting
    //    MUST discard a late mutation response from the old bridge!
    resetOpenKitchenStoreForTests();
    let resolveOldMutation:
      | ((val: { ok: boolean; snapshot?: OpenKitchenSnapshot }) => void)
      | undefined;
    let emitOld: ((snap: OpenKitchenSnapshot) => void) | undefined;
    const oldBridge: OpenKitchenBridgeApi = {
      subscribe: vi.fn((cb) => {
        emitOld = cb;
        return () => {};
      }),
      getState: vi.fn(() => new Promise<OpenKitchenSnapshot | null>(() => {})),
      setWatching: vi.fn(async () => ({ ok: true })),
      startTakeover: vi.fn(async () => ({ ok: true })),
      resumeTakeover: vi.fn(async () => ({ ok: true })),
      sendTakeoverInput: vi.fn(
        () =>
          new Promise<{ ok: boolean; snapshot?: OpenKitchenSnapshot }>(
            (resolve) => {
              resolveOldMutation = resolve;
            },
          ),
      ),
      stopSession: vi.fn(async () => ({ ok: true })),
      listProfileSites: vi.fn(async () => ({
        profileIsolated: true,
        sites: [],
      })),
      clearSiteSession: vi.fn(async () => ({ ok: true })),
      clearAllSessions: vi.fn(async () => ({ ok: true })),
    };
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: oldBridge };
    const view2 = render(
      <RoomOpenKitchenDockSlot
        dock={{ roomId: "A", standalone: true, entries: [] }}
      />,
    );
    act(() => emitOld?.(makeSnap("one", 8, false)));

    const pendingJob = sendOpenKitchenTakeoverInput("cua:human-takeover", {
      type: "human_takeover_control",
      pauseId: "p-one",
      roomId: "A",
      scope: "room",
      action: "keep_control",
    });

    // Replace bridge IN PLACE while component stays mounted.
    installMockOpenKitchenBridge();
    view2.rerender(
      <RoomOpenKitchenDockSlot
        dock={{ roomId: "A", standalone: true, entries: [] }}
      />,
    );

    await act(async () => {
      resolveOldMutation?.({ ok: true, snapshot: makeSnap("one", 9, true) });
      await pendingJob;
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(screen.queryByTestId("cua-human-takeover-banner")).toBeNull();
  });

  it("keeps previous trusted toggle value and surfaces error when prefs readback fails to confirm (N-P2-02)", async () => {
    await setLanguage("zh-CN");
    let emitFn: ((snap: OpenKitchenSnapshot) => void) | undefined;
    const baseSnap: OpenKitchenSnapshot = {
      daemonInstanceId: "one",
      stateSeq: 5,
      available: true,
      packInstalled: true,
      airgapEnabled: false,
      sessions: [],
      humanTakeoverPrefs: { enabled: true, resumeDelaySeconds: 3 },
      updatedAt: "2026-12-22T08:00:00Z",
    };
    const bridge: OpenKitchenBridgeApi = {
      subscribe: vi.fn((cb) => {
        emitFn = cb;
        return () => {};
      }),
      getState: vi.fn(async () => baseSnap),
      setWatching: vi.fn(async () => ({ ok: true })),
      startTakeover: vi.fn(async () => ({ ok: true })),
      resumeTakeover: vi.fn(async () => ({ ok: true })),
      sendTakeoverInput: vi.fn(async () => ({
        ok: true,
        // Simulates malformed/unconfirmed daemon response that still reports enabled=true.
        snapshot: { ...baseSnap, stateSeq: 6 },
      })),
      stopSession: vi.fn(async () => ({ ok: true })),
      listProfileSites: vi.fn(async () => ({
        profileIsolated: true,
        sites: [],
      })),
      clearSiteSession: vi.fn(async () => ({ ok: true })),
      clearAllSessions: vi.fn(async () => ({ ok: true })),
    };
    (window as OpenKitchenWindow).lingerDesktop = { openKitchen: bridge };

    render(<CuaHumanTakeoverSettingsSection hostAvailability="local" />);
    act(() => emitFn?.(baseSnap));

    const toggle = screen.getByTestId("cua-human-takeover-toggle");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);

    const errBanner = await screen.findByTestId(
      "cua-human-takeover-save-error",
    );
    expect(errBanner).toBeVisible();
    expect(toggle).toBeChecked();
  });

  it("routes room banner controls via cua:human-takeover even when an adjacent browser card exists in the same room (R4-P2-01)", async () => {
    await setLanguage("zh-CN");
    const mock = installMockOpenKitchenBridge();
    render(
      <RoomOpenKitchenDockSlot
        dock={{ roomId: "A", standalone: true, entries: [] }}
      />,
    );

    // Room A has BOTH an active browser PiP card ("browser") AND a manual desktop pause ("p-desktop").
    act(() => {
      mock.emitRaw({
        daemonInstanceId: "inst-r5",
        stateSeq: 12,
        available: true,
        packInstalled: true,
        airgapEnabled: false,
        activeSessionId: "browser",
        sessions: [
          {
            sessionId: "browser",
            roomId: "A",
            state: "browsing",
            frameSeq: 1,
            canTakeOver: true,
            interactive: false,
            isolated: true,
            updatedAt: "2026-12-22T09:00:00Z",
          },
        ],
        humanTakeover: {
          daemonInstanceId: "inst-r5",
          stateSeq: 12,
          paused: true,
          pauseId: "p-browser",
          status: "paused_countdown",
          manualHold: false,
          remainingMs: 2500,
          resumeDelayMs: 3000,
          activeOperations: 2,
          activeRoomIds: ["A"],
          pausedRoomIds: ["A"],
          roomPauseIds: { A: "p-desktop" },
          roomStates: {
            A: {
              status: "paused_manual",
              paused: true,
              manualHold: true,
              pauseId: "p-desktop",
              remainingMs: 0,
              activeOperations: 2,
            },
          },
          updatedAt: "2026-12-22T09:00:00Z",
        },
        updatedAt: "2026-12-22T09:00:00Z",
      });
    });

    const banner = await screen.findByTestId("cua-human-takeover-banner");
    expect(banner).toHaveAttribute("data-pause-id", "p-desktop");
    expect(banner).toHaveAttribute("data-state", "paused_manual");

    fireEvent.click(screen.getByTestId("cua-human-takeover-resume-btn"));
    await waitFor(() => expect(mock.sentInputs).toHaveLength(1));
    expect(mock.sentInputs[0]).toEqual({
      sessionId: "cua:human-takeover",
      input: {
        type: "human_takeover_control",
        action: "resume_now",
        pauseId: "p-desktop",
        roomId: "A",
        scope: "room",
      },
    });

    fireEvent.click(screen.getByTestId("cua-human-takeover-stop-btn"));
    await waitFor(() => expect(mock.sentInputs).toHaveLength(2));
    expect(mock.sentInputs[1]).toEqual({
      sessionId: "cua:human-takeover",
      input: {
        type: "human_takeover_control",
        action: "stop_control",
        pauseId: "p-desktop",
        roomId: "A",
        scope: "room",
      },
    });
  });
});
