import {
  ArrowRight01Icon,
  Cancel01Icon,
  HeadphonesIcon,
  PauseIcon,
  PlayIcon,
  VolumeHighIcon,
  VolumeMute01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef } from "react";
import { Link, useLocation } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useExperimentalFeature } from "@/features/labs/experimental-features-context";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { botFmMessages as m } from "./bot-fm.messages";
import {
  dismissBotFmBar,
  resetBotFmSession,
  resumeSuspendedBotFm,
  toggleBotFm,
  toggleBotFmMute,
  useBotFmState,
} from "./store";
import { useBotFmEvents } from "./use-bot-fm-events";

export interface BotFmMiniBarProps {
  readonly tenantId: string;
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly needsYouCount?: number;
}

const EMPTY_ROOMS: readonly TeamHubRoomListItem[] = [];

/**
 * Lightweight cross-Room persistent Bot FM mini audio bar mounted in the
 * authenticated Room shell. Keeps audio running smoothly while navigating
 * between Rooms and dynamically imports Web Audio synthesis only on Play.
 */
export function BotFmMiniBar(props: BotFmMiniBarProps) {
  const enabled = useExperimentalFeature("voice-companion-bot-fm");
  useEffect(() => {
    if (!enabled) {
      resetBotFmSession();
    }
  }, [enabled]);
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
  const botFm = useBotFmState();
  const prevTenantIdRef = useRef(tenantId);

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

  useBotFmEvents({
    tenantId,
    rooms,
    needsYouCount,
  });

  const shouldShowBar =
    botFm.enabled ||
    botFm.audioStatus === "suspended" ||
    (botFm.hasActiveSession && !botFm.barDismissed);
  if (!shouldShowBar) {
    return null;
  }

  const briefingBasePath = `/t/${encodeURIComponent(tenantId)}/briefing`;
  const briefingHref = `${briefingBasePath}?tab=bot-fm`;
  const normalizedPathname = location.pathname.replace(/\/+$/u, "");
  const isOnBriefingPage =
    normalizedPathname === briefingBasePath ||
    normalizedPathname === `/t/${tenantId}/briefing`;

  const statusText =
    botFm.audioStatus === "suspended"
      ? t(m.statusSuspended)
      : botFm.audioStatus === "unsupported"
        ? t(m.statusUnsupported)
        : botFm.djSpeaking && botFm.lastDjDropText
          ? `${t(m.statusDjSpeaking)} · ${botFm.lastDjDropText}`
          : botFm.muted && botFm.enabled
            ? t(m.statusMuted)
            : botFm.enabled
              ? (botFm.lastEvent?.label ?? t(m.statusOnAir))
              : botFm.hasActiveSession
                ? t(m.statusPaused)
                : t(m.statusOff);

  return (
    <section
      aria-label={t(m.miniBarLabel)}
      className="flex min-h-11 shrink-0 items-center gap-1.5 border-t border-app-border bg-app-surface px-2.5 py-1 text-xs text-app-ink transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) motion-reduce:transition-none"
      data-bot-fm-status={botFm.audioStatus}
      data-testid="bot-fm-mini-bar"
    >
      <button
        aria-label={botFm.enabled ? t(m.pauseButton) : t(m.playButton)}
        className="group flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        data-voice-risk="confirm"
        onClick={() => {
          void toggleBotFm();
        }}
        type="button"
      >
        <span
          aria-hidden="true"
          className="flex size-8 items-center justify-center rounded-full bg-app-action text-app-action-foreground transition-colors duration-(--app-micro-duration) ease-(--app-ease-spring) group-hover:bg-app-action-hover motion-reduce:transition-none"
        >
          <Icon
            className={botFm.enabled ? undefined : "translate-x-px"}
            icon={botFm.enabled ? PauseIcon : PlayIcon}
            size={14}
          />
        </span>
      </button>

      <button
        aria-label={botFm.muted ? t(m.unmuteButton) : t(m.muteButton)}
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

      <div className="flex min-w-0 flex-1 items-center gap-2">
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
          <span className="min-w-0 truncate text-app-muted">{statusText}</span>
        )}
      </div>

      {!isOnBriefingPage ? (
        <Link
          className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-app-muted transition-colors duration-(--app-micro-duration) hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none md:min-h-8"
          to={briefingHref}
        >
          <span>{t(m.openFullView)}</span>
          <Icon icon={ArrowRight01Icon} size={12} />
        </Link>
      ) : null}

      {!botFm.enabled ? (
        <button
          aria-label={t(m.hideBarButton)}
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
