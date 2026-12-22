function formatWholeSeconds(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const paddedSeconds = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`;
  }
  return `${minutes}:${paddedSeconds}`;
}

/**
 * Formats a positive video duration (`0:18`, `1:04:09`). Returns `null` when
 * the value is non-finite, zero, or negative so unknown metadata stays silent.
 */
export function formatVideoDuration(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const wholeSeconds = Math.max(1, Math.floor(seconds));
  return formatWholeSeconds(wholeSeconds);
}

/**
 * Formats a playback or scrub position (`0:00`, `0:18`, `1:04:09`), clamping
 * invalid or negative inputs safely to `0:00`.
 */
export function formatVideoTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0:00";
  }
  return formatWholeSeconds(Math.floor(seconds));
}

/**
 * Maps a horizontal pointer position inside a scrubber bar into a clamped
 * `[0, 1]` ratio.
 */
export function computeScrubProgress(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
): number {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(rectLeft) ||
    !Number.isFinite(rectWidth) ||
    rectWidth <= 0
  ) {
    return 0;
  }
  const raw = (clientX - rectLeft) / rectWidth;
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  return raw;
}

/**
 * Converts a normalized scrub ratio `[0, 1]` and valid duration into a clamped
 * seek timestamp in seconds.
 */
export function computeScrubTimeSec(
  ratio: number,
  durationSec: number,
): number {
  if (
    !Number.isFinite(ratio) ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return 0;
  }
  const clamped = Math.min(1, Math.max(0, ratio));
  return clamped * durationSec;
}

/**
 * Computes a clamped `[0, 1]` playback progress ratio for rendering the scrub
 * progress fill.
 */
export function computePlaybackProgressRatio(
  currentTimeSec: number,
  durationSec: number | null,
): number {
  if (
    durationSec === null ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0 ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec <= 0
  ) {
    return 0;
  }
  return Math.min(1, Math.max(0, currentTimeSec / durationSec));
}
