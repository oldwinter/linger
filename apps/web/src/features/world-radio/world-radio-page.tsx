import "@/app/world-radio.css";

import {
  Activity01Icon,
  AlarmClockIcon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Camera01Icon,
  Cancel01Icon,
  CloudIcon,
  FavouriteIcon,
  Globe02Icon,
  HeadphonesIcon,
  LockIcon,
  Moon02Icon,
  PauseIcon,
  PlayIcon,
  ShuffleIcon,
  SparklesIcon,
  Sun03Icon,
  SunriseIcon,
  SunsetIcon,
  Timer02Icon,
  TranslateIcon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";

import { useLiveAtmosphere } from "@/app/live-atmosphere";
import { liveAtmosphereMessages } from "@/app/live-atmosphere.messages";
import { useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import { useBotFmState } from "@/features/bot-fm/store";
import {
  needsYouInboxCount,
  useNeedsYouInbox,
} from "@/features/rooms/action-center/use-needs-you-inbox";
import { RoomPanelHistoryContext } from "@/features/rooms/room-panel-history";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useRoomActivity } from "@/features/rooms/use-room-activity";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";

import { formatAiTuneChipLabel } from "./ai-tuner-labels";
import {
  classifyWmoWeatherCode,
  computeSolarPhase,
  formatCoordinates,
  formatCountryName,
  formatWorldRadioCityLabel,
} from "./geo-math";
import { stationClock } from "./station-clock";
import { StationClockLabel } from "./station-clock-label";
import {
  applyWorldRadioAiTunePrompt,
  clearWorldRadioAiTune,
  clearWorldRadioTranslation,
  ensureWorldRadioCatalogLoaded,
  filterWorldRadioStations,
  importWorldRadioPlaylistText,
  initWorldRadioSession,
  playWorldRadioDetentClick,
  readWorldRadioBufferFillRatio,
  removeWorldRadioAiChip,
  roamNextWorldRadioStation,
  setWorldRadioCountryLock,
  setWorldRadioGlobeTheme,
  setWorldRadioMuted,
  setWorldRadioSourceMode,
  setWorldRadioWeatherEnabled,
  startWorldRadioBreak,
  stopWorldRadioBreak,
  toggleWorldRadioFavorite,
  toggleWorldRadioPlayback,
  translateWorldRadioRecent15s,
  triggerWorldRadioBreakRecall,
  tuneNearestStationToCoords,
  tuneWorldRadioStation,
  useWorldRadioState,
  setWorldRadioBreakRecallOnReady,
} from "./store";
import type {
  WorldRadioResolvedGlobeTheme,
  WorldRadioSolarPhase,
  WorldRadioStation,
} from "./types";
import { radioControls } from "./world-radio-controls.messages";
import { countryFilterMessages } from "./world-radio-filter.messages";
import { radioTelemetry } from "./world-radio-telemetry";
import { worldRadioMessages as m } from "./world-radio.messages";
import { worldRadioUxMessages as wrUx } from "./world-radio-ux.messages";
import { WorldRadioFftBars } from "./world-radio-fft-bars";
import { WorldRadioGlobe } from "./world-radio-globe";
import {
  WORLD_RADIO_THEME_ORDER,
  WORLD_RADIO_THEME_PALETTES,
  resolveWorldRadioGlobeTheme,
} from "./world-radio-themes";

const LazyPostcardModal = lazy(() =>
  import("./world-radio-postcard-modal").then((mod) => ({
    default: mod.WorldRadioPostcardModal,
  })),
);

const BREAK_PRESETS = [5, 10, 15] as const;
const VERNIER_TICKS = Array.from({ length: 73 }, (_, i) => i);
const TRANSLATE_RING_CIRCUMFERENCE = 2 * Math.PI * 6;

/**
 * Tracks the current UTC minute index and pauses scheduling while the tab is
 * hidden so minute-granularity displays (local clock, solar phase, time filters)
 * never trigger 1 Hz page re-renders.
 */
function useMinuteBucket(): number {
  const [minuteBucket, setMinuteBucket] = useState(() =>
    Math.floor(Date.now() / 60_000),
  );

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const syncAndSchedule = () => {
      clearTimer();
      const now = Date.now();
      const nextBucket = Math.floor(now / 60_000);
      setMinuteBucket((prev) => (prev === nextBucket ? prev : nextBucket));
      if (document.hidden) return;
      const delayMs = Math.max(100, 60_000 - (now % 60_000) + 25);
      timer = setTimeout(syncAndSchedule, delayMs);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimer();
      } else {
        syncAndSchedule();
      }
    };

    if (!document.hidden) {
      const now = Date.now();
      const delayMs = Math.max(100, 60_000 - (now % 60_000) + 25);
      timer = setTimeout(syncAndSchedule, delayMs);
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return minuteBucket;
}

const WorldRadioBreakCountdown = memo(function WorldRadioBreakCountdown({
  durationMinutes,
  endsAtMs,
  onCancel,
}: {
  readonly durationMinutes: number;
  readonly endsAtMs: number | null;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    let timer: number | undefined;

    const start = () => {
      if (timer !== undefined) return;
      timer = window.setInterval(() => {
        setNowMs(Date.now());
      }, 1_000);
    };

    const stop = () => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        setNowMs(Date.now());
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const maxBreakDurationMs = Math.max(0, durationMinutes * 60_000);
  const breakRemainingMs = endsAtMs
    ? Math.min(maxBreakDurationMs, Math.max(0, endsAtMs - nowMs))
    : 0;

  return (
    <button
      className="wr-segmented-btn"
      data-active="true"
      onClick={onCancel}
      title={t(m.breakCancel)}
      type="button"
    >
      <Icon icon={Timer02Icon} size={12} />
      <span className="wr-mono-meta">
        {t(m.breakActiveRemaining, {
          remaining: formatCountdown(breakRemainingMs),
        })}
      </span>
      <Icon icon={Cancel01Icon} size={11} />
    </button>
  );
});

const WorldRadioTranslateButton = memo(function WorldRadioTranslateButton({
  playbackStatus,
  sourceMode,
  translationBusy,
}: {
  readonly playbackStatus: ReturnType<
    typeof useWorldRadioState
  >["playbackStatus"];
  readonly sourceMode: ReturnType<typeof useWorldRadioState>["sourceMode"];
  readonly translationBusy: boolean;
}) {
  const { language, t } = useTranslation();
  const playFirstId = useId();
  const [bufferFill, setBufferFill] = useState(() =>
    readWorldRadioBufferFillRatio(),
  );

  useEffect(() => {
    const syncBuffer = () => {
      const next = readWorldRadioBufferFillRatio();
      setBufferFill((prev) => (prev === next ? prev : next));
    };
    syncBuffer();

    if (sourceMode !== "world-radio" || playbackStatus !== "playing") {
      return;
    }

    let timer: number | undefined;

    const start = () => {
      if (timer !== undefined) return;
      timer = window.setInterval(syncBuffer, 1_000);
    };

    const stop = () => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        syncBuffer();
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [playbackStatus, sourceMode]);

  const playFirst =
    sourceMode !== "world-radio" ||
    (playbackStatus !== "playing" && bufferFill === 0)
      ? t(m.translatePlayFirst)
      : undefined;
  const ringDashOffset =
    TRANSLATE_RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(1, bufferFill)));

  return (
    <>
      {playFirst ? (
        <span className="sr-only" id={playFirstId}>
          {playFirst}
        </span>
      ) : null}
      <button
        className="wr-translate-btn"
        data-testid="world-radio-translate-15s"
        aria-describedby={playFirst ? playFirstId : undefined}
        disabled={translationBusy || Boolean(playFirst)}
        title={playFirst}
        onClick={() => void translateWorldRadioRecent15s(language)}
        type="button"
      >
        <svg
          aria-hidden="true"
          className="wr-translate-ring"
          viewBox="0 0 16 16"
        >
          <circle
            cx="8"
            cy="8"
            fill="none"
            opacity="0.22"
            r="6"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <circle
            cx="8"
            cy="8"
            fill="none"
            r="6"
            stroke="var(--wr-accent)"
            strokeDasharray={TRANSLATE_RING_CIRCUMFERENCE}
            strokeDashoffset={ringDashOffset}
            strokeLinecap="round"
            strokeWidth="1.5"
          />
        </svg>
        <Icon icon={TranslateIcon} size={13} />
        <span>
          {translationBusy ? t(m.translateBusy) : t(m.translateRecentButton)}
        </span>
      </button>
    </>
  );
});

function solarIcon(phase: WorldRadioSolarPhase) {
  switch (phase) {
    case "day":
      return Sun03Icon;
    case "night":
      return Moon02Icon;
    case "dawn":
      return SunriseIcon;
    case "dusk":
      return SunsetIcon;
  }
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1_000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatLongitudeReadout(lon: number): string {
  const clamped = Math.max(-180, Math.min(180, lon));
  const hemi = clamped >= 0 ? "E" : "W";
  const freq = (87.5 + ((clamped + 180) / 360) * 20.5).toFixed(1);
  return `${freq} MHz  \u00b7  ${Math.abs(clamped).toFixed(1)}\u00b0${hemi}`;
}

export interface WorldRadioPageProps {
  /** Renders inside `/briefing` without a nested `<main>` landmark or Esc-to-rooms exit. */
  readonly embedded?: boolean;
  /** Optional tenant override when embedded inside another tenant view. */
  readonly tenantId?: string;
}

/**
 * Fullscreen Artistic "Take a 5-min Break" World Radio Stage (`/t/:tenantId/radio`).
 * Channels Braun T3 Pocket Radio x Teenage Engineering OB-4 x Studio Puckey Radio Garden
 * x Raycast Precision Dark Glass x Japanese Archival Print Atlas.
 */
export function WorldRadioPage({
  embedded = false,
  tenantId: tenantIdProp,
}: WorldRadioPageProps = {}) {
  const { language, t } = useTranslation();
  const navigate = useNavigate();
  const routeTenantId = useParams().tenantId;
  const tenantId = embedded
    ? (tenantIdProp ?? routeTenantId ?? "")
    : requireRoomRouteParam(tenantIdProp ?? routeTenantId, "Tenant");
  const [searchParams] = useSearchParams();
  const { resolved: appTheme } = useTheme();
  const atmosphere = useLiveAtmosphere();
  const labs = useExperimentalFeaturesControl();
  const runtime = useOptionalTeamHubRuntime();
  const panelHistory = useContext(RoomPanelHistoryContext);
  const radio = useWorldRadioState();
  const handleWorkspaceReturnClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.altKey ||
        event.ctrlKey ||
        event.shiftKey
      ) {
        return;
      }
      if (tenantId) {
        panelHistory?.armWorkspaceReturn(tenantId);
      }
    },
    [panelHistory, tenantId],
  );
  const botFm = useBotFmState();

  const canQueryApi = Boolean(
    tenantId && runtime && typeof runtime.client?.api?.GET === "function",
  );
  const activity = useRoomActivity(tenantId, canQueryApi);
  const needsYouInbox = useNeedsYouInbox(tenantId, canQueryApi);
  const currentNeedsYouCount = needsYouInboxCount(needsYouInbox.data);

  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [postcardOpen, setPostcardOpen] = useState(false);
  const [aiInput, setAiInput] = useState(radio.aiTunePrompt);
  const [byoText, setByoText] = useState("");
  const [byoNotice, setByoNotice] = useState<string | null>(null);
  const [dialLon, setDialLon] = useState<number>(
    radio.currentStation?.lon ?? 139.69,
  );
  const [externalGlobeLon, setExternalGlobeLon] = useState<number | null>(null);
  const minuteBucket = useMinuteBucket();

  const aiInputRef = useRef<HTMLInputElement>(null);
  const vernierRef = useRef<HTMLDivElement>(null);
  const scrubbingRef = useRef(false);
  const countryLockRef = useRef(radio.countryLock);
  useEffect(() => {
    countryLockRef.current = radio.countryLock;
  }, [radio.countryLock]);
  const lastDetentTickRef = useRef(-1);
  const watchedRoomsRef = useRef<Set<string>>(new Set());
  const baselineNeedsYouRef = useRef<number | null>(null);
  const breakQueryHandledRef = useRef(false);

  const handleGlobeClickCountry = useCallback((cc: string) => {
    const next = countryLockRef.current === cc ? null : cc;
    setWorldRadioCountryLock(next);
    if (next) void roamNextWorldRadioStation({ playStatic: true });
  }, []);

  const handleGlobeRotationChange = useCallback((lon: number) => {
    if (!scrubbingRef.current) setDialLon(lon);
  }, []);

  const handleGlobeSelectStation = useCallback((picked: WorldRadioStation) => {
    void tuneWorldRadioStation(picked, { playStatic: true });
  }, []);

  // Hydrate account preferences + lazy-load full curated catalog.
  useEffect(() => {
    initWorldRadioSession({
      accountId: labs.accountId,
      labEnabled: true,
    });
    void ensureWorldRadioCatalogLoaded();
  }, [labs.accountId]);

  // Honor `?break=5|10|15` query parameter once on mount.
  useEffect(() => {
    if (breakQueryHandledRef.current) return;
    const raw = searchParams.get("break");
    if (!raw) return;
    const mins = Number(raw);
    if (Number.isFinite(mins) && mins >= 1 && mins <= 60) {
      breakQueryHandledRef.current = true;
      startWorldRadioBreak({
        durationMinutes: mins,
        recallOnAgentReady: activity.runningRoomIds.length > 0,
        watchingRoomIds: activity.runningRoomIds,
      });
    }
  }, [activity.runningRoomIds, searchParams]);

  // Keep local AI tuner input in sync when cleared or updated from another surface.
  useEffect(() => {
    setAiInput(radio.aiTunePrompt);
  }, [radio.aiTunePrompt]);

  // Sync vernier scale needle when current station changes.
  useEffect(() => {
    if (radio.currentStation && !scrubbingRef.current) {
      setDialLon(radio.currentStation.lon);
    }
  }, [radio.currentStation]);

  // Break-until-Agent-Ready watcher: cached room-activity + Needs You + SSE signals.
  useEffect(() => {
    if (!radio.breakState.recallOnAgentReady || radio.breakState.recalled) {
      watchedRoomsRef.current.clear();
      baselineNeedsYouRef.current = null;
      return;
    }

    if (
      watchedRoomsRef.current.size === 0 &&
      activity.runningRoomIds.length > 0
    ) {
      watchedRoomsRef.current = new Set(activity.runningRoomIds);
    }
    if (baselineNeedsYouRef.current === null) {
      baselineNeedsYouRef.current = currentNeedsYouCount;
    }

    // Detect tracked worker completion.
    const currentRunning = new Set(activity.runningRoomIds);
    for (const roomId of watchedRoomsRef.current) {
      if (!currentRunning.has(roomId)) {
        void triggerWorldRadioBreakRecall("agent_completed", roomId, {
          title: t(m.recallBannerTitle),
          body: t(m.recallBannerReturn),
        });
        return;
      }
    }

    // Detect new Needs You alert.
    if (
      baselineNeedsYouRef.current !== null &&
      currentNeedsYouCount > baselineNeedsYouRef.current
    ) {
      void triggerWorldRadioBreakRecall("needs_you", null, {
        title: t(m.recallBannerTitle),
        body: t(m.recallBannerReturn),
      });
    }
  }, [
    activity.runningRoomIds,
    currentNeedsYouCount,
    radio.breakState.recallOnAgentReady,
    radio.breakState.recalled,
    t,
  ]);

  useEffect(() => {
    if (!radio.breakState.recallOnAgentReady || radio.breakState.recalled) {
      return;
    }
    const unsubscribe = runtime?.events.subscribeSignals((signal) => {
      if (signal.type !== "room.event") return;
      const payload =
        signal.event.payload && typeof signal.event.payload === "object"
          ? (signal.event.payload as Record<string, unknown>)
          : null;
      const status =
        typeof payload?.status === "string"
          ? payload.status.toLowerCase()
          : typeof payload?.state === "string"
            ? payload.state.toLowerCase()
            : "";

      if (
        signal.event.event_type === "agent_run.status_changed" &&
        (status === "completed" ||
          status === "succeeded" ||
          status === "done" ||
          status === "waiting_for_approval" ||
          status === "needs_you")
      ) {
        void triggerWorldRadioBreakRecall(
          status === "needs_you" || status === "waiting_for_approval"
            ? "needs_you"
            : "agent_completed",
          signal.event.room_id,
          {
            title: t(m.recallBannerTitle),
            body: t(m.recallBannerReturn),
          },
        );
      } else if (
        signal.event.event_type === "card.changed" &&
        (status === "pending" || status === "needs_you" || status === "open")
      ) {
        void triggerWorldRadioBreakRecall("needs_you", signal.event.room_id, {
          title: t(m.recallBannerTitle),
          body: t(m.recallBannerReturn),
        });
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [
    radio.breakState.recallOnAgentReady,
    radio.breakState.recalled,
    runtime,
    t,
  ]);

  // Global keyboard shortcuts: `/` focuses AI tuner, `Esc` returns to workspace.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        aiInputRef.current?.focus();
        return;
      }
      if (event.key === "Escape" && !postcardOpen) {
        if (typing) {
          target.blur();
          return;
        }
        if (embedded) return;
        event.preventDefault();
        if (tenantId) {
          panelHistory?.armWorkspaceReturn(tenantId);
        }
        void navigate(`/t/${encodeURIComponent(tenantId)}/rooms`);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [embedded, navigate, panelHistory, postcardOpen, tenantId]);

  const resolvedTheme = resolveWorldRadioGlobeTheme(radio.globeTheme, appTheme);
  const minuteDate = useMemo(
    () => new Date(minuteBucket * 60_000),
    [minuteBucket],
  );
  const hasTimeFilter =
    (radio.aiTuneFilter.localHourMin !== undefined &&
      radio.aiTuneFilter.localHourMax !== undefined) ||
    Boolean(radio.aiTuneFilter.solarPhase);
  const filterMinuteBucket = hasTimeFilter ? minuteBucket : 0;
  const visibleStations = useMemo(
    () =>
      filterWorldRadioStations(
        {
          stations: radio.stations,
          daemonBridgeAvailable: radio.daemonBridgeAvailable,
          countryLock: radio.countryLock,
          languageFilterMode: radio.languageFilterMode,
          skipKnownLanguages: radio.skipKnownLanguages,
          learnLanguages: radio.learnLanguages,
          aiTuneFilter: radio.aiTuneFilter,
        },
        hasTimeFilter ? new Date(filterMinuteBucket * 60_000) : undefined,
      ),
    [
      filterMinuteBucket,
      hasTimeFilter,
      radio.aiTuneFilter,
      radio.countryLock,
      radio.daemonBridgeAvailable,
      radio.languageFilterMode,
      radio.learnLanguages,
      radio.skipKnownLanguages,
      radio.stations,
    ],
  );

  const station = radio.currentStation;
  const stationCityLabel = station
    ? formatWorldRadioCityLabel(station, language)
    : "";
  const stationCountryLabel = station
    ? formatCountryName(station.countryCode, language)
    : "";
  const showSecondaryCountry =
    Boolean(stationCountryLabel) &&
    stationCountryLabel.trim().toLowerCase() !==
      stationCityLabel.trim().toLowerCase();
  const isPlaying =
    radio.sourceMode === "world-radio"
      ? radio.playbackStatus === "playing"
      : botFm.enabled;
  const isFavorite = station
    ? radio.favorites.some((f) => f.id === station.id)
    : false;
  const localClock = station
    ? stationClock(station, minuteDate, language)
    : null;
  const solarPhase = station
    ? computeSolarPhase(station.lat, station.lon, minuteDate)
    : "day";
  const weather = station ? radio.weatherByStationId[station.id] : undefined;
  const weatherLabel = weather
    ? (() => {
        const key = classifyWmoWeatherCode(weather.weatherCode);
        const word =
          key === "clear"
            ? t(m.weatherClear)
            : key === "cloudy"
              ? t(m.weatherCloudy)
              : key === "fog"
                ? t(m.weatherFog)
                : key === "drizzle"
                  ? t(m.weatherDrizzle)
                  : key === "rain"
                    ? t(m.weatherRain)
                    : key === "snow"
                      ? t(m.weatherSnow)
                      : t(m.weatherStorm);
        return `${weather.temperatureC}\u00b0C ${word}`;
      })()
    : null;

  const encodedTenant = encodeURIComponent(tenantId);
  const roomsHref = `/t/${encodedTenant}/rooms`;
  const radioHref = `/t/${encodedTenant}/radio`;
  const breakStageHref = `${radioHref}?break=5`;
  const networkHref = `/t/${encodedTenant}/settings/system?tab=network`;
  const recallTargetHref = radio.breakState.recallRoomId
    ? `/t/${encodedTenant}/rooms/${encodeURIComponent(radio.breakState.recallRoomId)}/chat`
    : roomsHref;

  const hasAiTuneClearable = Boolean(
    aiInput.trim() ||
    radio.aiTunePrompt ||
    radio.aiTuneChips.length > 0 ||
    radio.aiTuneBusy ||
    radio.errorCode === "no_matching_stations",
  );

  function countryFilterAccessibility(code: string) {
    const country = formatCountryName(code, language);
    // Keep English place names out of the short action read by Live Voice.
    // They can exceed its length limit or contain verbs such as "ban".
    if (language === "en" || country === code) {
      return {
        "aria-label": t(countryFilterMessages.clearByCode, { code }),
        "aria-description": country === code ? undefined : country,
      };
    }
    return { "aria-label": t(countryFilterMessages.clear, { country, code }) };
  }

  function themeName(id: WorldRadioResolvedGlobeTheme): string {
    switch (id) {
      case "nocturne-brass":
        return t(m.themeNocturneBrass);
      case "dotscape-glass":
        return t(m.themeDotscapeGlass);
      case "porcelain-ink":
        return t(m.themePorcelainInk);
    }
  }

  function updateVernierFromClientX(clientX: number) {
    const el = vernierRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const lon = ratio * 360 - 180;
    setDialLon(lon);
    setExternalGlobeLon(lon);
    const tick = Math.round(ratio * 36);
    if (tick !== lastDetentTickRef.current) {
      lastDetentTickRef.current = tick;
      playWorldRadioDetentClick();
    }
  }

  function handleVernierPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    event.currentTarget.setPointerCapture?.(event.pointerId);
    scrubbingRef.current = true;
    updateVernierFromClientX(event.clientX);
  }

  function handleVernierPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!scrubbingRef.current) return;
    updateVernierFromClientX(event.clientX);
  }

  function handleVernierPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // Pointer capture may already have been released.
    }
    const lat = station?.lat ?? 20;
    void tuneNearestStationToCoords(lat, dialLon);
  }

  function handleVernierPointerCancel(
    event: React.PointerEvent<HTMLDivElement>,
  ) {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // Pointer capture may already have been released.
    }
  }

  function handleByoSubmit() {
    const count = importWorldRadioPlaylistText(byoText);
    if (count > 0) {
      setByoNotice(t(m.byoImportSuccess, { count }));
      setByoText("");
    } else {
      setByoNotice(t(m.byoImportEmpty));
    }
  }

  const needlePct = ((dialLon + 180) / 360) * 100;

  const StageRoot = embedded ? "section" : "main";

  return (
    <StageRoot
      aria-label={t(m.breakStageTitle)}
      className={embedded ? "wr-stage wr-stage--embedded" : "wr-stage"}
      data-globe-theme={resolvedTheme}
      data-testid="world-radio-stage"
    >
      {/* Top Quiet HUD Rail */}
      <header className="wr-hud-top">
        <div className="wr-hud-group">
          {embedded ? (
            tenantId ? (
              <Link
                className="wr-hud-btn"
                data-testid="world-radio-open-fullscreen"
                to={breakStageHref}
              >
                <Icon icon={ArrowUpRight01Icon} size={14} />
                <span>{t(m.openBreakStage)}</span>
              </Link>
            ) : null
          ) : (
            <Link
              className="wr-hud-btn"
              onClick={handleWorkspaceReturnClick}
              to={roomsHref}
            >
              <Icon icon={ArrowLeft01Icon} size={14} />
              <span>{t(m.backToWorkspace)}</span>
              <kbd className="wr-kbd-hint">Esc</kbd>
            </Link>
          )}

          {/* 3-Swatch Theme Picker */}
          <div
            aria-label={t(m.themeLabel)}
            className="wr-swatch-group"
            role="radiogroup"
          >
            {WORLD_RADIO_THEME_ORDER.map((themeId) => {
              const pal = WORLD_RADIO_THEME_PALETTES[themeId];
              const active = resolvedTheme === themeId;
              return (
                <button
                  aria-checked={active}
                  aria-label={themeName(themeId)}
                  className="wr-swatch-btn"
                  data-active={active}
                  key={themeId}
                  onClick={() => setWorldRadioGlobeTheme(themeId)}
                  role="radio"
                  style={{
                    background: pal.swatchBg,
                    borderColor: pal.swatchRing,
                  }}
                  title={themeName(themeId)}
                  type="button"
                />
              );
            })}
          </div>

          <Link
            aria-label={t(m.openNetworkActivity)}
            className="wr-hud-btn wr-hud-telemetry-link"
            to={networkHref}
          >
            <Icon icon={Activity01Icon} size={13} />
            <span className="wr-mono-meta">{radioTelemetry(radio, t)}</span>
          </Link>
        </div>

        <div className="wr-hud-group">
          {/* Break Timer */}
          <div
            aria-label={t(m.breakTimerLabel)}
            className="wr-segmented"
            role="group"
          >
            {radio.breakState.active ? (
              <WorldRadioBreakCountdown
                durationMinutes={radio.breakState.durationMinutes}
                endsAtMs={radio.breakState.endsAtMs}
                key={radio.breakState.endsAtMs ?? "active"}
                onCancel={stopWorldRadioBreak}
              />
            ) : (
              BREAK_PRESETS.map((mins) => (
                <button
                  className="wr-segmented-btn"
                  key={mins}
                  onClick={() => {
                    startWorldRadioBreak({
                      durationMinutes: mins,
                      recallOnAgentReady: radio.breakState.recallOnAgentReady,
                      watchingRoomIds: activity.runningRoomIds,
                    });
                  }}
                  type="button"
                >
                  {t(m.breakDurationMin, { minutes: mins })}
                </button>
              ))
            )}
          </div>

          {/* Live Atmosphere Sky Sync Toggle */}
          <button
            aria-pressed={
              atmosphere.preferences.enabled &&
              atmosphere.preferences.syncWorldRadio
            }
            className="wr-hud-btn"
            data-active={
              atmosphere.preferences.enabled &&
              atmosphere.preferences.syncWorldRadio
            }
            data-testid="world-radio-atmosphere-sync-toggle"
            onClick={() => {
              if (!atmosphere.preferences.enabled) {
                atmosphere.setEnabled(true);
                atmosphere.setSyncWorldRadio(true);
              } else {
                atmosphere.setSyncWorldRadio(
                  !atmosphere.preferences.syncWorldRadio,
                );
              }
            }}
            title={t(liveAtmosphereMessages.syncWorldRadioHint)}
            type="button"
          >
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full"
              style={{
                backgroundColor:
                  atmosphere.preferences.enabled &&
                  atmosphere.preferences.syncWorldRadio
                    ? "var(--app-atmosphere-dot)"
                    : "currentColor",
                opacity:
                  atmosphere.preferences.enabled &&
                  atmosphere.preferences.syncWorldRadio
                    ? 1
                    : 0.4,
              }}
            />
            <span>
              {atmosphere.preferences.enabled &&
              atmosphere.preferences.syncWorldRadio
                ? t(liveAtmosphereMessages.worldRadioSyncPill, {
                    phase: t(
                      solarPhase === "dawn"
                        ? liveAtmosphereMessages.phaseDawn
                        : solarPhase === "day"
                          ? liveAtmosphereMessages.phaseNoon
                          : solarPhase === "dusk"
                            ? liveAtmosphereMessages.phaseDusk
                            : liveAtmosphereMessages.phaseNight,
                    ),
                  })
                : t(liveAtmosphereMessages.worldRadioSyncOffPill)}
            </span>
          </button>

          {/* Break-until-Agent-Ready Toggle */}
          <button
            aria-pressed={radio.breakState.recallOnAgentReady}
            className="wr-hud-btn"
            data-active={radio.breakState.recallOnAgentReady}
            data-testid="world-radio-recall-toggle"
            onClick={() =>
              setWorldRadioBreakRecallOnReady(
                !radio.breakState.recallOnAgentReady,
                activity.runningRoomIds,
              )
            }
            type="button"
          >
            <Icon icon={AlarmClockIcon} size={13} />
            <span>
              {radio.breakState.recallOnAgentReady
                ? activity.runningRoomIds.length > 0
                  ? t(m.recallWatchingCount, {
                      count: activity.runningRoomIds.length,
                    })
                  : t(m.recallWatchingIdle)
                : t(m.recallToggleLabel)}
            </span>
          </button>

          <button
            aria-label={t(m.favoritesFilterAria, {
              count: radio.favorites.length,
            })}
            aria-pressed={favoritesOnly}
            className="wr-hud-btn"
            data-active={favoritesOnly}
            data-testid="world-radio-favorites-filter"
            onClick={() => setFavoritesOnly((prev) => !prev)}
            title={t(m.favoritesFilterAria, {
              count: radio.favorites.length,
            })}
            type="button"
          >
            <Icon icon={FavouriteIcon} size={13} />
            <span>{radio.favorites.length}</span>
          </button>

          {station ? (
            <button
              className="wr-hud-btn"
              data-testid="world-radio-postcard-trigger"
              onClick={() => setPostcardOpen(true)}
              type="button"
            >
              <Icon icon={Camera01Icon} size={13} />
              <span>{t(m.postcardButton)}</span>
            </button>
          ) : null}
        </div>
      </header>

      {/* Center Hero Orthographic Globe */}
      <section className="wr-stage-hero">
        {radio.breakState.recalled ||
        (favoritesOnly && radio.favorites.length === 0) ? (
          <div
            className="wr-stage-banner-stack"
            data-testid="world-radio-banner-stack"
          >
            {radio.breakState.recalled ? (
              <div
                className="wr-recall-banner"
                data-testid="world-radio-recall-banner"
                role="status"
              >
                <Icon icon={AlarmClockIcon} size={16} />
                <span style={{ fontSize: 13, fontWeight: 580 }}>
                  {radio.breakState.recallReason === "break_timer_complete"
                    ? t(m.recallBannerTimerTitle)
                    : t(m.recallBannerTitle)}
                </span>
                <Link
                  className="wr-hud-btn"
                  data-active="true"
                  onClick={handleWorkspaceReturnClick}
                  to={recallTargetHref}
                >
                  <span>{t(m.recallBannerReturn)}</span>
                  <Icon icon={ArrowUpRight01Icon} size={12} />
                </Link>
                <button
                  className="wr-chip"
                  onClick={stopWorldRadioBreak}
                  type="button"
                >
                  {t(m.recallBannerStay)}
                </button>
              </div>
            ) : null}

            {favoritesOnly && radio.favorites.length === 0 ? (
              <div
                className="wr-recall-banner"
                data-testid="world-radio-favorites-empty"
                role="status"
              >
                <Icon icon={FavouriteIcon} size={14} />
                <span className="text-xs">{t(m.favoritesEmptyNotice)}</span>
                <button
                  className="wr-chip"
                  onClick={() => setFavoritesOnly(false)}
                  type="button"
                >
                  {t(m.favoritesShowAllAction)}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <WorldRadioGlobe
          active
          activeStation={station}
          ariaLabel={t(m.globeAriaLabel)}
          countryLock={radio.countryLock}
          externalRotationLon={externalGlobeLon}
          favorites={radio.favorites}
          favoritesOnly={favoritesOnly}
          onClickCountry={handleGlobeClickCountry}
          onRotationChange={handleGlobeRotationChange}
          onSelectStation={handleGlobeSelectStation}
          showReticle
          stations={visibleStations}
          theme={resolvedTheme}
        />

        {/* Floating On-Device 15s Whisper Caption Drawer */}
        {radio.lastTranslation ? (
          <aside
            aria-live="polite"
            className="wr-caption-drawer"
            data-testid="world-radio-caption-drawer"
          >
            <div className="wr-caption-head">
              <span className="wr-mono-meta">
                {t(m.translateBadgeOnDevice)}
                {radio.lastTranslation.detectedLanguage
                  ? ` \u00b7 ${radio.lastTranslation.detectedLanguage.toUpperCase()}`
                  : ""}
              </span>
              <button
                aria-label={t(m.translateDismiss)}
                className="wr-chip"
                data-voice-close=""
                onClick={clearWorldRadioTranslation}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            </div>
            {radio.lastTranslation.ok ? (
              <>
                {radio.lastTranslation.originalText ? (
                  <p className="wr-caption-original">
                    {radio.lastTranslation.originalText}
                  </p>
                ) : null}
                {radio.lastTranslation.translatedText ? (
                  <p className="wr-caption-translated">
                    {radio.lastTranslation.translatedText}
                  </p>
                ) : null}
              </>
            ) : (
              <p className="wr-caption-translated">
                {radio.lastTranslation.unavailableReason ===
                "bridge_unavailable"
                  ? t(m.translateUnavailableBridge)
                  : radio.lastTranslation.unavailableReason === "no_local_asr"
                    ? t(m.translateUnavailableNoModel)
                    : t(m.translateFailed)}
              </p>
            )}
          </aside>
        ) : null}
      </section>

      {/* Braun / OB-4 Bottom Instrument Dock */}
      <footer className="wr-dock">
        <div className="wr-dock-inner">
          {/* App Store 5.2.3 BYO Importer when public directory is disabled */}
          {!radio.publicDirectoryEnabled && radio.stations.length === 0 ? (
            <div className="wr-byo-box" data-testid="world-radio-byo-importer">
              <p className="wr-mono-meta" style={{ margin: 0 }}>
                {t(m.byoImportDisabledDirectoryNotice)}
              </p>
              <textarea
                aria-label={t(m.byoImportHeading)}
                className="wr-byo-textarea"
                onChange={(event) => setByoText(event.target.value)}
                placeholder={t(m.byoImportPlaceholder)}
                value={byoText}
              />
              <div className="wr-popover-row">
                <span className="wr-mono-meta">{byoNotice ?? ""}</span>
                <Button onClick={handleByoSubmit} size="compact" tone="primary">
                  {t(m.byoImportAction)}
                </Button>
              </div>
            </div>
          ) : null}

          {/* AI Natural-Language Tuner Command Line */}
          <form
            className="wr-ai-bar"
            onSubmit={(event) => {
              event.preventDefault();
              if (!aiInput.trim()) {
                setAiInput("");
              }
              void applyWorldRadioAiTunePrompt(aiInput);
            }}
          >
            <div className="wr-ai-input-wrap">
              <Icon icon={SparklesIcon} size={14} />
              <input
                aria-label={t(m.aiTuneSubmit)}
                className="wr-ai-input"
                data-testid="world-radio-ai-tuner-input"
                onChange={(event) => {
                  const nextValue = event.target.value;
                  setAiInput(nextValue);
                  if (
                    !nextValue.trim() &&
                    (radio.aiTunePrompt ||
                      radio.aiTuneChips.length > 0 ||
                      radio.aiTuneBusy ||
                      radio.errorCode === "no_matching_stations")
                  ) {
                    clearWorldRadioAiTune();
                  }
                }}
                placeholder={t(m.aiTunePlaceholder)}
                ref={aiInputRef}
                type="text"
                value={aiInput}
              />
              {hasAiTuneClearable ? (
                <button
                  aria-label={t(m.aiTuneClear)}
                  className="wr-chip"
                  data-testid="world-radio-ai-clear"
                  onClick={() => {
                    setAiInput("");
                    clearWorldRadioAiTune();
                  }}
                  title={t(m.aiTuneClear)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={11} />
                </button>
              ) : null}
              <button
                className="wr-chip"
                data-active={Boolean(aiInput.trim())}
                disabled={radio.aiTuneBusy}
                type="submit"
              >
                {t(m.aiTuneSubmit)}
              </button>
            </div>

            {radio.aiTuneChips.length > 0 ? (
              <div className="wr-chip-row" data-testid="world-radio-ai-chips">
                {radio.aiTuneChips.map((chip) => {
                  const chipLabel = formatAiTuneChipLabel(chip, language);
                  return (
                    <button
                      aria-label={t(wrUx.aiTuneClearChipAria, {
                        label: chipLabel,
                      })}
                      className="wr-chip"
                      data-active="true"
                      key={chip.id}
                      onClick={() => removeWorldRadioAiChip(chip)}
                      type="button"
                    >
                      <span>{chipLabel}</span>
                      <Icon icon={Cancel01Icon} size={10} />
                    </button>
                  );
                })}
              </div>
            ) : null}
          </form>

          {/* Horizontal Hairline Analog Shortwave Vernier Scale (36px) */}
          <div
            aria-label={t(m.vernierScaleLabel)}
            aria-valuemax={180}
            aria-valuemin={-180}
            aria-valuenow={Math.round(dialLon)}
            className="wr-vernier-wrap"
            data-testid="world-radio-vernier-dial"
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                const delta = event.key === "ArrowLeft" ? -6 : 6;
                const next = Math.max(-180, Math.min(180, dialLon + delta));
                setDialLon(next);
                setExternalGlobeLon(next);
                playWorldRadioDetentClick();
              } else if (event.key === "Enter") {
                event.preventDefault();
                void tuneNearestStationToCoords(station?.lat ?? 20, dialLon);
              }
            }}
            onLostPointerCapture={handleVernierPointerCancel}
            onPointerCancel={handleVernierPointerCancel}
            onPointerDown={handleVernierPointerDown}
            onPointerMove={handleVernierPointerMove}
            onPointerUp={handleVernierPointerUp}
            ref={vernierRef}
            role="slider"
            tabIndex={0}
          >
            <div className="wr-vernier-head">
              <span className="wr-vernier-readout">
                {formatLongitudeReadout(dialLon)}
              </span>
              <span aria-hidden="true" className="wr-vernier-band">
                SW &middot; 180&deg;W &mdash; 0&deg; &mdash; 180&deg;E
              </span>
            </div>
            <div aria-hidden="true" className="wr-vernier-track">
              {VERNIER_TICKS.map((idx) => (
                <span
                  className={
                    idx % 6 === 0
                      ? "wr-vernier-tick wr-vernier-tick--major"
                      : "wr-vernier-tick wr-vernier-tick--minor"
                  }
                  key={idx}
                />
              ))}
              <span
                aria-hidden="true"
                className="wr-vernier-needle"
                style={{ left: `${needlePct}%` }}
              />
            </div>
          </div>

          {/* Editorial Masthead + Controls */}
          <div className="wr-dock-main">
            <div className="wr-masthead">
              <button
                aria-label={
                  radio.sourceMode === "local-ambient"
                    ? isPlaying
                      ? t(m.pauseLocalAmbient)
                      : t(m.playLocalAmbient)
                    : isPlaying
                      ? t(radioControls.pauseStation)
                      : t(radioControls.playStation)
                }
                className="wr-play-disc"
                data-testid="world-radio-play-toggle"
                onClick={() => void toggleWorldRadioPlayback()}
                type="button"
              >
                <Icon icon={isPlaying ? PauseIcon : PlayIcon} size={18} />
              </button>

              <WorldRadioFftBars
                active={
                  radio.sourceMode === "world-radio" &&
                  radio.playbackStatus === "playing" &&
                  !radio.muted
                }
              />

              <div className="wr-masthead-copy">
                <div className="wr-masthead-city-row">
                  {station && radio.sourceMode === "world-radio" ? (
                    <span className="wr-iso-keycap">{station.countryCode}</span>
                  ) : null}
                  <h1 className="wr-masthead-city">
                    {radio.sourceMode === "local-ambient"
                      ? t(m.sourceLocalAmbient)
                      : station
                        ? stationCityLabel
                        : t(radioControls.brandName)}
                  </h1>
                  {station &&
                  radio.sourceMode === "world-radio" &&
                  localClock ? (
                    <span
                      className="wr-mono-meta"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                      }}
                    >
                      <Icon icon={solarIcon(solarPhase)} size={12} />
                      <StationClockLabel clock={localClock} />
                    </span>
                  ) : null}
                </div>

                <p
                  className="wr-masthead-station"
                  role={radio.errorCode ? "status" : undefined}
                >
                  {radio.errorCode === "all_streams_failed"
                    ? t(m.statusError)
                    : radio.errorCode === "air_gapped"
                      ? t(m.statusAirGapped)
                      : radio.errorCode === "no_matching_stations"
                        ? t(m.statusNoMatch)
                        : radio.sourceMode === "local-ambient"
                          ? t(m.telemetryLocal)
                          : station
                            ? `${station.name}${radio.icyTitle ? ` \u00b7 ${radio.icyTitle}` : ""}`
                            : t(radioControls.brandName)}
                </p>

                {station && radio.sourceMode === "world-radio" ? (
                  <div className="wr-masthead-telemetry">
                    {showSecondaryCountry ? (
                      <span className="wr-mono-meta">
                        {stationCountryLabel}
                      </span>
                    ) : null}
                    <span className="wr-mono-meta">
                      {formatCoordinates(station.lat, station.lon)}
                    </span>
                    <button
                      aria-pressed={radio.weatherEnabled}
                      className="wr-chip wr-chip--quiet"
                      data-active={radio.weatherEnabled}
                      onClick={() =>
                        setWorldRadioWeatherEnabled(!radio.weatherEnabled)
                      }
                      title={t(m.weatherOptInHint)}
                      type="button"
                    >
                      <Icon icon={CloudIcon} size={11} />
                      <span>{weatherLabel ?? t(m.weatherToggleLabel)}</span>
                    </button>
                    {radio.countryLock ? (
                      <button
                        {...countryFilterAccessibility(radio.countryLock)}
                        className="wr-chip"
                        data-active="true"
                        onClick={() => setWorldRadioCountryLock(null)}
                        type="button"
                      >
                        <Icon icon={LockIcon} size={11} />
                        <span>{radio.countryLock}</span>
                        <Icon icon={Cancel01Icon} size={10} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="wr-dock-actions">
              {/* 15s On-Device Translate Trigger with live RAM fill ring */}
              <WorldRadioTranslateButton
                playbackStatus={radio.playbackStatus}
                sourceMode={radio.sourceMode}
                translationBusy={radio.translationBusy}
              />

              <button
                aria-label={t(m.roamNext)}
                className="wr-hud-btn wr-dock-roam-btn"
                data-testid="world-radio-roam-next"
                onClick={() =>
                  void roamNextWorldRadioStation({ playStatic: true })
                }
                type="button"
              >
                <Icon icon={ShuffleIcon} size={14} />
                <span>{t(m.roamNext)}</span>
              </button>

              {station ? (
                <button
                  aria-label={
                    isFavorite ? t(m.favoriteRemove) : t(m.favoriteAdd)
                  }
                  aria-pressed={isFavorite}
                  className="wr-hud-btn wr-dock-icon-btn"
                  data-active={isFavorite}
                  onClick={() => toggleWorldRadioFavorite(station)}
                  title={isFavorite ? t(m.favoriteRemove) : t(m.favoriteAdd)}
                  type="button"
                >
                  <Icon icon={FavouriteIcon} size={14} />
                </button>
              ) : null}

              <button
                aria-label={radio.muted ? t(m.unmuteAudio) : t(m.muteAudio)}
                aria-pressed={radio.muted}
                className="wr-hud-btn wr-dock-icon-btn"
                onClick={() => setWorldRadioMuted(!radio.muted)}
                title={radio.muted ? t(m.unmuteAudio) : t(m.muteAudio)}
                type="button"
              >
                <Icon
                  icon={radio.muted ? VolumeMute01Icon : VolumeHighIcon}
                  size={14}
                />
              </button>

              <div
                aria-label={t(m.sourceLabel)}
                className="wr-segmented wr-dock-source-switch"
                role="radiogroup"
              >
                <button
                  aria-checked={radio.sourceMode === "world-radio"}
                  aria-label={t(m.sourceWorldRadio)}
                  className="wr-segmented-btn"
                  data-active={radio.sourceMode === "world-radio"}
                  onClick={() => void setWorldRadioSourceMode("world-radio")}
                  role="radio"
                  title={t(m.sourceWorldRadio)}
                  type="button"
                >
                  <Icon icon={Globe02Icon} size={12} />
                </button>
                <button
                  aria-checked={radio.sourceMode === "local-ambient"}
                  aria-label={t(m.sourceLocalAmbient)}
                  className="wr-segmented-btn"
                  data-active={radio.sourceMode === "local-ambient"}
                  onClick={() => void setWorldRadioSourceMode("local-ambient")}
                  role="radio"
                  title={t(m.sourceLocalAmbient)}
                  type="button"
                >
                  <Icon icon={HeadphonesIcon} size={12} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </footer>

      {postcardOpen && station ? (
        <Suspense fallback={null}>
          <LazyPostcardModal
            exploredCountriesCount={radio.exploredCountries.length}
            icyTitle={radio.icyTitle}
            onClose={() => setPostcardOpen(false)}
            station={station}
            theme={resolvedTheme}
            weatherLabel={weatherLabel}
          />
        </Suspense>
      ) : null}
    </StageRoot>
  );
}
