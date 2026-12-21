import { defineMessages } from "@/i18n/messages";

export const localModelsMultiAngleMessages = defineMessages(
  "localModelsMultiAngle",
  {
    // Hardware Acceleration card
    hardwareAccelRegion: "Hardware acceleration",
    hardwareAccelTitle: "Hardware acceleration",
    hardwareAccelToggleAria: "Toggle hardware acceleration for local models",
    hardwareAccelDescOn:
      "Prefer GPU and neural accelerators for local speech (ASR/TTS) and cross-platform ONNX/extension runtimes. Native Apple Silicon MLX media engines stay on Metal.",
    hardwareAccelDescOff:
      "CPU mode is active for local speech (ASR/TTS) and cross-platform ONNX/extension runtimes to keep memory free. Native Apple Silicon MLX media engines continue using Metal.",
    hardwareAccelStatusActive: "Active · {backend}",
    hardwareAccelStatusCpuOnly: "CPU mode",
    hardwareAccelStatusPartial: "Partial sync",
    hardwareAccelStatusUpdating: "Updating…",
    hardwareAccelSavedOn:
      "Hardware acceleration enabled and synced with voice settings.",
    hardwareAccelSavedOff:
      "Switched to CPU mode for speech and ONNX runtimes and synced with voice settings.",
    hardwareAccelPartialVoiceUnsynced:
      "Saved on this computer, but voice settings could not be synced yet. Try again to reconcile.",
    hardwareAccelPartialDaemonPending:
      "Saved to voice settings; this computer will sync automatically when it reconnects.",
    hardwareAccelDriftHint:
      "This computer and voice settings are currently out of sync. Toggle once to reconcile.",
    hardwareAccelSaveFailed:
      "Could not update hardware acceleration right now. Try again.",
    hardwareAccelOfflineHint:
      "Connect this computer to change hardware acceleration.",
    hardwareAccelReadOnlyHint:
      "Only the computer owner can change hardware acceleration.",
    backendLabelMetal: "Metal",
    backendLabelCoreml: "CoreML",
    backendLabelCuda: "CUDA",
    backendLabelDirectml: "DirectML",
    backendLabelCpu: "CPU",
    deviceLabelAppleSilicon: "Apple Silicon · Metal / CoreML",
    deviceLabelIntelMac: "macOS Intel · CoreML",
    deviceLabelNvidiaDirectml: "NVIDIA CUDA / DirectML",
    deviceLabelWindowsDirectml: "Windows DirectML",
    deviceLabelNvidiaCuda: "NVIDIA CUDA",
    fallbackDeviceAppleSilicon: "Apple Silicon · Metal / CoreML",
    fallbackDeviceGpu: "GPU Acceleration",
    fallbackDeviceCpu: "CPU",

    // Capability Angle Tabs
    angleTabsAria: "Filter local models by capability",
    angleAll: "All",
    angleChatVision: "Chat & Vision",
    angleAsr: "Speech (ASR)",
    angleTts: "Voice (TTS)",
    angleRetrieval: "Embeddings & Rerank",
    angleOcr: "OCR",
    angleMedia: "Image & Video",
    angleCustom: "Custom",

    // Chat & Vision sub-filter
    chatFilterAria: "Filter chat and vision models",
    chatFilterAll: "All chat models ({count})",
    chatFilterVisionOnly: "Vision · VLM ({count})",
    chatVisionEmptyTitle: "No local vision models listed",
    chatVisionEmptyBody:
      "No vision-capable models are available for this computer right now. Switch back to all chat models or browse HuggingFace and ModelScope.",
    chatVisionResetFilter: "Show all chat models",

    // Unified Voice (ASR & TTS) hub integration
    voiceOverviewTitle: "Local speech and voice models",
    voiceOverviewSubtitle:
      "Manage speech-to-text and read-aloud models in one place; changes stay in sync with Voice settings.",
    voiceOverviewAsrLabel: "Speech recognition (ASR)",
    voiceOverviewTtsLabel: "Text-to-speech (TTS)",
    voiceOverviewReadyCount: "{installed} of {total} installed",
    voiceOverviewNotLoaded: "Connect computer to inspect",
    voiceOverviewManageAsr: "Manage ASR",
    voiceOverviewManageTts: "Manage TTS",
    voiceSectionAsrTitle: "Local speech recognition (ASR)",
    voiceSectionAsrDesc:
      "Download, remove, and select on-device transcription models. Changes sync immediately with Voice settings.",
    voiceSectionTtsTitle: "Local text-to-speech (TTS)",
    voiceSectionTtsDesc:
      "Install local read-aloud voice packs and pick your default speaker. Changes sync immediately with Voice settings.",
    voiceLocalSpeechDisabledTitle:
      "Local speech and voice models are disabled on this server",
    voiceLocalSpeechDisabledBody:
      "This server does not have local speech services enabled. Open Voice settings to configure cloud or system speech options.",
    openVoiceSettingsLink: "Voice settings",

    // Cross-platform Retrieval & Media panels
    retrievalSectionTitle: "Embeddings and reranking",
    retrievalSectionDesc:
      "Local vector embeddings and rerankers power private memory, wiki, and document search across Apple Silicon MLX and cross-platform ONNX runtimes.",
    mediaSectionTitle: "Local image and video generation",
    mediaSectionDesc:
      "On-demand diffusion engines release memory automatically after each render.",
    crossPlatformTitle: "Multimodal engines and models",
    crossPlatformDesc:
      "Manage cross-platform ONNX retrieval and OCR packs alongside Apple Silicon MLX media engines on this computer.",
    engineSupportedBadge: "Supported",
    engineUnsupportedBadge: "Unsupported on this host",
    enginePlatformsLabel: "Supported platforms: {platforms}",
    engineBadgeCrossPlatform: "Cross-platform",
    engineBadgeAppleSiliconMlx: "Apple Silicon · MLX",
    engineBadgeOnnxAccel: "Backend · {backend}",
    engineBadgeFollowsHardwareAccel: "Follows hardware acceleration setting",
    engineDescOmlx:
      "Apple Silicon MLX server for local embeddings, reranking, and chat.",
    engineDescMflux:
      "On-demand Apple Silicon MLX diffusion engine for local image generation and editing.",
    engineDescMlxVideo:
      "On-demand Apple Silicon MLX video engine for short-clip generation.",
    engineDescOnnxRuntime:
      "Lightweight cross-platform ONNX Runtime for local vector embeddings, reranking, and PP-OCRv6 document recognition.",
    unsupportedRequiresAppleSilicon:
      "Requires Apple Silicon macOS (darwin/arm64).",
    unsupportedPlatformsList: "Supported on {platforms}.",
    modelOriginRepoLabel: "Source: {repo}",
    modelMultiArtifactBadge: "{count} packages",
    modelBadgeCrossPlatformOnnx: "Cross-platform · ONNX",
    modelBadgeAppleSiliconMlx: "Apple Silicon · MLX",
    modelJobProgressLabel: "{done} / {total}",
    multimodalEmptyConnect:
      "Connect this computer to check available retrieval, OCR, and media engines.",
    multimodalNoEnginesYet:
      "No companion engines reported for this category yet.",

    // Local OCR panel & live tester
    ocrSectionTitle: "Local document OCR",
    ocrSectionDesc:
      "Run PP-OCRv6 detection and recognition 100% offline with ONNX Runtime to extract text from screenshots, photos, and scanned PDFs.",
    ocrOpenVisionAction: "Browse Vision (VLM) models",
    ocrTesterTitle: "Live local OCR test",
    ocrTesterSubtitle:
      "Drop, choose, or paste an image to test offline PP-OCRv6 text recognition directly on this computer.",
    ocrTesterProviderBadge: "Engine · {provider}",
    ocrTesterNeedsEngineBody:
      "Install the lightweight ONNX Runtime first, then download PP-OCRv6 Medium to test local OCR on this computer.",
    ocrTesterNeedsModelBody:
      "ONNX Runtime is ready. Download the PP-OCRv6 Medium package (detection + recognition) to start recognizing text locally.",
    ocrTesterInstallEngineAction: "Install ONNX Runtime",
    ocrTesterDownloadModelAction: "Download PP-OCRv6 Medium",
    ocrTesterDropTitle: "Drop an image here, or paste a screenshot",
    ocrTesterDropHint:
      "PNG, JPEG, WebP, BMP, or TIFF up to 2.5 MB · 100% local",
    ocrTesterChooseImageAction: "Choose image",
    ocrTesterReplaceImageAction: "Change image",
    ocrTesterRunAction: "Recognize text",
    ocrTesterRunningAction: "Recognizing…",
    ocrTesterCancelAction: "Cancel recognition",
    ocrTesterClearAction: "Clear",
    ocrTesterActionUnavailableHint:
      "Installation is currently unavailable for this computer.",
    ocrTesterOfflineHint: "Connect this computer to run a live OCR test.",
    ocrTesterReadOnlyHint: "Only the computer owner can run live OCR tests.",
    ocrTesterUnsupportedType:
      "Please select a PNG, JPEG, WebP, BMP, or TIFF image.",
    ocrTesterEmptyFile: "The selected image file is empty.",
    ocrTesterFileTooLarge:
      "Image exceeds the 2.5 MB live-test limit. Try a smaller image or screenshot.",
    ocrTesterReadFailed: "Could not read the selected image file.",
    ocrTesterRunFailed:
      "Local OCR could not process this image right now. Try again.",
    ocrTesterResultHeading: "Recognized text",
    ocrTesterLatencyLabel: "{ms} ms",
    ocrTesterLineCount: "{count} lines",
    ocrTesterCopyAction: "Copy text",
    ocrTesterCopiedAction: "Copied",
    ocrTesterCopyFailed:
      "Could not access the clipboard. Select and copy the recognized text manually.",
    ocrTesterNoTextDetected: "No readable text was detected in this image.",
    ocrTesterLinesBreakdown: "Detected lines and confidence",

    // Custom models tab
    customSectionTitle: "Custom local models and servers",
    customSectionDesc:
      "Search HuggingFace or ModelScope for compatible weights, or connect a local server you already run.",
    customHubTitle: "Browse HuggingFace & ModelScope",
    customHubDesc:
      "Check memory fit for GGUF, MLX, and oMLX repositories before downloading on this computer.",
    customHubAction: "Open model browser",
    customByokTitle: "Connect a local model server",
    customByokDesc:
      "Route chats to an existing Ollama, LM Studio, vLLM, or oMLX server via BYOK settings.",
    customByokAction: "Configure local server",
  },
);
