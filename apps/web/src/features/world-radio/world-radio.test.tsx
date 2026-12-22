import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyImportedClientPreferences,
  collectClientPreferences,
} from "@/features/agents/package/client-preferences";
import {
  dispatchBotFmActivityEvent,
  getBotFmState,
  notifyWorldRadioPlaybackActive,
  pauseBotFmForExclusiveAudio,
  resetBotFmForTest,
} from "@/features/bot-fm/store";
import {
  beginReadAloudSession,
  getReadAloudSnapshot,
  resetReadAloudStoreForTest,
  stopReadAloud,
  updateReadAloudSession,
} from "@/features/rooms/read-aloud-lingerx/read-aloud-store";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setWorldRadioFetchForTest } from "@/features/teamhub/world-radio-client";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  applyAiTuneFilter,
  applyAiTuneFilterWithFallback,
  buildAiTuneChips,
  parseAiTunePrompt,
  removeAiTuneChip,
  runAiTuneQuery,
} from "./ai-tuner";
import {
  FALLBACK_SEED_STATIONS,
  WORLD_RADIO_ATTRIBUTION,
  decodeColumnarCatalog,
  parseCustomStationPlaylist,
  resetWorldRadioCatalogCacheForTest,
} from "./catalog";
import {
  classifyWmoWeatherCode,
  computeSolarPhase,
  computeSubsolarPoint,
  estimateLocalTime,
  findNearestStation,
  formatCoordinates,
  numericIsoToAlpha2,
} from "./geo-math";
import {
  applyWorldRadioAiTunePrompt,
  filterWorldRadioStations,
  getWorldRadioState,
  importWorldRadioPlaylistText,
  initWorldRadioSession,
  resetWorldRadioForTest,
  roamNextWorldRadioStation,
  setWorldRadioAudioEngineFactoryForTest,
  setWorldRadioCountryLock,
  setWorldRadioLanguageFilterMode,
  setWorldRadioPopoverOpen,
  startWorldRadioBreak,
  toggleWorldRadioFavorite,
  translateWorldRadioRecent15s,
  triggerWorldRadioBreakRecall,
  tuneWorldRadioStation,
} from "./store";
import type { WorldRadioDesktopCommand, WorldRadioPowerEvent } from "./types";
import {
  VolatilePcmRingBuffer,
  createWorldRadioAudioEngine,
  type WorldRadioAudioEngine,
  type WorldRadioAudioEngineStatus,
} from "./world-radio-audio-engine";
import { WorldRadioPage } from "./world-radio-page";
import { WorldRadioPopover } from "./world-radio-popover";
import {
  POSTCARD_DIMENSIONS,
  postcardFilename,
  renderWorldRadioPostcard,
} from "./world-radio-postcard";
import {
  MAX_EXPORTED_WORLD_RADIO_BYTES,
  exportWorldRadioPreferences,
  readWorldRadioPreferences,
  writeWorldRadioPreferences,
  createDefaultWorldRadioPreferences,
} from "./world-radio-storage";

const webRoot = resolve(import.meta.dirname, "../../..");

function createMockAudioEngine(
  playResult: boolean | ((url: string) => boolean) = true,
) {
  let currentStatus: WorldRadioAudioEngineStatus = "off";
  const engine: WorldRadioAudioEngine & {
    readonly calls: {
      playStream: string[];
      pause: number;
      suspendSync: number;
      duck: number;
      unduck: number;
      fadeOut: number;
      staticCalls: number;
      chimeCalls: number;
      voiceDrops: string[];
    };
  } = {
    calls: {
      playStream: [],
      pause: 0,
      suspendSync: 0,
      duck: 0,
      unduck: 0,
      fadeOut: 0,
      staticCalls: 0,
      chimeCalls: 0,
      voiceDrops: [],
    },
    async playStream(url) {
      engine.calls.playStream.push(url);
      const ok =
        typeof playResult === "function" ? playResult(url) : playResult;
      currentStatus = ok ? "playing" : "error";
      return ok;
    },
    pause() {
      engine.calls.pause += 1;
      currentStatus = "paused";
    },
    async resume() {
      currentStatus = "playing";
      return true;
    },
    stop() {
      currentStatus = "off";
    },
    suspendSync() {
      engine.calls.suspendSync += 1;
      currentStatus = "paused";
    },
    setVolume: vi.fn(),
    setMuted: vi.fn(),
    setDuckFactor: vi.fn(),
    duck() {
      engine.calls.duck += 1;
    },
    unduck() {
      engine.calls.unduck += 1;
    },
    async fadeOutAndPause() {
      engine.calls.fadeOut += 1;
      currentStatus = "paused";
    },
    playTuningStatic() {
      engine.calls.staticCalls += 1;
    },
    playDetentClick: vi.fn(),
    playCalmChime() {
      engine.calls.chimeCalls += 1;
    },
    async playVoiceDrop(b64) {
      engine.calls.voiceDrops.push(b64);
      return true;
    },
    getSpectrum4: () => [0.4, 0.7, 0.5, 0.3],
    getRecentBufferFillRatio: () => 0.6,
    captureRecentWavBase64: () => ({
      wavBase64: btoa("RIFF0000WAVE"),
      durationSec: 12.5,
    }),
    clearVolatileBuffer: vi.fn(),
    getStatus: () => currentStatus,
  };
  return engine;
}

describe("World Radio Phases 1-3", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetWorldRadioForTest();
    resetBotFmForTest();
    resetWorldRadioCatalogCacheForTest();
    setWorldRadioFetchForTest(null);
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  afterEach(() => {
    cleanup();
    resetWorldRadioForTest();
    resetBotFmForTest();
    setWorldRadioAudioEngineFactoryForTest(null);
    setWorldRadioFetchForTest(null);
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it("ships a real curated offline catalog snapshot meeting station, country, attribution, and gzip size targets", () => {
    const gzPath = resolve(webRoot, "public/world-radio/catalog.v1.json.gz");
    expect(existsSync(gzPath)).toBe(true);

    const gzBytes = readFileSync(gzPath);
    const gzSize = statSync(gzPath).size;
    expect(gzSize).toBeLessThan(800 * 1024);

    const jsonText = gunzipSync(gzBytes).toString("utf8");
    expect(Buffer.byteLength(jsonText, "utf8")).toBeLessThanOrEqual(
      2.2 * 1024 * 1024,
    );

    const raw = JSON.parse(jsonText) as unknown;
    const decoded = decodeColumnarCatalog(raw);
    expect(decoded).not.toBeNull();
    expect(decoded!.stations.length).toBeGreaterThanOrEqual(3_000);
    expect(decoded!.stations.length).toBeLessThanOrEqual(8_000);
    expect(decoded!.countryCount).toBeGreaterThanOrEqual(150);
    expect(decoded!.attribution).toBe(WORLD_RADIO_ATTRIBUTION);
  });

  it("parses custom M3U and OPML station playlists safely and skips non-HTTP URLs", () => {
    const m3u = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="Jazz",Tokyo Midnight FM',
      "https://example.org/tokyo.mp3",
      "#EXTINF:-1,Bad Javascript Link",
      "javascript:alert(1)",
      "#EXTINF:-1,Duplicate Tokyo",
      "https://example.org/tokyo.mp3",
    ].join("\n");
    const fromM3u = parseCustomStationPlaylist(m3u);
    expect(fromM3u).toHaveLength(1);
    expect(fromM3u[0]!.name).toBe("Tokyo Midnight FM");
    expect(fromM3u[0]!.httpsReady).toBe(true);
    expect(fromM3u[0]!.tags).toContain("jazz");

    const opml = `<?xml version="1.0"?>
      <opml version="2.0">
        <body>
          <outline text="Lisbon Fado" url="https://fado.example.pt/stream" country="PT" city="Lisbon" />
          <outline text="Local File" url="file:///etc/passwd" />
        </body>
      </opml>`;
    const fromOpml = parseCustomStationPlaylist(opml);
    expect(fromOpml).toHaveLength(1);
    expect(fromOpml[0]!.countryCode).toBe("PT");
    expect(fromOpml[0]!.city).toBe("Lisbon");
  });

  it("computes offline solar geometry, local time, coordinates, weather codes, and ISO M49 country codes", () => {
    const noonUtc = new Date("2026-06-21T12:00:00Z");
    const sun = computeSubsolarPoint(noonUtc);
    expect(sun.lat).toBeGreaterThan(20);
    expect(Math.abs(sun.lon)).toBeLessThan(5);

    const tokyoClock = estimateLocalTime(139.69, noonUtc);
    expect(tokyoClock.utcOffsetHours).toBe(9);
    expect(tokyoClock.hhmm).toBe("21:00");
    expect(computeSolarPhase(35.68, 139.69, noonUtc)).toBe("night");
    expect(computeSolarPhase(48.86, 2.35, noonUtc)).toBe("day");
    expect(formatCoordinates(35.68, 139.69)).toBe("35.68\u00b0N 139.69\u00b0E");

    expect(numericIsoToAlpha2("392")).toBe("JP");
    expect(numericIsoToAlpha2("352")).toBe("IS");
    expect(numericIsoToAlpha2("620")).toBe("PT");
    expect(classifyWmoWeatherCode(0)).toBe("clear");
    expect(classifyWmoWeatherCode(63)).toBe("rain");
    expect(classifyWmoWeatherCode(95)).toBe("storm");

    const nearest = findNearestStation(FALLBACK_SEED_STATIONS, 35.7, 139.7);
    expect(nearest?.countryCode).toBe("JP");
  });

  it("parses English and Chinese AI-tune prompts, builds removable chips, and filters stations cleanly", async () => {
    const now = new Date("2026-06-21T18:00:00Z"); // 03:00 in Tokyo (UTC+9)
    const filter = parseAiTunePrompt(
      "3am Tokyo jazz, no English",
      now.toISOString(),
      ["zh", "en"],
    );
    expect(filter.countries).toContain("JP");
    expect(filter.tags).toContain("jazz");
    expect(filter.localHourMin).toBe(22);
    expect(filter.localHourMax).toBe(4);
    expect(filter.excludeLanguages).toEqual(["zh", "en"]);

    const chips = buildAiTuneChips(filter);
    expect(chips.some((c) => c.label.includes("22:00"))).toBe(true);
    expect(chips.some((c) => c.label === "Jazz")).toBe(true);
    expect(chips.some((c) => c.label.includes("Exclude ZH/EN"))).toBe(true);

    const matched = applyAiTuneFilter(FALLBACK_SEED_STATIONS, filter, now);
    expect(matched.length).toBeGreaterThan(0);
    expect(matched.every((s) => s.countryCode === "JP")).toBe(true);

    const tagChip = chips.find((c) => c.kind === "tag")!;
    const afterRemove = removeAiTuneChip(filter, tagChip);
    expect(afterRemove.tags).toBeUndefined();

    // Chinese prompt using Unicode escapes (english-only compliant)
    const zhResult = await runAiTuneQuery(
      null,
      "\u6df1\u591c \u5317\u6b27 \u7235\u58eb",
      ["zh", "en"],
      now,
    );
    expect(zhResult.viaDaemon).toBe(false);
    expect(zhResult.filter.countries).toContain("NO");
    expect(zhResult.filter.tags).toContain("jazz");
  });

  it("captures volatile 15s PCM audio strictly in memory and zeroes it on clear()", () => {
    const ring = new VolatilePcmRingBuffer();
    const oneSec48k = new Float32Array(48_000);
    oneSec48k.fill(0.25);
    ring.pushFrame(oneSec48k, 48_000);

    expect(ring.getDurationSec()).toBeCloseTo(1.0, 1);
    expect(ring.getFillRatio()).toBeCloseTo(1 / 15, 2);
    const readBack = ring.readRecent(1);
    expect(readBack.length).toBe(16_000);
    expect(readBack[100]).toBeCloseTo(0.25, 2);

    ring.clear();
    expect(ring.getFillRatio()).toBe(0);
    expect(ring.readRecent(15).length).toBe(0);
  });

  it("handles fast 3s failover across up to 5 dead streams, exclusive audio arbitration, and smart ducking", async () => {
    let attempts = 0;
    const mockEngine = createMockAudioEngine(() => {
      attempts += 1;
      return attempts >= 3; // First 2 fail, 3rd succeeds
    });
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    initWorldRadioSession({ accountId: "acc-1", labEnabled: true });

    const ok = await tuneWorldRadioStation(FALLBACK_SEED_STATIONS[0]!, {
      playStatic: true,
    });
    expect(ok).toBe(true);
    expect(attempts).toBe(3);
    expect(mockEngine.calls.staticCalls).toBe(1);
    expect(
      getWorldRadioState().exploredCountries.length,
    ).toBeGreaterThanOrEqual(1);

    // Smart ducking & whisper on high-priority Needs You signal while radio plays
    setWorldRadioFetchForTest(async () =>
      Response.json({
        text: "Approval waiting",
        audio_base64: btoa("RIFF0000WAVE"),
      }),
    );
    await dispatchBotFmActivityEvent({
      kind: "needs_you",
      summary: "Approval waiting in Design",
    });
    expect(mockEngine.calls.voiceDrops).toHaveLength(1);

    // Exclusive foreground audio synchronously pauses World Radio
    expect(pauseBotFmForExclusiveAudio()).toBe(true);
    expect(mockEngine.calls.suspendSync).toBe(1);
    expect(getWorldRadioState().playbackStatus).toBe("paused");
  });

  it("wires Desktop IPC syncState, onPowerEvent suspend pause, onCommand, and break recall", async () => {
    const mockEngine = createMockAudioEngine(true);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);

    const syncedStates: unknown[] = [];
    const recalls: unknown[] = [];
    const ipcHooks: {
      powerCb?: (ev: WorldRadioPowerEvent) => void;
      cmdCb?: (cmd: WorldRadioDesktopCommand) => void;
    } = {};

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      worldRadio: {
        getBridge: async () => ({
          baseUrl: "http://127.0.0.1:4319",
          token: "tok-test",
          airGapped: false,
        }),
        syncState: (st: unknown) => {
          syncedStates.push(st);
        },
        notifyBreakRecall: (payload: unknown) => {
          recalls.push(payload);
        },
        onPowerEvent: (cb: (ev: WorldRadioPowerEvent) => void) => {
          ipcHooks.powerCb = cb;
          return () => {};
        },
        onCommand: (cb: (cmd: WorldRadioDesktopCommand) => void) => {
          ipcHooks.cmdCb = cb;
          return () => {};
        },
      },
    };

    // Return exact Go local-daemon snake_case wire contracts to verify cross-stack alignment.
    const translateRequestBodies: Array<Record<string, unknown>> = [];
    setWorldRadioFetchForTest(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/health")) {
        return Response.json({
          ok: true,
          air_gapped: false,
          active_session_id: "",
          buffer_seconds: 0,
          local_asr_available: true,
          local_tts_available: true,
          local_llm_available: true,
        });
      }
      if (url.endsWith("/probe")) {
        return Response.json({
          ok: true,
          resolved_url: "https://ice1.somafm.com/groovesalad-128-mp3",
          content_type: "audio/mpeg",
          bitrate_kbps: 192,
          icy_name: "J-Wave Nocturne Relay",
          icy_metaint: 16000,
          latency_ms: 88,
        });
      }
      if (url.endsWith("/translate-recent")) {
        if (typeof init?.body === "string") {
          translateRequestBodies.push(
            JSON.parse(init.body) as Record<string, unknown>,
          );
        }
        return Response.json({
          transcript: "Konbanwa Tokyo",
          translation: "Good evening Tokyo",
          detected_language: "ja",
          target_language: "en",
          duration_seconds: 12.5,
          asr_model: "whisper-small",
          llm_model: "qwen2.5",
          external_bytes: 0,
        });
      }
      if (url.endsWith("/ai-tune")) {
        return Response.json({
          country_codes: ["JP"],
          tags: ["jazz"],
          exclude_languages: ["english"],
          whitelist_languages: ["japanese"],
          utc_offset_min: 8,
          utc_offset_max: 10,
          mood_label: "Late Night · Jazz",
          explanation: "Late-night Tokyo jazz",
          used_local_llm: true,
          external_bytes: 0,
        });
      }
      if (url.endsWith("/tts-whisper")) {
        return Response.json({
          audio_wav_base64: btoa("RIFF0000WAVE"),
          content_type: "audio/wav",
          sample_rate: 16000,
          duration_seconds: 1.2,
          model: "kokoro",
          voice: "af_heart",
        });
      }
      return Response.json({ ok: true });
    });

    const onOpenStage = vi.fn();
    initWorldRadioSession({
      accountId: "acc-ipc",
      labEnabled: true,
      onOpenStageCommand: onOpenStage,
    });

    await tuneWorldRadioStation(FALLBACK_SEED_STATIONS[0]!);
    expect(syncedStates.length).toBeGreaterThan(0);
    // Verify non-null string fields matching Desktop Zod schema
    const lastSync = syncedStates.at(-1) as Record<string, unknown>;
    expect(typeof lastSync.stationId).toBe("string");
    expect(typeof lastSync.stationName).toBe("string");
    expect(typeof lastSync.city).toBe("string");
    expect(typeof lastSync.countryCode).toBe("string");
    expect(typeof lastSync.localTime).toBe("string");
    expect(getWorldRadioState().streamBitrateKbps).toBe(192);
    expect(getWorldRadioState().daemonHasLocalAsr).toBe(true);
    expect(getWorldRadioState().daemonHasLocalTts).toBe(true);

    // Flat Go local-daemon AI-tune contract maps cleanly into filter + normalized ISO2 languages
    const aiRes = await runAiTuneQuery(
      { baseUrl: "http://127.0.0.1:4319", token: "tok-test" },
      "Tokyo jazz",
      ["en"],
      new Date("2026-06-21T18:00:00Z"),
    );
    expect(aiRes.viaDaemon).toBe(true);
    expect(aiRes.filter.countries).toEqual(["JP"]);
    expect(aiRes.filter.tags).toEqual(["jazz"]);
    expect(aiRes.filter.excludeLanguages).toEqual(["en"]);
    expect(aiRes.filter.includeLanguages).toEqual(["ja"]);

    // 15s on-device translation over loopback bridge (Go transcript/translation/asr_model)
    // Rounds fractional durationSec (12.5 -> 13) so older Daemons expecting int seconds accept it (#1200).
    const translation = await translateWorldRadioRecent15s("en");
    expect(translation.ok).toBe(true);
    expect(translation.originalText).toBe("Konbanwa Tokyo");
    expect(translation.translatedText).toBe("Good evening Tokyo");
    expect(translation.modelName).toBe("whisper-small");
    expect(translateRequestBodies).toHaveLength(1);
    expect(translateRequestBodies[0]?.seconds).toBe(13);
    expect(Number.isInteger(translateRequestBodies[0]?.seconds)).toBe(true);

    // Break recall fades out smoothly and fires Desktop notification
    startWorldRadioBreak({
      durationMinutes: 5,
      recallOnAgentReady: true,
      watchingRoomIds: ["room-1"],
    });
    await triggerWorldRadioBreakRecall("agent_completed", "room-1");
    expect(mockEngine.calls.fadeOut).toBe(1);
    expect(recalls).toHaveLength(1);
    expect(getWorldRadioState().breakState.recalled).toBe(true);

    // Desktop command (`action` contract matching apps/desktop/src/shared/world-radio.ts) + dismiss_recall + power suspend
    ipcHooks.cmdCb?.({ action: "dismiss_recall" });
    expect(getWorldRadioState().breakState.recalled).toBe(false);
    ipcHooks.cmdCb?.({ action: "open_stage", breakMinutes: 5 });
    expect(onOpenStage).toHaveBeenCalledWith(5);
    await tuneWorldRadioStation(FALLBACK_SEED_STATIONS[1]!);
    ipcHooks.powerCb?.("suspend");
    expect(getWorldRadioState().playbackStatus).toBe("paused");
  });

  it("exports and imports World Radio preferences cleanly inside client-preferences schema v2.0 within 16 KiB", async () => {
    const accountId = "acc-migrate";
    const base = createDefaultWorldRadioPreferences("zh-CN");
    writeWorldRadioPreferences(accountId, {
      ...base,
      globeTheme: "porcelain-ink",
      autoRoamMinutes: 30,
      exploredCountries: ["JP", "IS", "PT"],
      totalMinutes: 42,
      favorites: [
        {
          ...FALLBACK_SEED_STATIONS[0]!,
          savedAtMs: 1_700_000_000_000,
        },
      ],
    });

    const exported = await collectClientPreferences({ accountId });
    expect(exported.world_radio).toBeDefined();
    expect(exported.world_radio!.schema_version).toBe(2);
    expect(exported.world_radio!.explored_countries).toEqual([
      "JP",
      "IS",
      "PT",
    ]);
    expect(exported.world_radio!.globe_theme).toBe("porcelain_ink");
    expect(exported.world_radio!.language_filter_mode).toBe("skip_known");
    expect(exported.world_radio!.favorites[0]?.station_uuid).toBe(
      FALLBACK_SEED_STATIONS[0]!.id,
    );
    expect(exported.world_radio!.favorites[0]?.stream_url).toBe(
      FALLBACK_SEED_STATIONS[0]!.url,
    );
    expect(
      new TextEncoder().encode(JSON.stringify(exported.world_radio)).byteLength,
    ).toBeLessThanOrEqual(MAX_EXPORTED_WORLD_RADIO_BYTES);

    // Import into a clean account
    const targetAccount = "acc-new-machine";
    const applied = await applyImportedClientPreferences(exported, {
      accountId: targetAccount,
    });
    expect(applied).toContain("world_radio");

    const restored = readWorldRadioPreferences(targetAccount);
    expect(restored.favorites).toHaveLength(1);
    expect(restored.favorites[0]!.id).toBe(FALLBACK_SEED_STATIONS[0]!.id);
    expect(restored.exploredCountries).toEqual(["JP", "IS", "PT"]);
    expect(restored.globeTheme).toBe("porcelain-ink");
    expect(restored.autoRoamMinutes).toBe(30);
    expect(restored.totalMinutes).toBe(42);
    expect(
      exportWorldRadioPreferences(targetAccount)?.total_listen_minutes,
    ).toBe(42);
  });

  it("renders high-DPI 2x Landscape and Portrait postcards cleanly", async () => {
    expect(POSTCARD_DIMENSIONS.landscape).toEqual({
      width: 1_200,
      height: 630,
    });
    expect(POSTCARD_DIMENSIONS.portrait).toEqual({
      width: 1_080,
      height: 1_350,
    });
    expect(postcardFilename(FALLBACK_SEED_STATIONS[0]!, "landscape")).toBe(
      "lingerx-radio-jp-tokyo-landscape.png",
    );

    const canvas = document.createElement("canvas");
    await renderWorldRadioPostcard(canvas, {
      station: FALLBACK_SEED_STATIONS[0]!,
      theme: "nocturne-brass",
      format: "landscape",
      exploredCountriesCount: 7,
      icyTitle: "Midnight Vinyl Session",
      weatherLabel: "14\u00b0C Clear",
    });
    expect(canvas.width).toBe(2_400);
    expect(canvas.height).toBe(1_260);
  });

  it("filters stations by language mode, country lock, favorites, and BYO playlists", () => {
    initWorldRadioSession({ accountId: "acc-filter", labEnabled: true });
    setWorldRadioLanguageFilterMode("skip-known");
    const unfamiliar = filterWorldRadioStations(getWorldRadioState());
    expect(
      unfamiliar.every(
        (s) => !s.languages.includes("en") && !s.languages.includes("zh"),
      ),
    ).toBe(true);

    setWorldRadioCountryLock("FR");
    const french = filterWorldRadioStations(getWorldRadioState());
    expect(french.every((s) => s.countryCode === "FR")).toBe(true);

    const saved = toggleWorldRadioFavorite(FALLBACK_SEED_STATIONS[0]);
    expect(saved).toBe(true);
    expect(getWorldRadioState().favorites).toHaveLength(1);

    const imported = importWorldRadioPlaylistText(
      "#EXTM3U\n#EXTINF:-1,My Studio Stream\nhttps://studio.example.net/live.mp3",
    );
    expect(imported).toBe(1);
    expect(getWorldRadioState().customStations).toHaveLength(1);
  });

  it("renders the Break Stage and Popover UI cleanly with interactive AI tuner and recall controls", async () => {
    const mockEngine = createMockAudioEngine(true);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);
    setExperimentalFeatureEnabled(undefined, "voice-companion-bot-fm", true);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/radio?break=5"]}>
            <Routes>
              <Route element={<WorldRadioPage />} path="/t/:tenantId/radio" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("world-radio-stage")).toBeVisible();
    expect(screen.getByTestId("world-radio-stage-globe")).toBeInTheDocument();
    expect(screen.getByTestId("world-radio-vernier-dial")).toBeInTheDocument();

    expect(
      screen.getByRole("link", { name: "Inspect network activity" }),
    ).toHaveTextContent("↓ 0 B · ↑ 0 B");
    const translate = screen.getByTestId("world-radio-translate-15s");
    expect(translate).toBeDisabled();
    expect(translate).toHaveAccessibleDescription(
      "Play a station first to capture the last 15 seconds.",
    );
    expect(translate).toHaveAttribute(
      "title",
      "Play a station first to capture the last 15 seconds.",
    );
    fireEvent.click(translate);
    expect(getWorldRadioState().lastTranslation).toBeNull();

    // Test AI natural-language tuner form
    const input = screen.getByTestId("world-radio-ai-tuner-input");
    fireEvent.change(input, { target: { value: "Tokyo jazz" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => {
      expect(screen.getByTestId("world-radio-ai-chips")).toBeInTheDocument();
    });

    // Test Break-until-Agent-Ready toggle
    const recallToggle = screen.getByTestId("world-radio-recall-toggle");
    fireEvent.click(recallToggle);
    expect(getWorldRadioState().breakState.recallOnAgentReady).toBe(true);

    // Test Popover open/close lifecycle
    cleanup();
    setWorldRadioPopoverOpen(true);
    render(
      <MemoryRouter>
        <WorldRadioPopover tenantId="tenant-a" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("world-radio-popover")).toBeVisible();
    const tuner = screen.getByRole("textbox", { name: "Tune" });
    tuner.focus();
    fireEvent.keyDown(tuner, { key: "Escape", isComposing: true });
    expect(tuner).toHaveFocus();
    fireEvent.keyDown(tuner, { key: "Escape", keyCode: 229 });
    expect(tuner).toHaveFocus();
    fireEvent.keyDown(tuner, { key: "Escape" });
    expect(screen.queryByTestId("world-radio-popover")).toBeNull();

    // Roam works cleanly
    await roamNextWorldRadioStation({ playStatic: false });
    expect(getWorldRadioState().playbackStatus).toBe("playing");
  });

  it("updates Bot FM store snapshot identity when World Radio playback toggles and relaxes sparse AI-tune tags without dropping country", () => {
    const before = getBotFmState();
    expect(before.worldRadioActive).toBe(false);
    notifyWorldRadioPlaybackActive(true);
    const active = getBotFmState();
    expect(active).not.toBe(before);
    expect(active.worldRadioActive).toBe(true);
    notifyWorldRadioPlaybackActive(false);
    expect(getBotFmState().worldRadioActive).toBe(false);

    // Sparse catalog entries in JP without a literal "jazz" tag should still match JP (excluding EN)
    // instead of falling back to an unrelated country.
    const sparsePool = [
      {
        id: "be-1",
        name: "Belgian Jazz",
        url: "https://example.be/jazz.mp3",
        countryCode: "BE",
        city: "Brussels",
        lat: 50.85,
        lon: 4.35,
        languages: ["nl"],
        tags: ["jazz"],
        bitrate: 128,
        codec: "MP3",
        httpsReady: true,
      },
      {
        id: "jp-en",
        name: "Tokyo Retro",
        url: "https://example.jp/retro.mp3",
        countryCode: "JP",
        city: "Tokyo",
        lat: 35.68,
        lon: 139.69,
        languages: ["en", "ja", "jp"],
        tags: ["electronic"],
        bitrate: 128,
        codec: "MP3",
        httpsReady: true,
      },
      {
        id: "jp-ja",
        name: "Antenna Web Tokyo",
        url: "https://example.jp/tokyo.mp3",
        countryCode: "JP",
        city: "Tokyo",
        lat: 35.68,
        lon: 139.69,
        languages: ["ja"],
        tags: ["japan"],
        bitrate: 128,
        codec: "MP3",
        httpsReady: true,
      },
    ];
    const relaxed = applyAiTuneFilterWithFallback(sparsePool, {
      countries: ["JP"],
      tags: ["jazz", "night"],
      includeLanguages: ["ja"],
      excludeLanguages: ["en"],
      localHourMin: 2,
      localHourMax: 4,
    });
    expect(relaxed.map((s) => s.id)).toEqual(["jp-ja"]);
  });

  it("invalidates in-flight tuneGen when manual single-reply read-aloud claims exclusive audio while awaiting getBridge()", async () => {
    resetReadAloudStoreForTest();
    const mockEngine = createMockAudioEngine(true);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);

    let resolveBridge!: (bridge: {
      airGapped: boolean;
      baseUrl: string;
      token: string;
    }) => void;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      worldRadio: {
        getBridge: () =>
          new Promise((resolve) => {
            resolveBridge = resolve;
          }),
        syncState: () => undefined,
        notifyBreakRecall: () => undefined,
        onPowerEvent: () => () => undefined,
        onCommand: () => () => undefined,
      },
    };

    try {
      const tunePromise = tuneWorldRadioStation(FALLBACK_SEED_STATIONS[0]!, {
        playStatic: true,
      });

      // Wait until getBridge() has been invoked and tune is suspended awaiting it.
      await vi.waitFor(() => expect(resolveBridge).toBeDefined());

      // Manual single-reply read-aloud claims exclusive audio before getBridge() resolves.
      beginReadAloudSession({
        messageId: "msg-radio-race",
        previewText: "Read aloud wins",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      // Now getBridge() resolves; superseded tuneGen must abort without starting playback.
      resolveBridge({
        airGapped: false,
        baseUrl: "http://127.0.0.1:4319",
        token: "tok-race",
      });

      const started = await tunePromise;
      expect(started).toBe(false);
      expect(mockEngine.calls.playStream).toHaveLength(0);
      expect(getWorldRadioState().playbackStatus).not.toBe("playing");
      expect(getReadAloudSnapshot().messageId).toBe("msg-radio-race");
    } finally {
      stopReadAloud();
      resetReadAloudStoreForTest();
    }
  });

  it("invalidates in-flight aiTuneGen when manual read-aloud starts while applyWorldRadioAiTunePrompt awaits getBridge()", async () => {
    resetReadAloudStoreForTest();
    const mockEngine = createMockAudioEngine(true);
    setWorldRadioAudioEngineFactoryForTest(() => mockEngine);

    let resolveBridge!: (bridge: {
      airGapped: boolean;
      baseUrl: string;
      token: string;
    }) => void;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      worldRadio: {
        getBridge: () =>
          new Promise((resolve) => {
            resolveBridge = resolve;
          }),
        syncState: () => undefined,
        notifyBreakRecall: () => undefined,
        onPowerEvent: () => () => undefined,
        onCommand: () => () => undefined,
      },
    };

    try {
      const aiTunePromise = applyWorldRadioAiTunePrompt("Tokyo jazz");
      await vi.waitFor(() => expect(resolveBridge).toBeDefined());

      // Manual read-aloud starts and reaches playing while AI tune is waiting on getBridge().
      const token = beginReadAloudSession({
        messageId: "msg-ai-tune-race",
        previewText: "Manual read aloud wins over AI tune",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      updateReadAloudSession(token, {
        engine: "system",
        status: "playing",
      });

      // Now getBridge() resolves; superseded AI tune must NOT tune or kill read-aloud.
      resolveBridge({
        airGapped: false,
        baseUrl: "http://127.0.0.1:4319",
        token: "tok-ai-race",
      });

      const tuned = await aiTunePromise;
      expect(tuned).toBe(false);
      expect(mockEngine.calls.playStream).toHaveLength(0);
      expect(getWorldRadioState().playbackStatus).not.toBe("playing");
      expect(getWorldRadioState().aiTuneBusy).toBe(false);
      expect(getReadAloudSnapshot()).toMatchObject({
        messageId: "msg-ai-tune-race",
        status: "playing",
      });
    } finally {
      stopReadAloud();
      resetReadAloudStoreForTest();
    }
  });

  it("blocks late needs_you DJ voice drop from calling AudioContext.resume() or source.start() after yielding focus to manual read-aloud", async () => {
    resetReadAloudStoreForTest();

    const ctxResumeSpy = vi.fn(async () => {
      mockAudioCtx.state = "running";
    });
    const ctxSuspendSpy = vi.fn(async () => {
      mockAudioCtx.state = "suspended";
    });
    const sourceStartSpy = vi.fn();
    const mockGain = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: {
        cancelScheduledValues: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        setValueAtTime: vi.fn(),
        value: 1,
      },
    });
    const mockAudioCtx = {
      createAnalyser: vi.fn(() => ({
        connect: vi.fn(),
        fftSize: 128,
        frequencyBinCount: 64,
        getByteFrequencyData: vi.fn(),
        smoothingTimeConstant: 0.72,
      })),
      createBufferSource: vi.fn(() => ({
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        onended: null as (() => void) | null,
        start: sourceStartSpy,
        stop: vi.fn(),
      })),
      createGain: vi.fn(mockGain),
      createMediaElementSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      currentTime: 0,
      decodeAudioData: vi.fn(async () => ({ duration: 1.5 })),
      destination: {},
      resume: ctxResumeSpy,
      sampleRate: 44_100,
      state: "running" as AudioContextState,
      suspend: ctxSuspendSpy,
      close: vi.fn(async () => {
        mockAudioCtx.state = "closed";
      }),
    };
    vi.stubGlobal(
      "AudioContext",
      class FakeAudioContext {
        constructor() {
          return mockAudioCtx;
        }
      },
    );
    vi.stubGlobal(
      "Audio",
      class FakeStreamAudio {
        crossOrigin = "";
        muted = false;
        oncanplay: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onplaying: (() => void) | null = null;
        onstalled: (() => void) | null = null;
        paused = true;
        preload = "none";
        readyState = 4;
        src = "";
        volume = 1;
        load = vi.fn();
        pause = vi.fn(() => {
          this.paused = true;
        });
        play = vi.fn(async () => {
          this.paused = false;
          this.onplaying?.();
        });
        removeAttribute = vi.fn();
      },
    );

    let realEngine!: WorldRadioAudioEngine;
    setWorldRadioAudioEngineFactoryForTest(() => {
      realEngine = createWorldRadioAudioEngine({
        onStatusChange: () => undefined,
      });
      return realEngine;
    });

    let resolveDjFetch!: (res: Response) => void;
    setWorldRadioFetchForTest((input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/v1/voice-companion/dj/speak")) {
        return new Promise<Response>((resolve) => {
          resolveDjFetch = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: false }), { status: 404 }),
      );
    });

    try {
      // 1. World Radio tunes and plays using the real WebAudio engine.
      const started = await tuneWorldRadioStation(FALLBACK_SEED_STATIONS[0]!, {
        playStatic: false,
      });
      expect(started).toBe(true);
      expect(getWorldRadioState().playbackStatus).toBe("playing");

      // 2. A needs_you DJ whisper request goes in flight while radio is playing.
      const whisperPromise = dispatchBotFmActivityEvent({
        kind: "needs_you",
        summary: "Agent needs your decision",
      });
      await vi.waitFor(() => expect(resolveDjFetch).toBeDefined());

      // 3. Manual read-aloud claims exclusive audio focus -> World Radio suspends.
      const token = beginReadAloudSession({
        messageId: "msg-dj-drop-race",
        previewText: "Manual read aloud owns audio",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      updateReadAloudSession(token, {
        engine: "system",
        status: "playing",
      });
      expect(getWorldRadioState().playbackStatus).toBe("paused");
      expect(ctxSuspendSpy).toHaveBeenCalled();

      // Reset spies after suspension to assert zero post-yield AudioContext resumes or starts.
      ctxResumeSpy.mockClear();
      sourceStartSpy.mockClear();

      // 4. Late DJ response resolves with valid base64 audio after focus was yielded.
      resolveDjFetch(
        new Response(
          JSON.stringify({
            audio_base64: btoa("RIFF0000WAVE"),
            ok: true,
          }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        ),
      );
      await whisperPromise;

      expect(ctxResumeSpy).not.toHaveBeenCalled();
      expect(sourceStartSpy).not.toHaveBeenCalled();
      expect(getWorldRadioState().playbackStatus).toBe("paused");
      expect(getReadAloudSnapshot()).toMatchObject({
        messageId: "msg-dj-drop-race",
        status: "playing",
      });

      // 5. Defense in depth: even calling playVoiceDrop directly on the suspended
      // real engine refuses to resume AudioContext or start any source node.
      const directResult = await realEngine.playVoiceDrop(btoa("RIFF0000WAVE"));
      expect(directResult).toBe(false);
      expect(ctxResumeSpy).not.toHaveBeenCalled();
      expect(sourceStartSpy).not.toHaveBeenCalled();
    } finally {
      setWorldRadioFetchForTest(null);
      stopReadAloud();
      resetReadAloudStoreForTest();
      vi.unstubAllGlobals();
    }
  });

  it("tracks and stops every overlapping voice-drop AudioBufferSourceNode on preemption and focus yield", async () => {
    const createdSources: Array<{
      buffer: unknown;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    const mockGain = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: {
        cancelScheduledValues: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        setValueAtTime: vi.fn(),
        value: 1,
      },
    });
    const mockAudioCtx = {
      close: vi.fn(async () => undefined),
      createAnalyser: vi.fn(() => ({
        connect: vi.fn(),
        fftSize: 128,
        frequencyBinCount: 64,
        getByteFrequencyData: vi.fn(),
        smoothingTimeConstant: 0.72,
      })),
      createBufferSource: vi.fn(() => {
        const src = {
          buffer: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          onended: null as (() => void) | null,
          start: vi.fn(),
          stop: vi.fn(),
        };
        createdSources.push(src);
        return src;
      }),
      createGain: vi.fn(mockGain),
      createMediaElementSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      currentTime: 0,
      decodeAudioData: vi.fn(async () => ({ duration: 2 })),
      destination: {},
      resume: vi.fn(async () => {
        mockAudioCtx.state = "running";
      }),
      sampleRate: 44_100,
      state: "running" as AudioContextState,
      suspend: vi.fn(async () => {
        mockAudioCtx.state = "suspended";
      }),
    };

    vi.stubGlobal(
      "AudioContext",
      class FakeAudioContext {
        constructor() {
          return mockAudioCtx;
        }
      },
    );
    vi.stubGlobal(
      "Audio",
      class FakeStreamAudio {
        crossOrigin = "";
        muted = false;
        oncanplay: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onplaying: (() => void) | null = null;
        onstalled: (() => void) | null = null;
        paused = true;
        preload = "none";
        readyState = 4;
        src = "";
        volume = 1;
        load = vi.fn();
        pause = vi.fn(() => {
          this.paused = true;
        });
        play = vi.fn(async () => {
          this.paused = false;
          this.onplaying?.();
        });
        removeAttribute = vi.fn();
      },
    );

    try {
      const engine = createWorldRadioAudioEngine();
      await expect(
        engine.playStream("https://example.com/live.mp3"),
      ).resolves.toBe(true);

      // Start two back-to-back voice drops before the first finishes.
      const drop1 = engine.playVoiceDrop(btoa("RIFF0001WAVE"));
      await vi.waitFor(() => expect(createdSources).toHaveLength(1));
      const source1 = createdSources[0]!;
      expect(source1.start).toHaveBeenCalledTimes(1);

      const drop2 = engine.playVoiceDrop(btoa("RIFF0002WAVE"));
      await vi.waitFor(() => expect(createdSources).toHaveLength(2));
      const source2 = createdSources[1]!;

      // Starting drop #2 immediately stops and disconnects source #1.
      await expect(drop1).resolves.toBe(false);
      expect(source1.stop).toHaveBeenCalled();
      expect(source1.disconnect).toHaveBeenCalled();
      expect(source2.start).toHaveBeenCalledTimes(1);

      // Yielding focus via suspendSync() stops and disconnects source #2 as well.
      engine.suspendSync();
      await expect(drop2).resolves.toBe(false);
      expect(source2.stop).toHaveBeenCalled();
      expect(source2.disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores music streamBusGain to 0.72 when a second voice drop fails decodeAudioData while the first drop finishes naturally", async () => {
    const createdGains: Array<{
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      gain: {
        cancelScheduledValues: ReturnType<typeof vi.fn>;
        linearRampToValueAtTime: ReturnType<typeof vi.fn>;
        setValueAtTime: ReturnType<typeof vi.fn>;
        value: number;
      };
    }> = [];
    const createdSources: Array<{
      buffer: unknown;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    let decodeCall = 0;

    const mockAudioCtx = {
      close: vi.fn(async () => undefined),
      createAnalyser: vi.fn(() => ({
        connect: vi.fn(),
        fftSize: 128,
        frequencyBinCount: 64,
        getByteFrequencyData: vi.fn(),
        smoothingTimeConstant: 0.72,
      })),
      createBufferSource: vi.fn(() => {
        const src = {
          buffer: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          onended: null as (() => void) | null,
          start: vi.fn(),
          stop: vi.fn(),
        };
        createdSources.push(src);
        return src;
      }),
      createGain: vi.fn(() => {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          gain: {
            cancelScheduledValues: vi.fn(),
            linearRampToValueAtTime: vi.fn((val: number) => {
              node.gain.value = val;
            }),
            setValueAtTime: vi.fn((val: number) => {
              node.gain.value = val;
            }),
            value: 1,
          },
        };
        createdGains.push(node);
        return node;
      }),
      createMediaElementSource: vi.fn(() => ({
        connect: vi.fn(),
        disconnect: vi.fn(),
      })),
      currentTime: 0,
      decodeAudioData: vi.fn(async () => {
        decodeCall += 1;
        if (decodeCall === 2) {
          throw new Error("corrupt voice drop audio");
        }
        return { duration: 2 };
      }),
      destination: {},
      resume: vi.fn(async () => {
        mockAudioCtx.state = "running";
      }),
      sampleRate: 44_100,
      state: "running" as AudioContextState,
      suspend: vi.fn(async () => {
        mockAudioCtx.state = "suspended";
      }),
    };

    vi.stubGlobal(
      "AudioContext",
      class FakeAudioContext {
        constructor() {
          return mockAudioCtx;
        }
      },
    );
    vi.stubGlobal(
      "Audio",
      class FakeStreamAudio {
        crossOrigin = "";
        muted = false;
        oncanplay: (() => void) | null = null;
        onerror: (() => void) | null = null;
        onplaying: (() => void) | null = null;
        onstalled: (() => void) | null = null;
        paused = true;
        preload = "none";
        readyState = 4;
        src = "";
        volume = 1;
        load = vi.fn();
        pause = vi.fn(() => {
          this.paused = true;
        });
        play = vi.fn(async () => {
          this.paused = false;
          this.onplaying?.();
        });
        removeAttribute = vi.fn();
      },
    );

    try {
      const engine = createWorldRadioAudioEngine();
      await expect(
        engine.playStream("https://example.com/live.mp3", { volume: 0.72 }),
      ).resolves.toBe(true);
      // createdGains[0] = masterGain, createdGains[1] = streamBusGain.
      const streamBusGain = createdGains[1]!;
      expect(streamBusGain.gain.value).toBeCloseTo(0.72, 4);

      // 1. First voice drop starts and ducks music gain to 0.72 * 0.2 = 0.144.
      const drop1 = engine.playVoiceDrop(btoa("RIFF0001WAVE"), 0.2);
      await vi.waitFor(() => expect(createdSources).toHaveLength(1));
      expect(streamBusGain.gain.value).toBeCloseTo(0.144, 4);

      // 2. Second voice drop increments request gen but fails decodeAudioData.
      await expect(engine.playVoiceDrop(btoa("CORRUPT"), 0.2)).resolves.toBe(
        false,
      );
      // Drop #1 is still playing, so music stays ducked at 0.144.
      expect(streamBusGain.gain.value).toBeCloseTo(0.144, 4);

      // 3. First voice drop finishes naturally -> no active voice drops remain,
      //    so streamBusGain MUST restore to 0.72 (never stuck at 0.144).
      createdSources[0]!.onended?.();
      await expect(drop1).resolves.toBe(true);
      expect(streamBusGain.gain.value).toBeCloseTo(0.72, 4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
