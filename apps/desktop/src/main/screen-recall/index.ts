export {
  createAppleVisionOcr,
  type AppleVisionOcrOptions,
  type AppleVisionProcessRunner,
  type NativeOcrRecognizer,
} from "./apple-vision-ocr.js";
export {
  AUTO_LOCAL_MODEL_ID,
  resetLoopbackModelDiscoveryCache,
  resolveLoopbackModelId,
} from "./loopback-model-discovery.js";
export {
  CapturePipeline,
  computePerceptualSignature,
  visualDeltaRatio,
  type CapturePipelineOptions,
  type CaptureTickOutcome,
  type PerceptualSignature,
} from "./capture-pipeline.js";
export {
  computeLumaGridFromBgraBitmap,
  createElectronScreenCapturer,
  isPrivateWindowTitle,
  probeForegroundAppName,
  selectBestCaptureSource,
  type CommandExecutor,
  type DesktopCapturerApi,
  type DesktopCapturerResizedImage,
  type DesktopCapturerSourceLike,
  type DesktopCapturerSourcesOptions,
  type DesktopCapturerThumbnail,
  type ElectronScreenCapturerOptions,
  type ProbeForegroundAppOptions,
  type SelectedCaptureSource,
} from "./electron-capturer.js";
export {
  ScreenRecallModule,
  type ScreenRecallModuleOptions,
} from "./module.js";
export {
  BUILTIN_PRIVACY_CATEGORIES,
  evaluatePrivacyGuard,
  type PrivacyGuardInput,
} from "./privacy-exclusions.js";
export {
  RecallStore,
  type RecallStoreOptions,
  type ScreenRecallConfigPatch,
} from "./recall-store.js";
export {
  assertLoopbackOnlyUrl,
  createDefaultScreenRecallConfig,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  DEFAULT_SCREEN_RECALL_CONFIG,
  EMPTY_RECALL_STATS,
  LocalOnlySecurityError,
  normalizeLoopbackChatCompletionsUrl,
  privacyExclusionConfigSchema,
  resolveDefaultLocalVlmUrl,
  screenRecallConfigSchema,
  type ActiveWindowInfo,
  type BuiltinPrivacyCategory,
  type CapturedFrame,
  type CaptureReason,
  type CurrentScreenContext,
  type ExtractedVisionMetadata,
  type PrivacyBlockReason,
  type PrivacyDecision,
  type PrivacyExclusionConfig,
  type RecallRecord,
  type RecallSearchQuery,
  type RecallSearchResult,
  type RecallStats,
  type ScreenCapturer,
  type ScreenRecallConfig,
  type ScreenRecallIndexingMode,
  type ScreenRecallSnapshot,
} from "./types.js";
export {
  assertFramePathWithinRoot,
  LocalVisionIndexer,
  purgeExpiredRawFrames,
  type LocalVisionIndexerOptions,
  type PurgeExpiredResult,
  type VisionIndexer,
  type VisionIndexerConfig,
} from "./vision-indexer.js";
