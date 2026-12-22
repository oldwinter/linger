import {
  ArrowUp01Icon,
  PauseIcon,
  PlayIcon,
  StopIcon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { Link, useInRouterContext } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { readAloudMessages as m } from "./read-aloud.messages";
import {
  formatReadAloudRate,
  nextReadAloudRate,
} from "./read-aloud-preference";
import {
  setReadAloudRate,
  stopReadAloud,
  togglePauseReadAloud,
  type ReadAloudSessionSnapshot,
} from "./read-aloud-store";

export interface ReadAloudBarProps {
  readonly className?: string;
  readonly onJumpToMessage?: () => void;
  readonly session: ReadAloudSessionSnapshot;
  readonly variant: "dock" | "inline";
}

/**
 * Calm, compact Raycast / Town playback control bar shown only while an
 * Assistant reply is actively being read aloud. Strictly zero idle footprint,
 * zero pulsing glow or waveform jitter, and zero engineering jargon.
 */
export function ReadAloudBar({
  className,
  onJumpToMessage,
  session,
  variant,
}: ReadAloudBarProps) {
  const t = useT();
  const inRouter = useInRouterContext();

  if (session.status === "idle") {
    return null;
  }

  const isPaused = session.status === "paused";
  const isLoading = session.status === "loading";
  const formattedRate = formatReadAloudRate(session.rate);
  const voiceSettingsHref = session.tenantId
    ? `/t/${encodeURIComponent(session.tenantId)}/settings/voice`
    : undefined;

  const sourceLabel =
    session.engine === "local"
      ? t(m.sourceLocalVoice)
      : session.engine === "system"
        ? t(m.sourceSystemVoice)
        : t(m.preparingLabel);

  const showFallbackHint =
    session.engine === "system" &&
    session.fallbackFromLocal &&
    Boolean(voiceSettingsHref);

  const handleCycleSpeed = () => {
    setReadAloudRate(nextReadAloudRate(session.rate));
  };

  return (
    <div
      aria-label={t(m.controlsRegionAria)}
      className={cn(
        "flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-app-border bg-app-surface px-2.5 py-1.5 text-xs text-app-ink",
        variant === "inline"
          ? "mt-1.5 w-fit shadow-[var(--town-shadow-outline)]"
          : "mx-auto w-full max-w-[min(100%,var(--room-readable-width,48rem))] shadow-[var(--town-shadow-sm)]",
        className,
      )}
      data-engine={session.engine ?? "pending"}
      data-status={session.status}
      data-testid={variant === "inline" ? "read-aloud-bar" : "read-aloud-dock"}
      data-variant={variant}
      role="region"
    >
      <div className="flex shrink-0 items-center gap-1">
        <button
          aria-label={isPaused ? t(m.resumeAction) : t(m.pauseAction)}
          aria-pressed={isPaused}
          className="inline-flex size-7 items-center justify-center rounded-lg text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus disabled:opacity-50"
          data-testid="read-aloud-pause-button"
          onClick={togglePauseReadAloud}
          title={isPaused ? t(m.resumeAction) : t(m.pauseAction)}
          type="button"
        >
          <Icon
            aria-hidden="true"
            icon={isPaused ? PlayIcon : PauseIcon}
            size={14}
          />
        </button>

        <button
          aria-label={t(m.stopAction)}
          className="inline-flex size-7 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-focus"
          data-testid="read-aloud-stop-button"
          onClick={stopReadAloud}
          title={t(m.stopAction)}
          type="button"
        >
          <Icon aria-hidden="true" icon={StopIcon} size={14} />
        </button>

        <button
          aria-label={t(m.speedButtonAria, { rate: formattedRate })}
          className="inline-flex h-7 min-w-[2.75rem] items-center justify-center rounded-lg border border-app-border bg-app-surface-soft px-2 font-medium tabular-nums text-[11px] leading-none text-app-ink transition-colors hover:border-app-border-strong hover:bg-app-hover focus-visible:outline-2 focus-visible:outline-app-focus"
          data-testid="read-aloud-speed-button"
          onClick={handleCycleSpeed}
          title={t(m.speedButtonTitle, { rate: formattedRate })}
          type="button"
        >
          {formattedRate}
        </button>
      </div>

      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-4 text-app-muted">
        <span
          className="inline-flex shrink-0 items-center gap-1 text-app-ink/90"
          data-testid="read-aloud-source-label"
        >
          <Icon
            aria-hidden="true"
            className="shrink-0 text-app-muted"
            icon={VolumeHighIcon}
            size={13}
          />
          <span>{sourceLabel}</span>
        </span>

        {isLoading && session.engine !== null ? (
          <span
            className="shrink-0 text-app-subtle"
            data-testid="read-aloud-status-text"
          >
            {t(m.preparingLabel)}
          </span>
        ) : null}

        {isPaused ? (
          <span
            className="shrink-0 text-app-subtle"
            data-testid="read-aloud-status-text"
          >
            {t(m.pausedLabel)}
          </span>
        ) : null}

        {variant === "dock" && session.previewText ? (
          <span className="min-w-0 flex-1 truncate text-app-subtle">
            {session.previewText}
          </span>
        ) : null}

        {showFallbackHint && voiceSettingsHref ? (
          <span
            className="inline-flex min-w-0 items-center gap-1.5 text-[11px] text-app-subtle"
            data-testid="read-aloud-fallback-hint"
          >
            <span aria-hidden="true" className="select-none opacity-45">
              ·
            </span>
            {inRouter ? (
              <Link
                className="underline decoration-app-border-strong underline-offset-2 transition-colors hover:text-app-ink focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-app-focus"
                data-testid="read-aloud-voice-settings-link"
                to={voiceSettingsHref}
              >
                {t(m.configureLocalVoiceLink)}
              </Link>
            ) : (
              <a
                className="underline decoration-app-border-strong underline-offset-2 transition-colors hover:text-app-ink focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-app-focus"
                data-testid="read-aloud-voice-settings-link"
                href={voiceSettingsHref}
              >
                {t(m.configureLocalVoiceLink)}
              </a>
            )}
          </span>
        ) : null}
      </div>

      {variant === "dock" && onJumpToMessage ? (
        <button
          aria-label={t(m.jumpToMessageAction)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-2 focus-visible:outline-app-focus"
          data-testid="read-aloud-jump-button"
          onClick={onJumpToMessage}
          title={t(m.jumpToMessageAction)}
          type="button"
        >
          <Icon aria-hidden="true" icon={ArrowUp01Icon} size={14} />
        </button>
      ) : null}
    </div>
  );
}
