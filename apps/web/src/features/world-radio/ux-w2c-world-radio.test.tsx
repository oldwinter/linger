// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BotFmMiniBar } from "@/features/bot-fm/bot-fm-mini-bar";
import {
  pauseBotFmForExclusiveAudio,
  resetBotFmForTest,
} from "@/features/bot-fm/store";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import * as worldRadioClient from "@/features/teamhub/world-radio-client";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { FALLBACK_SEED_STATIONS } from "./catalog";
import * as desktopBridge from "./desktop-bridge";
import {
  applyWorldRadioAiTunePrompt,
  dismissWorldRadioMiniBar,
  getWorldRadioState,
  initWorldRadioSession,
  pauseWorldRadio,
  resetWorldRadioForTest,
  resetWorldRadioSession,
  setWorldRadioAudioEngineFactoryForTest,
  setWorldRadioPopoverOpen,
  translateWorldRadioRecent15s,
  triggerWorldRadioBreakRecall,
  tuneWorldRadioStation,
} from "./store";
import type { WorldRadioStation } from "./types";
import type { WorldRadioAudioEngine } from "./world-radio-audio-engine";
import { WorldRadioPage } from "./world-radio-page";
import { WorldRadioPopover } from "./world-radio-popover";
import * as postcardModule from "./world-radio-postcard";
import { WorldRadioPostcardModal } from "./world-radio-postcard-modal";

function createFakeAudioEngine(): WorldRadioAudioEngine {
  return {
    playStream: vi.fn(async () => true),
    pause: vi.fn(),
    resume: vi.fn(async () => true),
    stop: vi.fn(),
    suspendSync: vi.fn(),
    setVolume: vi.fn(),
    setMuted: vi.fn(),
    setDuckFactor: vi.fn(),
    duck: vi.fn(),
    unduck: vi.fn(),
    playTuningStatic: vi.fn(),
    playDetentClick: vi.fn(),
    playCalmChime: vi.fn(),
    playVoiceDrop: vi.fn(async () => true),
    fadeOutAndPause: vi.fn(async () => {}),
    getSpectrum4: vi.fn(() => [0, 0, 0, 0] as const),
    getRecentBufferFillRatio: vi.fn(() => 0.8),
    captureRecentWavBase64: vi.fn(() => ({
      wavBase64: "UklGRg==",
      durationSec: 15,
    })),
    clearVolatileBuffer: vi.fn(),
    getStatus: vi.fn(() => "playing" as const),
  };
}

function makeStation(
  id: string,
  city: string,
  countryCode: string,
): WorldRadioStation {
  return {
    id,
    name: `${city} FM`,
    url: `https://streams.example.test/${id}.mp3`,
    countryCode,
    city,
    lat: 35.68,
    lon: 139.69,
    languages: ["ja"],
    tags: ["jazz"],
    bitrate: 128,
    codec: "MP3",
    httpsReady: true,
  };
}

afterEach(() => {
  cleanup();
  resetWorldRadioForTest();
  resetBotFmForTest();
  resetLanguageForTest();
  setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Wave 2C World Radio & Bot FM UX polish regressions", () => {
  it.each([
    ["Canberra ACT", -35.28, 149.13, "03:00"],
    ["Brisbane", -27.47, 153.03, "02:00"],
  ] as const)(
    "updates the %s HUD clock at the minute boundary without a metadata event",
    async (city, lat, lon, after) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-03T15:59:50Z"));
      const syncState = vi.fn();
      vi.stubGlobal("lingerDesktop", {
        worldRadio: { getBridge: async () => null, syncState },
      });
      vi.spyOn(worldRadioClient, "fetchWorldRadioWeather").mockResolvedValue(
        null,
      );
      setWorldRadioAudioEngineFactoryForTest(() => createFakeAudioEngine());
      initWorldRadioSession({ accountId: "clock-demo", labEnabled: true });
      const station = { ...makeStation("clock", city, "AU"), lat, lon };
      await tuneWorldRadioStation(station, { playStatic: false });
      expect(syncState).toHaveBeenLastCalledWith(
        expect.objectContaining({ localTime: "01:59" }),
      );
      syncState.mockClear();
      vi.advanceTimersByTime(10_100);
      expect(syncState).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ localTime: after }),
      );
      expect(getWorldRadioState().totalMinutes).toBe(0);
      pauseWorldRadio();
      syncState.mockClear();
      vi.advanceTimersByTime(60_000);
      expect(syncState).not.toHaveBeenCalled();
    },
  );

  it("clears pending translation state on session reset even when the old response arrives late", async () => {
    vi.spyOn(desktopBridge, "getWorldRadioDaemonBridge").mockResolvedValue(
      null,
    );
    const pending = translateWorldRadioRecent15s("en");
    expect(getWorldRadioState().translationBusy).toBe(true);
    resetWorldRadioSession();
    expect(getWorldRadioState().translationBusy).toBe(false);
    expect((await pending).unavailableReason).toBe("stale");
    expect(getWorldRadioState().lastTranslation).toBeNull();
    expect((await translateWorldRadioRecent15s("en")).unavailableReason).toBe(
      "bridge_unavailable",
    );
  });

  it("moves the clock description with the latest postcard and clears it for missing locations", async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(postcardModule, "renderWorldRadioPostcard").mockImplementation(
      async (canvas, options) => {
        if (options.station.lat !== 0)
          canvas.setAttribute("aria-description", "Estimated time 10:32");
      },
    );
    const props = {
      exploredCountriesCount: 1,
      onClose: vi.fn(),
      station: makeStation("preview", "Sample Bay", "AU"),
      theme: "nocturne-brass",
    } as const;
    const view = render(<WorldRadioPostcardModal {...props} />);
    const preview = screen.getByLabelText(
      "Travel postcard preview for Sample Bay",
    );
    await waitFor(() => expect(drawImage).toHaveBeenCalledOnce());
    expect(preview).toHaveAccessibleDescription("Estimated time 10:32");
    view.rerender(
      <WorldRadioPostcardModal
        {...props}
        station={{ ...props.station, lat: 0, lon: 0 }}
      />,
    );
    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(2));
    expect(preview).not.toHaveAccessibleDescription();
  });

  it("releases the downloaded PNG even when the postcard is closed immediately", async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(postcardModule, "renderWorldRadioPostcard").mockResolvedValue(
      undefined,
    );
    vi.spyOn(postcardModule, "exportPostcardPngBlob").mockResolvedValue(
      new Blob(["png"]),
    );
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const revoke = vi.fn();
    defineGlobalProperty(URL, "createObjectURL", {
      value: () => "blob:sample",
    });
    defineGlobalProperty(URL, "revokeObjectURL", { value: revoke });
    const view = render(
      <WorldRadioPostcardModal
        exploredCountriesCount={1}
        onClose={vi.fn()}
        station={makeStation("png", "Sample Bay", "AU")}
        theme="nocturne-brass"
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Download PNG" }));
    });
    view.unmount();
    vi.advanceTimersByTime(1_000);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:sample");
  });

  it("implements aria-modal, focus trap, focus restoration, Escape stopPropagation + IME guard, and localized zh-CN AI chips in WorldRadioPopover", async () => {
    initWorldRadioSession({ accountId: "acc-pop-a11y", labEnabled: true });
    setWorldRadioAudioEngineFactoryForTest(() => createFakeAudioEngine());

    // Create AI tune chips while English is active, then switch to zh-CN.
    await setLanguage("en");
    await act(async () => {
      await applyWorldRadioAiTunePrompt("3am Tokyo jazz, no English");
    });
    expect(getWorldRadioState().aiTuneChips.length).toBeGreaterThan(0);

    await setLanguage("zh-CN");

    const parentEscapeSpy = vi.fn();
    window.addEventListener("keydown", parentEscapeSpy);

    try {
      render(
        <MemoryRouter>
          <button
            data-testid="popover-opener-btn"
            onClick={() => setWorldRadioPopoverOpen(true)}
            type="button"
          >
            Open Tuner
          </button>
          <WorldRadioPopover tenantId="tenant-demo" />
        </MemoryRouter>,
      );

      const opener = screen.getByTestId("popover-opener-btn");
      opener.focus();
      expect(document.activeElement).toBe(opener);

      fireEvent.click(opener);

      const dialog = await screen.findByTestId("world-radio-popover");
      expect(dialog).toHaveAttribute("role", "dialog");
      expect(dialog).toHaveAttribute("aria-modal", "true");

      // Initial focus moves inside the dialog.
      expect(dialog.contains(document.activeElement)).toBe(true);

      // AI tune chips are localized in zh-CN (not stale English chip.label) and have no inverted data-voice-risk="never".
      const chipsWrap = within(dialog).getByTestId(
        "world-radio-popover-ai-chips",
      );
      expect(chipsWrap.textContent).toContain("\u7235\u58eb");
      expect(chipsWrap.textContent).toContain("\u65e5\u672c");
      expect(chipsWrap.textContent).not.toContain("Jazz");
      for (const chipBtn of within(chipsWrap).getAllByRole("button")) {
        expect(chipBtn).not.toHaveAttribute("data-voice-risk");
      }

      // Focus trap: Shift+Tab from first focusable wraps to last, Tab from last wraps to first.
      const focusables = [
        ...dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ];
      expect(focusables.length).toBeGreaterThan(2);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      first.focus();
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);

      fireEvent.keyDown(window, { key: "Tab", shiftKey: false });
      expect(document.activeElement).toBe(first);

      // Focus trap: Shift+Tab while focus sits on the root dialog container wraps cleanly to last.
      dialog.focus();
      expect(document.activeElement).toBe(dialog);
      const rootShiftTab = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Tab",
        shiftKey: true,
      });
      dialog.dispatchEvent(rootShiftTab);
      expect(rootShiftTab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);

      // IME composing Escape MUST NOT close the popover.
      fireEvent.keyDown(window, { key: "Escape", isComposing: true });
      expect(screen.getByTestId("world-radio-popover")).toBeVisible();

      fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
      expect(screen.getByTestId("world-radio-popover")).toBeVisible();

      // Normal Escape closes popover, stops propagation to underlying window listeners, and restores focus to opener.
      parentEscapeSpy.mockClear();
      fireEvent.keyDown(document.activeElement ?? dialog, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByTestId("world-radio-popover")).toBeNull();
      });
      expect(parentEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(opener);
    } finally {
      window.removeEventListener("keydown", parentEscapeSpy);
    }
  });

  it("discards stale 15s translation responses that resolve after switching from Station A to Station B", async () => {
    const stationA = makeStation("st-a", "Tokyo", "JP");
    const stationB = makeStation("st-b", "Lisbon", "PT");

    vi.spyOn(desktopBridge, "getWorldRadioDaemonBridge").mockResolvedValue({
      baseUrl: "http://127.0.0.1:4101",
      token: "test-token",
    });
    vi.spyOn(worldRadioClient, "fetchWorldRadioHealth").mockResolvedValue({
      ok: true,
      hasLocalAsr: true,
      hasLocalTts: false,
      airGapped: false,
    });
    vi.spyOn(worldRadioClient, "probeWorldRadioStream").mockResolvedValue({
      ok: true,
      finalUrl: stationA.url,
      bitrateKbps: 128,
    });
    vi.spyOn(worldRadioClient, "subscribeWorldRadioIcyEvents").mockReturnValue(
      () => {},
    );

    let resolveStationATranslation!: (value: {
      ok: boolean;
      original_text: string;
      translated_text: string;
      detected_language: string;
      model_name: string;
    }) => void;
    vi.spyOn(worldRadioClient, "translateWorldRadioRecent").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStationATranslation = resolve;
        }),
    );

    initWorldRadioSession({ accountId: "acc-tr-race", labEnabled: true });
    setWorldRadioAudioEngineFactoryForTest(() => createFakeAudioEngine());

    await tuneWorldRadioStation(stationA, { playStatic: false });
    expect(getWorldRadioState().currentStation?.id).toBe("st-a");

    // Start 15s translation on Station A (stays in-flight).
    const stationATranslationPromise = translateWorldRadioRecent15s("en");
    await waitFor(() => {
      expect(resolveStationATranslation).toBeTypeOf("function");
    });

    // Switch to Station B while Station A's translation is still in-flight.
    await tuneWorldRadioStation(stationB, { playStatic: false });
    expect(getWorldRadioState().currentStation?.id).toBe("st-b");
    expect(getWorldRadioState().lastTranslation).toBeNull();
    expect(getWorldRadioState().translationBusy).toBe(false);

    // Now Station A's stale translation resolves -> MUST be discarded; Station B stays untouched!
    resolveStationATranslation({
      ok: true,
      original_text: "Tokyo midnight jazz",
      translated_text: "Stale Station A caption",
      detected_language: "ja",
      model_name: "whisper-local",
    });
    const result = await stationATranslationPromise;
    expect(result.ok).toBe(false);
    expect(result.unavailableReason).toBe("stale");
    expect(getWorldRadioState().currentStation?.id).toBe("st-b");
    expect(getWorldRadioState().lastTranslation).toBeNull();
  });

  it("resets translationBusy and drops stale 15s translations on pause, dismiss, exclusive audio, and air-gapped branches so new translations succeed", async () => {
    const stationA = makeStation("st-busy-a", "Tokyo", "JP");

    vi.spyOn(desktopBridge, "getWorldRadioDaemonBridge").mockResolvedValue({
      baseUrl: "http://127.0.0.1:4101",
      token: "test-token",
    });
    vi.spyOn(worldRadioClient, "fetchWorldRadioHealth").mockResolvedValue({
      ok: true,
      hasLocalAsr: true,
      hasLocalTts: false,
      airGapped: false,
    });
    vi.spyOn(worldRadioClient, "probeWorldRadioStream").mockResolvedValue({
      ok: true,
      finalUrl: stationA.url,
      bitrateKbps: 128,
    });
    vi.spyOn(worldRadioClient, "subscribeWorldRadioIcyEvents").mockReturnValue(
      () => {},
    );

    interface TranslatePayload {
      ok: boolean;
      original_text: string;
      translated_text: string;
      detected_language: string;
      model_name: string;
    }
    const pendingResolvers: Array<(value: TranslatePayload) => void> = [];
    vi.spyOn(worldRadioClient, "translateWorldRadioRecent").mockImplementation(
      () =>
        new Promise<TranslatePayload>((resolve) => {
          pendingResolvers.push(resolve);
        }),
    );

    initWorldRadioSession({ accountId: "acc-tr-busy", labEnabled: true });
    setWorldRadioAudioEngineFactoryForTest(() => createFakeAudioEngine());

    async function assertInterruptClearsBusyAndAllowsRetry(
      interruptLabel: string,
      interruptAction: () => Promise<void> | void,
    ) {
      await tuneWorldRadioStation(stationA, { playStatic: false });
      const firstPromise = translateWorldRadioRecent15s("en");
      await waitFor(() => {
        expect(pendingResolvers.length).toBeGreaterThan(0);
      });
      const resolveStale = pendingResolvers.shift()!;
      expect(getWorldRadioState().translationBusy).toBe(true);

      await interruptAction();
      expect(getWorldRadioState().translationBusy).toBe(false);

      resolveStale({
        ok: true,
        original_text: `Stale ${interruptLabel}`,
        translated_text: `Stale caption (${interruptLabel})`,
        detected_language: "ja",
        model_name: "whisper-local",
      });
      const staleResult = await firstPromise;
      expect(staleResult.ok).toBe(false);
      expect(staleResult.unavailableReason).toBe("stale");
      expect(getWorldRadioState().translationBusy).toBe(false);
      expect(getWorldRadioState().lastTranslation).toBeNull();

      // Subsequent translation starts and resolves cleanly without getting stuck on busy.
      const nextPromise = translateWorldRadioRecent15s("en");
      await waitFor(() => {
        expect(pendingResolvers.length).toBeGreaterThan(0);
      });
      const resolveFresh = pendingResolvers.shift()!;
      resolveFresh({
        ok: true,
        original_text: `Fresh ${interruptLabel}`,
        translated_text: `Fresh caption (${interruptLabel})`,
        detected_language: "ja",
        model_name: "whisper-local",
      });
      const freshResult = await nextPromise;
      expect(freshResult.ok).toBe(true);
      expect(freshResult.translatedText).toBe(
        `Fresh caption (${interruptLabel})`,
      );
      expect(getWorldRadioState().translationBusy).toBe(false);
    }

    // 1. pauseWorldRadio()
    await assertInterruptClearsBusyAndAllowsRetry("pause", () => {
      pauseWorldRadio();
    });

    // 2. dismissWorldRadioMiniBar()
    await assertInterruptClearsBusyAndAllowsRetry("dismiss", () => {
      dismissWorldRadioMiniBar();
    });

    // 3. Exclusive audio handoff (Bot FM / Commute Briefing claims focus -> pauseForExclusiveAudio)
    await assertInterruptClearsBusyAndAllowsRetry("exclusive-audio", () => {
      pauseBotFmForExclusiveAudio();
    });

    // 4. Air-gapped / offline branch in tuneWorldRadioStation()
    const onlineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(true);
    await assertInterruptClearsBusyAndAllowsRetry("air-gapped", async () => {
      onlineSpy.mockReturnValue(false);
      await tuneWorldRadioStation(stationA, { playStatic: false });
      onlineSpy.mockReturnValue(true);
    });
  });

  it("surfaces explicit user-visible error feedback when Copy PNG clipboard write fails and cleans up timers on unmount", async () => {
    vi.spyOn(postcardModule, "renderWorldRadioPostcard").mockResolvedValue(
      undefined,
    );
    vi.spyOn(postcardModule, "exportPostcardPngBlob").mockResolvedValue(
      new Blob(["png"], { type: "image/png" }),
    );
    const writeMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Clipboard write blocked"))
      .mockResolvedValueOnce(undefined);
    defineGlobalProperty(navigator, "clipboard", {
      value: { write: writeMock },
    });
    vi.stubGlobal("ClipboardItem", class {});

    const { unmount } = render(
      <WorldRadioPostcardModal
        exploredCountriesCount={4}
        onClose={vi.fn()}
        station={FALLBACK_SEED_STATIONS[0]!}
        theme="nocturne-brass"
      />,
    );

    // 1. Rejection surfaces user-visible error feedback.
    fireEvent.click(screen.getByRole("button", { name: "Copy PNG" }));
    const errEl = await screen.findByTestId("postcard-export-error");
    expect(errEl).toBeVisible();
    expect(errEl).toHaveTextContent(/Download PNG/i);

    // 2. Subsequent successful copy clears error and unmount clears timer cleanly.
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy PNG" }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("postcard-export-error")).toBeNull();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stacks recall and empty-favorites banners in a shared vertical container and removes inverted voice-risk marker on atmosphere sync toggle", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    initWorldRadioSession({ accountId: "acc-banners", labEnabled: true });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten-1/radio"]}>
            <WorldRadioPage tenantId="ten-1" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.getByTestId("world-radio-atmosphere-sync-toggle"),
    ).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(screen.getByTestId("world-radio-favorites-filter"));
    await act(async () => {
      await triggerWorldRadioBreakRecall("agent_completed", "room-demo");
    });

    const stack = screen.getByTestId("world-radio-banner-stack");
    expect(
      within(stack).getByTestId("world-radio-recall-banner"),
    ).toBeVisible();
    expect(
      within(stack).getByTestId("world-radio-favorites-empty"),
    ).toBeVisible();
  });

  it("deduplicates adjacent /radio links in BotFmMiniBar when in World Radio bar mode", async () => {
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);
    setWorldRadioAudioEngineFactoryForTest(() => createFakeAudioEngine());
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-1/chat"]}>
          <BotFmMiniBar tenantId="tenant-a" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await act(async () => {
      initWorldRadioSession({ accountId: "acc-dedupe", labEnabled: true });
      await tuneWorldRadioStation(FALLBACK_SEED_STATIONS[0]!, {
        playStatic: false,
      });
    });

    const miniBar = await screen.findByTestId("bot-fm-mini-bar");
    await screen.findByTestId("world-radio-minibar-station");
    const radioLinks = within(miniBar)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("href")?.includes("/radio"));
    expect(radioLinks).toHaveLength(1);
    expect(radioLinks[0]).toHaveAttribute("href", "/t/tenant-a/radio");
  });
});
