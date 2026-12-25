import "@/app/world-radio.css";

import {
  FavouriteIcon,
  FilterHorizontalIcon,
  Globe02Icon,
  ShuffleIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useId, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useTranslation } from "@/i18n/use-translation";

import { formatWorldRadioCityLabel } from "./geo-math";
import { stationClock } from "./station-clock";
import { StationClockLabel } from "./station-clock-label";
import {
  initWorldRadioSession,
  roamNextWorldRadioStation,
  setWorldRadioLanguageFilterMode,
  setWorldRadioPopoverOpen,
  toggleWorldRadioFavorite,
  useWorldRadioState,
} from "./store";
import { radioTelemetry } from "./world-radio-telemetry";
import { worldRadioMessages as m } from "./world-radio.messages";
import { WorldRadioFftBars } from "./world-radio-fft-bars";

const LazyWorldRadioPopover = lazy(() =>
  import("./world-radio-popover").then((mod) => ({
    default: mod.WorldRadioPopover,
  })),
);

export interface WorldRadioMiniBarEnhancementProps {
  readonly accountId?: string;
  readonly hideStageLink?: boolean;
  readonly tenantId: string;
}

/**
 * Lazy-loaded World Radio telemetry & quick-controls strip embedded inside
 * BotFmMiniBar when Labs is enabled. Keeps initial bundle delta at 0 B.
 */
export function WorldRadioMiniBarEnhancement({
  accountId,
  hideStageLink = false,
  tenantId,
}: WorldRadioMiniBarEnhancementProps) {
  const { language, t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const radio = useWorldRadioState();
  const [clockTick, setClockTick] = useState(() => new Date());
  const cityId = useId();
  const clockId = useId();

  useEffect(() => {
    initWorldRadioSession({
      accountId,
      labEnabled: true,
      onOpenStageCommand: (breakMinutes) => {
        const suffix = breakMinutes ? `?break=${breakMinutes}` : "";
        void navigate(`/t/${encodeURIComponent(tenantId)}/radio${suffix}`);
      },
    });
  }, [accountId, navigate, tenantId]);

  useEffect(() => {
    const timer = setInterval(() => setClockTick(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // Never leave a stale popoverOpen=true flag when the mini-bar hides or unmounts.
  useEffect(() => {
    return () => {
      setWorldRadioPopoverOpen(false);
    };
  }, []);

  const station = radio.currentStation;
  const isRadioPlaying =
    radio.sourceMode === "world-radio" && radio.playbackStatus === "playing";
  const isFavorite = station
    ? radio.favorites.some((f) => f.id === station.id)
    : false;
  const localClock = station
    ? stationClock(station, clockTick, language)
    : null;
  const encodedTenant = encodeURIComponent(tenantId);
  const normalizedPathname = location.pathname.replace(/\/+$/u, "");
  const isOnRadioStage =
    normalizedPathname === `/t/${encodedTenant}/radio` ||
    normalizedPathname === `/t/${tenantId}/radio`;
  const networkHref = `/t/${encodedTenant}/settings/system?tab=network`;
  const stageHref = `/t/${encodedTenant}/radio?break=5`;

  function cycleLanguageFilter() {
    const next =
      radio.languageFilterMode === "skip-known"
        ? "learn"
        : radio.languageFilterMode === "learn"
          ? "all"
          : "skip-known";
    setWorldRadioLanguageFilterMode(next);
  }

  return (
    <>
      <WorldRadioFftBars active={isRadioPlaying} />

      {station && radio.sourceMode === "world-radio" ? (
        <button
          aria-describedby={localClock ? `${cityId} ${clockId}` : cityId}
          aria-expanded={radio.popoverOpen}
          aria-label={t(m.openPopoverLabel)}
          className="wr-minibar-station-btn"
          data-testid="world-radio-minibar-station"
          onClick={() => setWorldRadioPopoverOpen(!radio.popoverOpen)}
          type="button"
        >
          <span className="wr-iso-keycap">{station.countryCode}</span>
          <span className="wr-minibar-city" id={cityId}>
            {formatWorldRadioCityLabel(station, language)}
          </span>
          {localClock ? (
            <span className="wr-minibar-clock">
              {"\u00b7 "}
              <StationClockLabel clock={localClock} id={clockId} />
            </span>
          ) : null}
          <span className="wr-minibar-icy">
            {radio.playbackStatus === "buffering"
              ? t(m.statusBuffering)
              : radio.playbackStatus === "paused"
                ? t(m.statusPaused)
                : (radio.icyTitle ?? station.name)}
          </span>
        </button>
      ) : null}

      <Link
        aria-label={t(m.openNetworkActivity)}
        className="wr-minibar-pill"
        data-testid="world-radio-transparency-pill"
        to={networkHref}
      >
        {radioTelemetry(radio, t)}
      </Link>

      <button
        aria-label={t(m.roamNext)}
        className="wr-minibar-icon-btn"
        onClick={() => void roamNextWorldRadioStation({ playStatic: true })}
        title={t(m.roamNext)}
        type="button"
      >
        <Icon icon={ShuffleIcon} size={14} />
      </button>

      <button
        aria-label={t(m.languageFilterLabel)}
        className="wr-minibar-icon-btn wr-minibar-secondary-btn"
        data-active={radio.languageFilterMode !== "all"}
        onClick={cycleLanguageFilter}
        title={t(m.languageFilterLabel)}
        type="button"
      >
        <Icon icon={FilterHorizontalIcon} size={14} />
      </button>

      {station ? (
        <button
          aria-label={isFavorite ? t(m.favoriteRemove) : t(m.favoriteAdd)}
          aria-pressed={isFavorite}
          className="wr-minibar-icon-btn wr-minibar-secondary-btn"
          data-active={isFavorite}
          data-voice-risk={isFavorite ? "never" : undefined}
          onClick={() => toggleWorldRadioFavorite(station)}
          title={isFavorite ? t(m.favoriteRemove) : t(m.favoriteAdd)}
          type="button"
        >
          <Icon icon={FavouriteIcon} size={14} />
        </button>
      ) : null}

      {!hideStageLink && !isOnRadioStage ? (
        <Link
          aria-label={t(m.openBreakStage)}
          className="wr-minibar-icon-btn"
          title={t(m.openBreakStage)}
          to={stageHref}
        >
          <Icon icon={Globe02Icon} size={14} />
        </Link>
      ) : null}

      {radio.popoverOpen ? (
        <Suspense fallback={null}>
          <LazyWorldRadioPopover tenantId={tenantId} />
        </Suspense>
      ) : null}
    </>
  );
}
