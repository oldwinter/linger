import "@/app/world-radio.css";

import {
  Activity01Icon,
  ArrowUpRight01Icon,
  AudioWave01Icon,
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
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import {
  setBotFmDjMode,
  setBotFmEarconsEnabled,
  useBotFmState,
} from "@/features/bot-fm/store";
import { useTranslation } from "@/i18n/use-translation";

import { formatAiTuneChipLabel } from "./ai-tuner-labels";
import {
  classifyWmoWeatherCode,
  computeSolarPhase,
  formatCountryName,
  formatLanguageName,
  formatWorldRadioCityLabel,
} from "./geo-math";
import { stationClock } from "./station-clock";
import { StationClockLabel } from "./station-clock-label";
import {
  applyWorldRadioAiTunePrompt,
  clearWorldRadioAiTune,
  filterWorldRadioStations,
  importWorldRadioPlaylistText,
  removeWorldRadioAiChip,
  roamNextWorldRadioStation,
  setWorldRadioAutoRoamMinutes,
  setWorldRadioCountryLock,
  setWorldRadioLanguageFilterMode,
  setWorldRadioPopoverOpen,
  setWorldRadioSourceMode,
  setWorldRadioWeatherEnabled,
  toggleWorldRadioFavorite,
  toggleWorldRadioLearnLanguage,
  toggleWorldRadioPlayback,
  tuneWorldRadioStation,
  useWorldRadioState,
} from "./store";
import type {
  WorldRadioAutoRoamMinutes,
  WorldRadioLanguageFilterMode,
  WorldRadioSolarPhase,
} from "./types";
import { radioControls } from "./world-radio-controls.messages";
import { worldRadioMessages as m } from "./world-radio.messages";
import { worldRadioUxMessages as wrUx } from "./world-radio-ux.messages";
import { WorldRadioGlobe } from "./world-radio-globe";
import { resolveWorldRadioGlobeTheme } from "./world-radio-themes";

const AUTO_ROAM_OPTIONS: readonly WorldRadioAutoRoamMinutes[] = [0, 15, 30, 60];
const LEARN_LANG_CHIPS = ["ja", "fr", "es", "de", "it", "pt", "ko"] as const;

const POPOVER_FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getPopoverFocusables(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return [
    ...root.querySelectorAll<HTMLElement>(POPOVER_FOCUSABLE_SELECTOR),
  ].filter(
    (element) =>
      !element.closest("[inert]") &&
      !element.hasAttribute("hidden") &&
      element.getAttribute("aria-hidden") !== "true",
  );
}

function capturePopoverOpener(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
    ? active
    : null;
}

function isRestorableFocusTarget(
  element: HTMLElement | null,
): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    !element.closest("[inert]") &&
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true",
  );
}

function solarPhaseIcon(phase: WorldRadioSolarPhase) {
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

export interface WorldRadioPopoverProps {
  readonly tenantId: string;
}

/**
 * 340px Raycast Frosted-Glass Popover for World Radio × Bot FM.
 * Lazily loaded only when opened; strictly cancels globe RAF and zeroes canvas on close.
 */
export function WorldRadioPopover({ tenantId }: WorldRadioPopoverProps) {
  const { language, t } = useTranslation();
  const { resolved: appTheme } = useTheme();
  const radio = useWorldRadioState();
  const botFm = useBotFmState();

  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [aiInput, setAiInput] = useState(radio.aiTunePrompt);
  const [showByoImport, setShowByoImport] = useState(
    !radio.publicDirectoryEnabled && radio.customStations.length === 0,
  );
  const [byoText, setByoText] = useState("");
  const [byoNotice, setByoNotice] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => new Date());
  const dialogRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setAiInput(radio.aiTunePrompt);
  }, [radio.aiTunePrompt]);

  // Capture opener, move initial focus into the dialog, and restore focus on close/unmount.
  useLayoutEffect(() => {
    if (!radio.popoverOpen) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const currentActive = capturePopoverOpener();
    if (currentActive && !dialog.contains(currentActive)) {
      openerRef.current = currentActive;
    }

    const focusables = getPopoverFocusables(dialog);
    const initialTarget = focusables[0] ?? dialog;
    if (!dialog.contains(document.activeElement)) {
      initialTarget.focus({ preventScroll: true });
    }

    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (isRestorableFocusTarget(opener)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [radio.popoverOpen]);

  useEffect(() => {
    if (!radio.popoverOpen) return;
    const timer = setInterval(() => setNowTick(new Date()), 30_000);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setWorldRadioPopoverOpen(false);
        return;
      }
      if (event.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = getPopoverFocusables(dialog);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!dialog.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && (active === first || active === dialog)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearInterval(timer);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [radio.popoverOpen]);

  if (!radio.popoverOpen) return null;

  const resolvedGlobeTheme = resolveWorldRadioGlobeTheme(
    radio.globeTheme,
    appTheme,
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
  const hasAiTuneClearable = Boolean(
    aiInput.trim() ||
    radio.aiTunePrompt ||
    radio.aiTuneChips.length > 0 ||
    radio.aiTuneBusy ||
    radio.errorCode === "no_matching_stations",
  );
  const isPlaying =
    radio.sourceMode === "world-radio"
      ? radio.playbackStatus === "playing"
      : botFm.enabled;
  const isFavorite = station
    ? radio.favorites.some((f) => f.id === station.id)
    : false;
  const localClock = station ? stationClock(station, nowTick, language) : null;
  const solarPhase = station
    ? computeSolarPhase(station.lat, station.lon, nowTick)
    : "day";
  const weather = station ? radio.weatherByStationId[station.id] : undefined;
  const weatherWord = weather
    ? (() => {
        const key = classifyWmoWeatherCode(weather.weatherCode);
        switch (key) {
          case "clear":
            return t(m.weatherClear);
          case "cloudy":
            return t(m.weatherCloudy);
          case "fog":
            return t(m.weatherFog);
          case "drizzle":
            return t(m.weatherDrizzle);
          case "rain":
            return t(m.weatherRain);
          case "snow":
            return t(m.weatherSnow);
          case "storm":
            return t(m.weatherStorm);
        }
      })()
    : null;

  const encodedTenant = encodeURIComponent(tenantId);
  const breakStageHref = `/t/${encodedTenant}/radio?break=5`;
  const networkHref = `/t/${encodedTenant}/settings/system?tab=network`;
  const visibleStations = filterWorldRadioStations(radio, nowTick);

  function handleByoSubmit() {
    const count = importWorldRadioPlaylistText(byoText);
    if (count > 0) {
      setByoNotice(t(m.byoImportSuccess, { count }));
      setByoText("");
    } else {
      setByoNotice(t(m.byoImportEmpty));
    }
  }

  return (
    <>
      <div
        aria-hidden="true"
        className="wr-popover-backdrop"
        onClick={() => setWorldRadioPopoverOpen(false)}
      />
      <section
        aria-label={t(radioControls.brandName)}
        aria-modal="true"
        className="wr-popover"
        data-globe-theme={resolvedGlobeTheme}
        data-testid="world-radio-popover"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        {/* Top 148px Interactive Mini-Globe */}
        <div className="wr-popover-globe-wrap">
          <WorldRadioGlobe
            active={radio.popoverOpen}
            activeStation={station}
            ariaLabel={t(m.globeAriaLabel)}
            compact
            countryLock={radio.countryLock}
            favorites={radio.favorites}
            favoritesOnly={favoritesOnly}
            onClickCountry={(cc) => {
              const next = radio.countryLock === cc ? null : cc;
              setWorldRadioCountryLock(next);
              if (next) void roamNextWorldRadioStation({ playStatic: true });
            }}
            onSelectStation={(picked) => {
              void tuneWorldRadioStation(picked, { playStatic: true });
            }}
            stations={visibleStations}
            theme={resolvedGlobeTheme}
          />
          <div className="wr-popover-globe-overlay">
            <span className="wr-mono-meta wr-popover-explored-pill">
              {t(m.exploredCountriesCount, {
                count: radio.exploredCountries.length,
              })}
            </span>
            <button
              aria-label={t(m.closePopoverLabel)}
              className="wr-chip"
              data-voice-close=""
              onClick={() => setWorldRadioPopoverOpen(false)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        </div>

        <div className="wr-popover-body">
          {/* City Masthead */}
          <div className="wr-popover-masthead">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="wr-popover-meta-row">
                {station && radio.sourceMode === "world-radio" ? (
                  <span className="wr-iso-keycap">{station.countryCode}</span>
                ) : null}
                <h2 className="wr-popover-city">
                  {radio.sourceMode === "local-ambient"
                    ? t(m.sourceLocalAmbient)
                    : station
                      ? stationCityLabel
                      : t(radioControls.brandName)}
                </h2>
              </div>
              {station && radio.sourceMode === "world-radio" ? (
                <>
                  <p className="wr-popover-station">{station.name}</p>
                  {radio.icyTitle ? (
                    <p className="wr-popover-icy">{radio.icyTitle}</p>
                  ) : null}
                </>
              ) : null}
            </div>
            <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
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
                className="wr-chip"
                data-active={isPlaying}
                onClick={() => void toggleWorldRadioPlayback()}
                type="button"
              >
                <Icon icon={isPlaying ? PauseIcon : PlayIcon} size={13} />
              </button>
              <button
                aria-label={t(m.roamNext)}
                className="wr-chip"
                onClick={() =>
                  void roamNextWorldRadioStation({ playStatic: true })
                }
                type="button"
              >
                <Icon icon={ShuffleIcon} size={13} />
              </button>
              {station ? (
                <button
                  aria-label={
                    isFavorite ? t(m.favoriteRemove) : t(m.favoriteAdd)
                  }
                  aria-pressed={isFavorite}
                  className="wr-chip"
                  data-active={isFavorite}
                  data-voice-risk={isFavorite ? "never" : undefined}
                  onClick={() => toggleWorldRadioFavorite(station)}
                  type="button"
                >
                  <Icon icon={FavouriteIcon} size={13} />
                </button>
              ) : null}
            </div>
          </div>

          {/* Local Clock + Solar Phase + Opt-in Weather Chip */}
          {station && radio.sourceMode === "world-radio" ? (
            <div className="wr-popover-meta-row">
              {localClock ? (
                <span
                  className="wr-mono-meta"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Icon icon={solarPhaseIcon(solarPhase)} size={12} />
                  <StationClockLabel clock={localClock} />
                </span>
              ) : null}
              {showSecondaryCountry ? (
                <span className="wr-mono-meta">{stationCountryLabel}</span>
              ) : null}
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
                <Icon icon={CloudIcon} size={12} />
                <span>
                  {radio.weatherEnabled && weather && weatherWord
                    ? `${weather.temperatureC}\u00b0C ${weatherWord}`
                    : t(m.weatherToggleLabel)}
                </span>
              </button>
            </div>
          ) : null}

          {/* AI Natural-Language Quick Tuner */}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!aiInput.trim()) {
                setAiInput("");
              }
              void applyWorldRadioAiTunePrompt(aiInput);
            }}
          >
            <div className="wr-ai-input-wrap">
              <Icon icon={SparklesIcon} size={13} />
              <input
                aria-label={t(m.aiTuneSubmit)}
                className="wr-ai-input"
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
                type="text"
                value={aiInput}
              />
              {hasAiTuneClearable ? (
                <button
                  aria-label={t(m.aiTuneClear)}
                  className="wr-chip"
                  data-testid="world-radio-popover-ai-clear"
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
            </div>
          </form>

          {radio.errorCode === "no_matching_stations" ? (
            <p
              className="wr-mono-meta"
              data-testid="world-radio-popover-no-match"
              role="status"
              style={{ margin: 0 }}
            >
              {t(m.statusNoMatch)}
            </p>
          ) : null}

          {radio.aiTuneChips.length > 0 ? (
            <div
              className="wr-chip-row"
              data-testid="world-radio-popover-ai-chips"
            >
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

          {/* Source Switch */}
          <div className="wr-popover-row">
            <span className="wr-popover-label">{t(m.sourceLabel)}</span>
            <div
              className="wr-segmented"
              role="radiogroup"
              aria-label={t(m.sourceLabel)}
            >
              <button
                aria-checked={radio.sourceMode === "world-radio"}
                className="wr-segmented-btn"
                data-active={radio.sourceMode === "world-radio"}
                onClick={() => void setWorldRadioSourceMode("world-radio")}
                role="radio"
                type="button"
              >
                <Icon icon={Globe02Icon} size={12} />
                <span>{t(m.sourceWorldRadio)}</span>
              </button>
              <button
                aria-checked={radio.sourceMode === "local-ambient"}
                className="wr-segmented-btn"
                data-active={radio.sourceMode === "local-ambient"}
                onClick={() => void setWorldRadioSourceMode("local-ambient")}
                role="radio"
                type="button"
              >
                <Icon icon={HeadphonesIcon} size={12} />
                <span>{t(m.sourceLocalAmbient)}</span>
              </button>
            </div>
          </div>

          {/* Language Filter (Default Skip Known) */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="wr-popover-row">
              <span className="wr-popover-label">
                {t(m.languageFilterLabel)}
              </span>
              <div
                className="wr-segmented"
                role="radiogroup"
                aria-label={t(m.languageFilterLabel)}
              >
                {(
                  [
                    ["skip-known", t(m.languageModeSkipKnown)],
                    ["learn", t(m.languageModeLearn)],
                    ["all", t(m.languageModeAll)],
                  ] as readonly [WorldRadioLanguageFilterMode, string][]
                ).map(([modeId, label]) => (
                  <button
                    aria-checked={radio.languageFilterMode === modeId}
                    className="wr-segmented-btn"
                    data-active={radio.languageFilterMode === modeId}
                    key={modeId}
                    onClick={() => setWorldRadioLanguageFilterMode(modeId)}
                    role="radio"
                    type="button"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            {radio.languageFilterMode === "skip-known" ? (
              <span className="wr-mono-meta">
                {t(m.languageKnownHint, {
                  languages: radio.skipKnownLanguages
                    .map((l) => l.toUpperCase())
                    .join(" / "),
                })}
              </span>
            ) : null}
            {radio.languageFilterMode === "learn" ? (
              <div className="wr-chip-row">
                {LEARN_LANG_CHIPS.map((code) => {
                  const selected = radio.learnLanguages.includes(code);
                  return (
                    <button
                      aria-pressed={selected}
                      className="wr-chip"
                      data-active={selected}
                      key={code}
                      onClick={() => toggleWorldRadioLearnLanguage(code)}
                      type="button"
                    >
                      <span>{code.toUpperCase()}</span>
                      <span>{formatLanguageName(code, language)}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          {/* Auto-Roam Timer */}
          <div className="wr-popover-row">
            <span className="wr-popover-label">{t(m.autoRoamLabel)}</span>
            <div
              className="wr-segmented"
              role="radiogroup"
              aria-label={t(m.autoRoamLabel)}
            >
              {AUTO_ROAM_OPTIONS.map((mins) => (
                <button
                  aria-checked={radio.autoRoamMinutes === mins}
                  className="wr-segmented-btn"
                  data-active={radio.autoRoamMinutes === mins}
                  key={mins}
                  onClick={() => setWorldRadioAutoRoamMinutes(mins)}
                  role="radio"
                  type="button"
                >
                  {mins === 0
                    ? t(m.autoRoamOff)
                    : t(m.autoRoamMinutes, { minutes: mins })}
                </button>
              ))}
            </div>
          </div>

          {/* Country Lock, Favorites Map, BYO M3U/OPML */}
          <div className="wr-chip-row">
            {radio.countryLock ? (
              <button
                className="wr-chip"
                data-active="true"
                onClick={() => setWorldRadioCountryLock(null)}
                type="button"
              >
                <Icon icon={LockIcon} size={11} />
                <span>
                  {t(m.countryLockActive, { country: radio.countryLock })}
                </span>
                <Icon icon={Cancel01Icon} size={10} />
              </button>
            ) : null}
            <button
              aria-pressed={favoritesOnly}
              className="wr-chip"
              data-active={favoritesOnly}
              onClick={() => setFavoritesOnly((prev) => !prev)}
              type="button"
            >
              <Icon icon={FavouriteIcon} size={11} />
              <span>
                {t(m.favoritesMapToggle)} ({radio.favorites.length})
              </span>
            </button>
            <button
              aria-pressed={showByoImport}
              className="wr-chip"
              data-active={showByoImport}
              onClick={() => setShowByoImport((prev) => !prev)}
              type="button"
            >
              <Icon icon={Upload01Icon} size={11} />
              <span>M3U / OPML</span>
            </button>
          </div>

          {showByoImport ? (
            <div className="wr-byo-box">
              {!radio.publicDirectoryEnabled ? (
                <p className="wr-mono-meta" style={{ margin: 0 }}>
                  {t(m.byoImportDisabledDirectoryNotice)}
                </p>
              ) : null}
              <textarea
                aria-label={t(m.byoImportHeading)}
                className="wr-byo-textarea"
                onChange={(event) => setByoText(event.target.value)}
                placeholder={t(m.byoImportPlaceholder)}
                value={byoText}
              />
              <div className="wr-popover-row">
                <span className="wr-mono-meta">{byoNotice ?? ""}</span>
                <button
                  className="wr-chip"
                  data-active="true"
                  onClick={handleByoSubmit}
                  type="button"
                >
                  {t(m.byoImportAction)}
                </button>
              </div>
            </div>
          ) : null}

          <div className="wr-popover-divider" />

          {/* Bot FM Earcon & DJ Whisper Quick Toggles */}
          <div className="wr-chip-row">
            <button
              aria-pressed={botFm.earconsEnabled}
              className="wr-chip"
              data-active={botFm.earconsEnabled}
              onClick={() => setBotFmEarconsEnabled(!botFm.earconsEnabled)}
              type="button"
            >
              <Icon icon={AudioWave01Icon} size={11} />
              <span>{t(m.botFmEarconsToggle)}</span>
            </button>
            <button
              aria-pressed={botFm.djMode !== "off"}
              className="wr-chip"
              data-active={botFm.djMode !== "off"}
              onClick={() =>
                setBotFmDjMode(
                  botFm.djMode === "off" ? "milestones_only" : "off",
                )
              }
              type="button"
            >
              <Icon icon={HeadphonesIcon} size={11} />
              <span>{t(m.botFmWhisperToggle)}</span>
            </button>
          </div>
        </div>

        {/* Footer */}
        <footer className="wr-popover-footer">
          <Link
            className="wr-popover-stage-btn"
            onClick={() => setWorldRadioPopoverOpen(false)}
            to={breakStageHref}
          >
            <Icon icon={Globe02Icon} size={14} />
            <span>{t(m.openBreakStage)}</span>
            <Icon icon={ArrowUpRight01Icon} size={13} />
          </Link>
          <div className="wr-popover-foot-links">
            <Link
              onClick={() => setWorldRadioPopoverOpen(false)}
              style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              to={networkHref}
            >
              <Icon icon={Activity01Icon} size={11} />
              <span>
                {radio.sourceMode === "world-radio" && station
                  ? t(m.telemetryStream, {
                      kbps: radio.streamBitrateKbps ?? station.bitrate,
                    })
                  : t(m.telemetryLocal)}
              </span>
            </Link>
            {radio.publicDirectoryEnabled ? (
              <span>{t(m.directoryAttribution)}</span>
            ) : null}
          </div>
        </footer>
      </section>
    </>
  );
}
