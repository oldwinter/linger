import type { ConcurrencyRange } from "./adaptive-limit.js";

export const DEFAULT_MODEL_QUEUE_CONCURRENCY = 3;
const DEFAULT_API_MODEL_QUEUE_MAX = 8;
export const DEFAULT_API_MODEL_QUEUE_CONCURRENCY: ConcurrencyRange = {
  initial: 1,
  max: DEFAULT_API_MODEL_QUEUE_MAX,
};
export const PASSTHROUGH_MODEL_QUEUE_CONCURRENCY: ConcurrencyRange = {
  initial: 0,
  max: 0,
  passthrough: true,
};

export function validateModelQueueConcurrency(value: number): number {
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw new TypeError(
      "Model queue concurrency must be a positive safe integer",
    );
  }
  return value;
}

export function parseModelQueueConcurrency(value: string | undefined): number {
  const raw = value?.trim();
  if (!raw) return DEFAULT_MODEL_QUEUE_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError(
      "LINGER_AGENT_MODEL_QUEUE_CONCURRENCY must be a positive safe integer",
    );
  }
  try {
    return validateModelQueueConcurrency(parsed);
  } catch {
    throw new TypeError(
      "LINGER_AGENT_MODEL_QUEUE_CONCURRENCY must be a positive safe integer",
    );
  }
}

export function apiModelQueueConcurrency(initial?: number): ConcurrencyRange {
  if (initial === undefined) return DEFAULT_API_MODEL_QUEUE_CONCURRENCY;
  return {
    initial: validateModelQueueConcurrency(initial),
    max: validateModelQueueConcurrency(initial),
  };
}
