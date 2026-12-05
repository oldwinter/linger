/**
 * Prompt sizing tier for the Runtime's placed model context window:
 * - "minimal": up to 64K tokens (covers 16K-64K local models on 24 GB Apple Silicon),
 *   preserving identity, delivery, and strict rules with compact skill/memory budgets
 * - "compact": up to 128K tokens, condensing prose while keeping detail
 * - "full": above 128K tokens or unknown context window (cloud frontier models)
 */
export type InstructionTier = "full" | "compact" | "minimal";

// Must stay equal to piMinimalSkillsMaxContextWindow in
// apps/computer/local-daemon/internal/provider/native/pi_skills.go so the 64K
// minimal prompt tier and minimal Pi skill index switch at the same window.
export const MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 64 * 1024;
export const COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW = 128 * 1024;

export function instructionTierForContextWindow(
  contextWindow: number | undefined,
): InstructionTier {
  if (contextWindow === undefined) return "full";
  if (contextWindow <= MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW) {
    return "minimal";
  }
  if (contextWindow <= COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW) {
    return "compact";
  }
  return "full";
}
