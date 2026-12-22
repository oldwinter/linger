import { VolumeMute01Icon } from "@hugeicons/core-free-icons";
import type {
  FocusEvent,
  KeyboardEvent,
  MouseEvent,
  PointerEvent,
  RefObject,
} from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import type { VideoHoverPreviewPhase } from "./use-video-hover-preview";
import {
  computePlaybackProgressRatio,
  formatVideoDuration,
  formatVideoTimestamp,
} from "./video-hover-preview-format";
import { videoHoverPreviewMessages as m } from "./video-hover-preview.messages";

export interface VideoHoverPreviewOverlayProps {
  readonly activateButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly currentTimeSec: number;
  readonly durationSec: number | null;
  readonly filename: string;
  readonly isScrubbing: boolean;
  readonly onActivateFullPlayback: () => void;
  readonly onScrubBlur?: (event: FocusEvent<HTMLDivElement>) => void;
  readonly onScrubClick: (event: MouseEvent<HTMLDivElement>) => void;
  readonly onScrubKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onScrubKeyUp?: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onScrubPointerEnter?: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onScrubPointerLeave: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onScrubPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  readonly phase: VideoHoverPreviewPhase;
  readonly scrubTrackRef?: RefObject<HTMLDivElement | null>;
}

/**
 * Restrained frosted overlay rendered inside the video frame:
 * - Idle / hover_pending: compact corner duration pill once metadata is known.
 * - Hover preview: silent-preview badge, live elapsed/total pill, click-to-play
 *   handoff surface, and an interactive bottom hairline scrub bar.
 * - Full playback / user paused: hidden so native controls own the surface.
 */
export function VideoHoverPreviewOverlay({
  activateButtonRef,
  currentTimeSec,
  durationSec,
  filename,
  isScrubbing,
  onActivateFullPlayback,
  onScrubBlur,
  onScrubClick,
  onScrubKeyDown,
  onScrubKeyUp,
  onScrubPointerEnter,
  onScrubPointerLeave,
  onScrubPointerMove,
  phase,
  scrubTrackRef,
}: VideoHoverPreviewOverlayProps) {
  const t = useT();

  if (phase === "playing_full" || phase === "user_paused") {
    return null;
  }

  const isPreviewing = phase === "hover_preview";
  const formattedDuration =
    durationSec !== null ? formatVideoDuration(durationSec) : null;
  const formattedCurrent = formatVideoTimestamp(currentTimeSec);
  const progressPercent = (
    computePlaybackProgressRatio(currentTimeSec, durationSec) * 100
  ).toFixed(2);

  if (!isPreviewing && formattedDuration === null) {
    return null;
  }

  return (
    <>
      {isPreviewing ? (
        <button
          aria-label={t(m.playWithSound, { name: filename })}
          className="absolute inset-0 z-10 cursor-pointer bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          data-testid="video-hover-preview-activate"
          onClick={onActivateFullPlayback}
          ref={activateButtonRef}
          type="button"
        />
      ) : null}

      {isPreviewing ? (
        <span
          className="pointer-events-none absolute top-2 left-2 z-20 inline-flex max-w-[calc(50%-0.75rem)] items-center gap-1 truncate rounded-full border border-border/75 bg-popover/85 px-2 py-0.5 text-2xs font-medium text-foreground shadow-sm backdrop-blur-md select-none"
          data-testid="video-hover-preview-badge"
        >
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={VolumeMute01Icon}
            size={12}
          />
          <span className="truncate">{t(m.silentPreview)}</span>
        </span>
      ) : null}

      {formattedDuration !== null ? (
        <span
          aria-label={
            isPreviewing
              ? t(m.timeProgress, {
                  current: formattedCurrent,
                  duration: formattedDuration,
                })
              : t(m.durationAria, { duration: formattedDuration })
          }
          className="pointer-events-none absolute top-2 right-2 z-20 inline-flex max-w-[calc(50%-0.75rem)] items-center truncate rounded-full border border-border/75 bg-popover/85 px-2 py-0.5 text-2xs font-medium tabular-nums text-foreground shadow-sm backdrop-blur-md select-none"
          data-testid="video-hover-preview-duration"
        >
          {isPreviewing
            ? t(m.timeProgress, {
                current: formattedCurrent,
                duration: formattedDuration,
              })
            : formattedDuration}
        </span>
      ) : null}

      {isPreviewing && durationSec !== null && durationSec > 0 ? (
        <div
          aria-label={t(m.scrubPreview, { name: filename })}
          aria-valuemax={Math.max(1, Math.round(durationSec))}
          aria-valuemin={0}
          aria-valuenow={Math.max(0, Math.round(currentTimeSec))}
          aria-valuetext={
            formattedDuration !== null
              ? t(m.timeProgress, {
                  current: formattedCurrent,
                  duration: formattedDuration,
                })
              : formattedCurrent
          }
          className="group/scrub absolute inset-x-0 bottom-0 z-20 flex cursor-ew-resize items-end px-2.5 pt-4 pb-2.5 focus-visible:outline-none"
          data-scrubbing={isScrubbing ? "true" : "false"}
          data-testid="video-hover-preview-scrubber"
          onBlur={onScrubBlur}
          onClick={onScrubClick}
          onKeyDown={onScrubKeyDown}
          onKeyUp={onScrubKeyUp}
          onPointerEnter={onScrubPointerEnter}
          onPointerLeave={onScrubPointerLeave}
          onPointerMove={onScrubPointerMove}
          role="slider"
          tabIndex={0}
        >
          <div className="relative flex w-full items-center rounded-full border border-border/60 bg-popover/80 p-1 shadow-sm backdrop-blur-md group-focus-visible/scrub:ring-2 group-focus-visible/scrub:ring-ring">
            <div
              className="relative h-1 w-full overflow-hidden rounded-full bg-muted transition-[height] duration-150 motion-reduce:transition-none group-hover/scrub:h-1.5 group-data-[scrubbing=true]/scrub:h-1.5"
              data-testid="video-hover-preview-track"
              ref={scrubTrackRef}
            >
              <div
                className="h-full rounded-full bg-primary transition-none"
                data-testid="video-hover-preview-progress-fill"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
