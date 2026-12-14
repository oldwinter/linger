import { sha256Hex } from "@linger/service-kit/node";
import { InvalidMemoryOutputError } from "./sections.js";

// Minimum interval between manual `teamhub memory tidy` calls for the same Agent.
const MANUAL_TIDY_COOLDOWN_MS = 60_000;

export type MemoryTidyStatus =
  | "started"
  | "already_running"
  | "rate_limited"
  | "noop";

export interface MemoryTidyResult {
  readonly status: MemoryTidyStatus;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

/**
 * Enforces single-flight deduplication and per-Agent cooldown for manual
 * `teamhub memory tidy` invocations.
 */
export class MemoryTidyGate {
  readonly #lastManualTidyAt = new Map<string, number>();

  evaluate(params: {
    readonly agentId: string;
    readonly aborted: boolean;
    readonly running: boolean;
    readonly now: number;
    readonly onStart: (trimmedAgentId: string) => void;
  }): MemoryTidyResult {
    const trimmed = params.agentId.trim();
    if (!trimmed) {
      return { status: "noop", message: "Agent ID is empty" };
    }
    if (params.aborted) {
      return {
        status: "noop",
        message: "Agent memory maintenance is shutting down",
      };
    }
    if (params.running) {
      return {
        status: "already_running",
        message: "Memory consolidation is already running for this Agent",
      };
    }
    const lastManual = this.#lastManualTidyAt.get(trimmed);
    if (
      lastManual !== undefined &&
      params.now - lastManual < MANUAL_TIDY_COOLDOWN_MS
    ) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((MANUAL_TIDY_COOLDOWN_MS - (params.now - lastManual)) / 1000),
      );
      return {
        status: "rate_limited",
        message: "Memory tidy was triggered recently; retry after cooldown",
        retryAfterSeconds,
      };
    }
    this.#lastManualTidyAt.set(trimmed, params.now);
    params.onStart(trimmed);
    return {
      status: "started",
      message: "Memory consolidation pass started",
    };
  }
}

export function memoryTargetKey(
  computerId: string,
  runtime: string,
  model: string,
): string {
  const encoded = JSON.stringify([computerId, runtime, model]);
  if (Buffer.byteLength(encoded, "utf8") <= 512) return encoded;
  return sha256Hex(encoded);
}

export function outputText(
  value: Record<string, unknown>,
  field: string,
  limit: number,
): string {
  const text = value[field];
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > limit)
    throw new InvalidMemoryOutputError(`Invalid memory output: ${field}`);
  return text;
}
