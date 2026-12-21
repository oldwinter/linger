import { defineMessages } from "@/i18n/messages";

export const localModelsMultiAngleMessages = defineMessages(
  "localModelsMultiAngle",
  {
    // Hardware Acceleration card
    hardwareAccelRegion: "Hardware acceleration",
    hardwareAccelTitle: "Hardware acceleration",
    hardwareAccelToggleAria: "Toggle hardware acceleration for local models",
    hardwareAccelDescOn:
      "Prefer GPU and neural accelerators for faster local speech, vision, retrieval, and media inference.",
    hardwareAccelDescOff:
      "CPU-only mode is active to keep graphics and unified memory free for other apps.",
    hardwareAccelStatusActive: "Active · {backend}",
    hardwareAccelStatusCpuOnly: "CPU mode",
    hardwareAccelStatusUpdating: "Updating…",
    hardwareAccelSavedOn:
      "Hardware acceleration enabled and synced with voice settings.",
    hardwareAccelSavedOff:
      "Switched to CPU-only mode and synced with voice settings.",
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
      "Local vector embeddings and rerankers power private memory, wiki, and document search.",
    mediaSectionTitle: "Local image and video generation",
    mediaSectionDesc:
      "On-demand diffusion engines release memory automatically after each render.",
    crossPlatformTitle: "Multimodal engines and models",
    crossPlatformDesc:
      "Review engine and model availability for this computer. Apple Silicon MLX packs show platform notes on other hosts while cross-platform ONNX engines roll out next.",
    engineSupportedBadge: "Supported",
    engineUnsupportedBadge: "Unsupported on this host",
    enginePlatformsLabel: "Supported platforms: {platforms}",
    modelOriginRepoLabel: "Source: {repo}",
    modelMultiArtifactBadge: "{count} packages",
    multimodalEmptyConnect:
      "Connect this computer to check available retrieval and media engines.",
    multimodalNoEnginesYet:
      "No companion engines reported for this category yet.",

    // Honest OCR empty / coming-next state
    ocrSectionTitle: "Local document OCR",
    ocrStatusComingNext: "Coming next",
    ocrEmptyTitle: "Dedicated local OCR models are scheduled next",
    ocrEmptyBody:
      "Cross-platform PP-OCRv6 ONNX detection and recognition packs are being wired into the ONNX runtime in the next milestone. Searchable PDFs already extract text locally today, and you can use a local Vision (VLM) model to read screenshots and scans.",
    ocrOpenVisionAction: "Browse Vision (VLM) models",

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
