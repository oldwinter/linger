// Numeric normalization helpers for desktop tray counters, privacy metrics,
// timestamps, and icon animation frames.

export function sanitizeNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const floored = Math.floor(value);
  return Number.isSafeInteger(floored) ? floored : Number.MAX_SAFE_INTEGER;
}

export function sanitizeNonNegativeNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

export function addNonNegativeBytes(total: number, delta: unknown): number {
  const base = sanitizeNonNegativeNumber(total);
  const inc = sanitizeNonNegativeNumber(delta);
  const sum = base + inc;
  return Number.isFinite(sum) ? sum : Number.MAX_SAFE_INTEGER;
}

export function sanitizeFiniteTimestamp(
  value: unknown,
  fallback: number = Date.now(),
): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return Number.isFinite(fallback) ? fallback : Date.now();
}

export function sanitizeFrameIndex(frame: unknown, frameCount: number): number {
  if (!Number.isInteger(frameCount) || frameCount <= 0) {
    return 0;
  }
  return sanitizeNonNegativeInt(frame) % frameCount;
}
