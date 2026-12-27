import {
  ArrowRight01Icon,
  Cancel01Icon,
  HeadphonesIcon,
  PauseIcon,
  PlayIcon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useEffect, useRef } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { useLiveAtmosphere } from "@/app/live-atmosphere";
import { Icon } from "@/components/ui/icon";
import { useExperimentalFeaturesControl } from "@/features/labs/use-labs";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { radioControls } from "@/features/world-radio/world-radio-controls.messages";
import { useT } from "@/i18n/use-translation";

import { botFmMessages as m } from "./bot-fm.messages";
import {
  dismissBotFmBar,
  isWorldRadioPlaybackActive,
  resetBotFmSession,
  resumeSuspendedBotFm,
  toggleBotFm,
  toggleBotFmMute,
  useBotFmState,
} from "./store";
import { useBotFmEvents } from "./use-bot-fm-events";

const LazyWorldRadioMiniBarEnhancement = lazy(() =>
  import("@/features/world-radio/world-radio-mini-bar-strip").then((mod) => ({
    default: mod.WorldRadioMiniBarEnhancement,
  })),
);

export interface BotFmMiniBarProps {
  readonly tenantId: string;
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly needsYouCount?: number;
}

const EMPTY_ROOMS: readonly TeamHubRoomListItem[] = [];

function isOnBotFmDedicatedRoute(pathname: string, tenantId: string): boolean {
  const normalized = pathname.replace(/\/+$/u, "");
  const encodedTenant = encodeURIComponent(tenantId);
  return (
    normalized === `/t/${encodedTenant}/radio` ||
    normalized === `/t/${tenantId}/radio` ||
    normalized === `/t/${encodedTenant}/briefing` ||
    normalized === `/t/${tenantId}/briefing`
  );
}

/**
 * Lightweight cross-Room persistent Bot FM & World Radio mini audio bar mounted
 * in the authenticated Room shell. Keeps audio running smoothly while navigating
 * between Rooms and dynamically imports Web Audio / World Radio chunks only on use.
 */
export function BotFmMiniBar(props: BotFmMiniBarProps) {
  const labs = useExperimentalFeaturesControl();
  const location = useLocation();
  const enabled = labs.isEffectiveEnabled("voice-companion-bot-fm");
  const onDedicatedRoute = isOnBotFmDedicatedRoute(
    location.pathname,
    props.tenantId,
  );
  const prevTenantIdRef = useRef(props.tenantId);
  useEffect(() => {
    if (prevTenantIdRef.current !== props.tenantId) {
      prevTenantIdRef.current = props.tenantId;
      resetBotFmSession();
      return;
    }
    if (!enabled && !onDedicatedRoute) {
      resetBotFmSession();
    }
  }, [enabled, onDedicatedRoute, props.tenantId]);
  if (!enabled) return null;
  return <BotFmMiniBarActive {...props} />;
}

function BotFmMiniBarActive({
  needsYouCount = 0,
  rooms = EMPTY_ROOMS,
  tenantId,
}: BotFmMiniBarProps) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const botFm = useBotFmState();
  const atmosphere = useLiveAtmosphere();
  const labs = useExperimentalFeaturesControl();
  const prevTenantIdRef = useRef(tenantId);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Lazily register World Radio Desktop IPC (shortcuts, tray submenu, power pause)
  // whenever Labs `voice-companion-bot-fm` is enabled, with 0 B initial-entry cost.
  useEffect(() => {
    let cancelled = false;
    void import("@/features/world-radio/store").then((mod) => {
      if (cancelled) return;
      mod.initWorldRadioSession({
        accountId: labs.accountId,
        labEnabled: true,
        onOpenStageCommand: (breakMinutes) => {
          if (cancelled) return;
          const suffix = breakMinutes ? `?break=${breakMinutes}` : "";
          void navigate(`/t/${encodeURIComponent(tenantId)}/radio${suffix}`);
        },
      });
    });
    return () => {
      cancelled = true;
    };
  }, [labs.accountId, navigate, tenantId]);

  // Stop audio and clear session notices when switching tenants or leaving the
  // authenticated Room shell (logout, 401 redirect, or unmount).
  useEffect(() => {
    if (prevTenantIdRef.current !== tenantId) {
      prevTenantIdRef.current = tenantId;
      resetBotFmSession();
    }
  }, [tenantId]);

  useEffect(() => {
    return () => {
      resetBotFmSession();
    };
  }, []);

  // Wake World Radio lazily on Cmd+K quick commands even before the bar is shown.
  useEffect(() => {
    let cancelled = false;
    const onToggle = () => {
      void import("@/features/world-radio/store").then((mod) => {
        if (cancelled) return;
        void mod.toggleWorldRadioPlayback();
      });
    };
    const onRoam = () => {
      void import("@/features/world-radio/store").then((mod) => {
        if (cancelled) return;
        void mod.roamNextWorldRadioStation({ playStatic: true });
      });
    };
    window.addEventListener("linger:world-radio-toggle", onToggle);
    window.addEventListener("linger:world-radio-roam", onRoam);
    return () => {
      cancelled = true;
      window.removeEventListener("linger:world-radio-toggle", onToggle);
      window.removeEventListener("linger:world-radio-roam", onRoam);
    };
  }, []);

  useBotFmEvents({
    tenantId,
    rooms,
    needsYouCount,
  });

  const normalizedPathname = location.pathname.replace(/\/+$/u, "");
  const isOnRadioStage =
    normalizedPathname === `/t/${encodeURIComponent(tenantId)}/radio` ||
    normalizedPathname === `/t/${tenantId}/radio`;

  const worldRadioActive =
    botFm.worldRadioActive || isWorldRadioPlaybackActive();
  const worldRadioSession =
    worldRadioActive || (botFm.worldRadioHasSession && !botFm.barDismissed);
  const shouldShowBar =
    botFm.enabled ||
    worldRadioSession ||
    botFm.audioStatus === "suspended" ||
    (botFm.hasActiveSession && !botFm.barDismissed);
  if (!shouldShowBar || isOnRadioStage) {
    return null;
  }

  const briefingBasePath = `/t/${encodeURIComponent(tenantId)}/briefing`;
  const isOnBriefingPage =
    normalizedPathname === briefingBasePath ||
    normalizedPathname === `/t/${tenantId}/briefing`;

  const isPlayingAny = botFm.enabled || worldRadioActive;
  const isPureWorldRadioBar =
    worldRadioSession && !botFm.enabled && !botFm.hasActiveSession;

  const radioBar = worldRadioActive || isPureWorldRadioBar;
  const controls = radioBar ? radioControls : m;
  const fullViewHref = radioBar
    ? `/t/${encodeURIComponent(tenantId)}/radio`
    : `${briefingBasePath}?tab=bot-fm`;

  const statusText =
    botFm.audioStatus === "suspended"
      ? t(m.statusSuspended)
      : botFm.audioStatus === "unsupported"
        ? t(m.statusUnsupported)
        : botFm.djSpeaking && botFm.lastDjDropText
          ? `${t(m.statusDjSpeaking)} · ${botFm.lastDjDropText}`
          : botFm.muted && isPlayingAny
            ? t(m.statusMuted)
            : isPlayingAny
              ? (botFm.lastEvent?.label ?? t(m.statusOnAir))
              : botFm.hasActiveSession
                ? t(m.statusPaused)
                : t(m.statusOff);

  const handlePrimaryPlayPause = () => {
    if (radioBar) {
      void import("@/features/world-radio/store").then((mod) => {
        if (!mountedRef.current) return;
        void mod.toggleWorldRadioPlayback();
      });
      return;
    }
    void toggleBotFm();
  };

  return (
    <section
      aria-label={t(controls.miniBarLabel)}
      className="flex min-h-11 w-full min-w-0 max-w-full shrink-0 items-center gap-1 overflow-hidden border-t border-app-border bg-app-surface px-2 py-1 text-xs text-app-ink transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) motion-reduce:transition-none sm:gap-1.5 sm:px-2.5"
      data-atmosphere-phase={
        atmosphere.effectiveEnabled ? atmosphere.phase : undefined
      }
      data-bot-fm-status={
        worldRadioActive
          ? "playing"
          : isPureWorldRadioBar
            ? "paused"
            : botFm.audioStatus
      }
      data-testid="bot-fm-mini-bar"
      style={
        atmosphere.effectiveEnabled
          ? {
              borderTopColor: "var(--app-atmosphere-rim)",
              backgroundImage:
                "linear-gradient(90deg, var(--app-atmosphere-rim) 0%, transparent 45%)",
            }
          : undefined
      }
    >
      <button
        aria-label={
          isPlayingAny
            ? t(radioBar ? radioControls.pauseStation : m.pauseButton)
            : t(radioBar ? radioControls.playStation : m.playButton)
        }
        className="group flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        data-voice-risk="confirm"
        onClick={handlePrimaryPlayPause}
        type="button"
      >
        <span
          aria-hidden="true"
          className="flex size-8 items-center justify-center rounded-full bg-app-action text-app-action-foreground transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) group-hover:bg-app-action-hover motion-reduce:transition-none"
        >
          <Icon
            className={isPlayingAny ? undefined : "translate-x-px"}
            icon={isPlayingAny ? PauseIcon : PlayIcon}
            size={14}
          />
        </span>
      </button>

      <button
        aria-label={
          botFm.muted ? t(controls.unmuteButton) : t(controls.muteButton)
        }
        aria-pressed={botFm.muted}
        className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-app-muted transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
        data-voice-risk="confirm"
        onClick={toggleBotFmMute}
        type="button"
      >
        <Icon
          icon={botFm.muted ? VolumeMute01Icon : VolumeHighIcon}
          size={15}
        />
      </button>

      {radioBar ? (
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden sm:gap-1.5">
          <Suspense fallback={null}>
            <LazyWorldRadioMiniBarEnhancement
              accountId={labs.accountId}
              hideStageLink
              tenantId={tenantId}
            />
          </Suspense>
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden sm:gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-app-ink">
            <Icon icon={HeadphonesIcon} size={13} />
            <span>{t(m.brandTitle)}</span>
          </span>
          {botFm.audioStatus === "suspended" ? (
            <button
              className="inline-flex min-h-8 cursor-pointer items-center rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1 text-xs font-medium text-(--app-status-warning-text) transition-colors duration-(--app-micro-duration) hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
              data-voice-risk="confirm"
              onClick={() => {
                void resumeSuspendedBotFm();
              }}
              type="button"
            >
              {t(m.tapToEnableAudio)}
            </button>
          ) : (
            <span className="min-w-0 truncate text-app-muted">
              {statusText}
            </span>
          )}
          {!isOnRadioStage ? (
            <Suspense fallback={null}>
              <LazyWorldRadioMiniBarEnhancement
                accountId={labs.accountId}
                tenantId={tenantId}
              />
            </Suspense>
          ) : null}
        </div>
      )}

      {(!isOnRadioStage && radioBar) || (!radioBar && !isOnBriefingPage) ? (
        <Link
          aria-label={t(m.openFullView)}
          className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-app-muted transition-colors duration-(--app-micro-duration) hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none sm:px-2 md:min-h-8"
          title={t(m.openFullView)}
          to={fullViewHref}
        >
          <span className="hidden sm:inline">{t(m.openFullView)}</span>
          <Icon icon={ArrowRight01Icon} size={12} />
        </Link>
      ) : null}

      {!isPlayingAny ? (
        <button
          aria-label={t(controls.hideBarButton)}
          className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-app-muted transition-colors duration-(--app-micro-duration) hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
          data-voice-close="true"
          onClick={dismissBotFmBar}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      ) : null}
    </section>
  );
}
