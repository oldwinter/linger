export {
  assertLoopbackForgeUrl,
  assertSafeLocalForgePath,
  PayloadTooLargeError,
  validateForgeIdentifier,
  validateLocalForgePath,
  type DatasetFormat,
  type LoraBackendKind,
  type PowerSourceState,
  type ThermalState,
  type ValidateForgeIdentifierOptions,
} from "./types.js";

export {
  buildPersonalDataset,
  scrubSensitiveText,
  type BattlePairSource,
  type BuildDatasetOptions,
  type BuiltDatasetResult,
  type DatasetManifest,
  type DatasetRecord,
  type DatasetSourceCounts,
  type DpoRecord,
  type MyRulesCorrectionSource,
  type PersonalDatasetSources,
  type PocketNoteSource,
  type ScrubCategory,
  type ScrubCounts,
  type ScrubResult,
  type SftChatMessage,
  type SftRecord,
  type WikiExcerptSource,
} from "./dataset-builder.js";

export {
  createHostMemoryProbe,
  DEFAULT_HOST_MEMORY_CACHE_TTL_MS,
  DEFAULT_VM_STAT_TIMEOUT_MS,
  parseDarwinVmStatAvailableBytes,
  parseLinuxMeminfoAvailableBytes,
  readAvailableHostMemoryBytes,
  type HostMemoryProbe,
  type HostMemoryProbeOptions,
} from "./host-memory.js";

export {
  createHostTelemetryProbe,
  DEFAULT_HOST_TELEMETRY_CACHE_TTL_MS,
  DEFAULT_TELEMETRY_COMMAND_TIMEOUT_MS,
  parseDarwinIdleSeconds,
  parseDarwinPowerSource,
  parseDarwinThermalState,
  parseLinuxPowerOnline,
  type HostTelemetryProbe,
  type HostTelemetryProbeOptions,
  type ParsedPowerSource,
} from "./host-telemetry.js";

export {
  DEFAULT_IDLE_GATE_POLICY,
  DEFAULT_MIN_FREE_MEMORY_BYTES,
  evaluateIdleGate,
  IdleGateMonitor,
  type HostTelemetrySnapshot,
  type IdleGateCheck,
  type IdleGateCheckId,
  type IdleGateEvaluation,
  type IdleGateMonitorOptions,
  type IdleGatePolicy,
  type TelemetryProvider,
} from "./idle-gate.js";

export {
  LoraAdapterRegistry,
  type AdapterDatasetProvenance,
  type AdapterRegistryOptions,
  type AdapterVersionStatus,
  type LoraAdapterVersion,
  type RegisterAdapterInput,
} from "./adapter-registry.js";

export {
  buildSanitizedChildEnv,
  buildTrainingCommandSpec,
  createNodeProcessRunner,
  LoraTrainer,
  LoraTrainerBusyError,
  parseTrainingProgressLine,
  type LocalProcessRunner,
  type LoraTrainerOptions,
  type LoraTrainingHyperparameters,
  type LoraTrainingJobConfig,
  type LoraTrainingJobResult,
  type NodeProcessRunnerOptions,
  type ProcessRunCallbacks,
  type ProcessRunResult,
  type TrainingJobStatus,
  type TrainingProgressSnapshot,
  type ValidatedCommandSpec,
} from "./trainer.js";

export {
  BaseVsLoraSandbox,
  summarizeSandboxRun,
  type BaseVsLoraSandboxOptions,
  type RunSandboxEvaluationInput,
  type SandboxComparisonVote,
  type SandboxEvaluationRun,
  type SandboxInferenceRequest,
  type SandboxInferenceResponse,
  type SandboxModelCaller,
  type SandboxPromptItem,
  type SandboxRecommendation,
  type SandboxSummaryMetrics,
} from "./sandbox.js";

export { createLoraForgeApp, type LoraForgeRouteServices } from "./routes.js";
export {
  discoverLocalOmlxBaseModelPath,
  validateTrainingBaseModelPath,
  type DiscoveredBaseModelPath,
  type OmlxModelDescriptorInfo,
  type ResolveBaseModelPathOptions,
} from "./omlx-model-discovery.js";
