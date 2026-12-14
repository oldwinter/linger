export {
  createMemoryClient,
  type MemoryClient,
  type MemoryDocument,
} from "./client.js";
export {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
  type MemoryTidyResult,
  type MemoryTidyStatus,
} from "./coordinator.js";
export {
  memoryInstructions,
  memoryOutputSchema,
  renderAgentMemoryNote,
} from "./prompts.js";
export {
  createMemoryProjection,
  type AgentMemoryProjection,
} from "./projection.js";
export {
  AGENT_MEMORY_FEATURE_ID,
  createAgentMemoryFeature,
  type AgentMemoryFeatureDeps,
  type AgentMemoryFileStore,
} from "./feature.js";
export {
  applyExplicitForget,
  MemoryTurnGuard,
  nextFenceState,
  normalizeMemoryLine,
  reconcileSilentMemoryDeletions,
  type ExplicitForgetOptions,
  type ExplicitForgetResult,
  type RestoredMemoryEntry,
  type ScopedForgottenLine,
  type SilentDeleteEvent,
  type SilentDeleteReconcileResult,
} from "./guardrail.js";
export {
  createAgentMemoryServices,
  type AgentMemoryMaintenance,
  type AgentMemoryServices,
  type AgentMemoryServicesOptions,
} from "./services.js";
export {
  activeRetiredEntries,
  annotateMemoryLines,
  ANTI_RESURRECTION_WINDOW_MS,
  applyMemoryLineOps,
  canonicalSimilarityText,
  countEphemeralStatusMarkers,
  evidenceGroundingScore,
  filterResurrectedMemoryLines,
  GROUNDING_EVIDENCE_THRESHOLD,
  isEphemeralStatusLine,
  makeRetiredMemoryEntry,
  MAX_OPS_MERGE_RETIRE_RATIO,
  MAX_SALVAGED_LINES_PER_PASS,
  memoryLineFingerprint,
  memoryLineShortHash,
  memoryLineSimilarity,
  RETIRED_SIMILARITY_THRESHOLD,
  salvageEphemeralStatusLines,
  type AnnotatedMemoryDocument,
  type AnnotatedMemoryLine,
  type AntiResurrectionResult,
  type ApplyMemoryLineOpsResult,
  type BlockedResurrection,
  type MemoryLineOp,
  type RetiredMemoryEntry,
  type SalvagedStatusLine,
  type Stage0SalvageResult,
} from "./tidyup.js";
