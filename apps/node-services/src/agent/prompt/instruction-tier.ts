import { isManagedLocalOrByokPiModel } from "@linger/service-kit/local-pi-model";

/**
 * Prompt sizing tier for the Runtime's placed model context window:
 * - "minimal": up to 64K tokens (covers 16K-64K local models on 24 GB Apple Silicon),
 *   preserving identity, delivery, core teamhub signatures, and strict rules
 * - "compact": default tier above 64K (including 128K/200K/1M cloud models and
 *   unknown context windows), preserving all core behaviors while using concise
 *   lazy CLI/policy routing stubs for cache-friendly cold starts
 * - "full": explicit escape hatch for verbose inline policy manuals
 */
export type InstructionTier = "full" | "compact" | "minimal";

// Must stay equal to piMinimalSkillsMaxContextWindow in
// apps/computer/local-daemon/internal/provider/native/pi_skills.go so the 64K
// minimal prompt tier and minimal Pi threshold stay aligned across TS and Go.
export const MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 64 * 1024;
export const LOCAL_MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 64 * 1024;
export { isManagedLocalOrByokPiModel as isManagedLocalOrByokModelId };
export const COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 128 * 1024;

/** Default instruction tier for cloud and large-window (>64K) models. */
export const DEFAULT_CLOUD_INSTRUCTION_TIER: InstructionTier = "compact";

export interface InstructionTierOptions {
  readonly modelId?: string | undefined;
  /**
   * Explicit escape hatch for callers or tests that want `"full"` above 128K
   * (or another tier above 64K). Defaults to `DEFAULT_CLOUD_INSTRUCTION_TIER`.
   */
  readonly defaultCloudTier?: InstructionTier;
}

export function instructionTierForContextWindow(
  contextWindow: number | undefined,
  options?: InstructionTierOptions,
): InstructionTier {
  const defaultCloudTier =
    options?.defaultCloudTier ?? DEFAULT_CLOUD_INSTRUCTION_TIER;
  if (
    contextWindow !== undefined &&
    contextWindow > 0 &&
    contextWindow <= MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
  ) {
    return "minimal";
  }
  if (
    defaultCloudTier === "full" &&
    contextWindow !== undefined &&
    contextWindow > 0 &&
    contextWindow <= COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW
  ) {
    return "compact";
  }
  return defaultCloudTier;
}
