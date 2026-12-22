import { defineMessages } from "@/i18n/messages";

export const localModelsCustomHubMessages = defineMessages(
  "localModelsCustomHub",
  {
    // Custom Models Section (Settings > Local Models > Custom)
    customSectionHeader: "Custom local models",
    customSectionSubtitle:
      "Install any HuggingFace or ModelScope model in one click, or register an existing weights folder from this computer.",
    customOpenHubButton: "Browse community Hub",
    customOpenByokButton: "Configure BYOK API",
    customAirgapBanner:
      "Offline protection is on. Remote repository checks and downloads are paused, while local folder imports remain available.",
    customOfflineBanner:
      "This computer is currently offline. Reconnect it to probe, install, or manage custom models.",
    customReadOnlyBanner:
      "Only the computer owner can install, import, or remove custom models.",

    // Entry Card A: Remote repository install
    remoteCardTitle: "Install from repository",
    remoteCardDesc:
      "Paste any HuggingFace or ModelScope repository name (owner/model) to detect format, size, and hardware fit before downloading.",
    remoteRepoLabel: "Repository",
    remoteRepoPlaceholder:
      "e.g. BAAI/bge-m3-onnx or mlx-community/Qwen3-8B-4bit",
    remoteSourceLabel: "Source",
    remoteSourceAuto: "Auto",
    remoteSourceHf: "HuggingFace",
    remoteSourceMs: "ModelScope",
    remoteCategoryLabel: "Category",
    remoteNameLabel: "Display name (optional)",
    remoteNamePlaceholder: "Leave empty to use repository name",
    remoteProbeButton: "Check repository",
    remoteProbingButton: "Checking…",
    remoteInstallButton: "One-click install",
    remoteInstallingButton: "Starting…",
    remoteProbeReadyTitle: "Repository ready",
    remoteProbeNoWeightsWarning:
      "No standard weight files were found in this repository. Verify the repository ID before installing.",
    remoteProbeSummary:
      "Format {format} · Engine {engine} · {size} · {files} files",
    remoteInstallSuccess: "Download started for {name}.",

    // Entry Card B: Local directory import
    localCardTitle: "Import local weights folder",
    localCardDesc:
      "Register a folder that already contains model weights on this computer without copying or moving files.",
    localPathLabel: "Folder path on this computer",
    localPathPlaceholder: "/Users/you/models/my-model-folder",
    localCategoryLabel: "Category",
    localNameLabel: "Display name (optional)",
    localNamePlaceholder: "Leave empty to use folder name",
    localNonDestructiveNote:
      "Safe read-only link: removing this entry only unregisters it here and never deletes or modifies your original folder.",
    localImportButton: "Import folder",
    localImportingButton: "Importing…",
    localImportSuccess: "Imported {name} in read-only link mode.",

    // Categories
    catLlm: "Chat (LLM)",
    catVlm: "Vision (VLM)",
    catEmbedding: "Embeddings",
    catReranker: "Reranker",
    catAsr: "Speech (ASR)",
    catTts: "Voice (TTS)",
    catOcr: "OCR",
    catImage: "Image",
    catVideo: "Video",
    catOther: "Other",

    // Custom Models List
    listTitle: "Registered custom models ({count})",
    listEmptyTitle: "No custom models registered yet",
    listEmptyBody:
      "Install a model from HuggingFace/ModelScope above, browse the community Hub, or link an existing local folder.",
    originRemoteBadge: "Repository",
    originLocalBadge: "Local folder",
    stateInstalled: "Ready",
    stateDownloading: "Downloading",
    stateRemoving: "Removing",
    stateMissing: "Folder missing",
    stateFailed: "Failed",
    stateAbsent: "Not downloaded",
    localKeepFilesHint: "Original files stay untouched on removal",
    cancelDownloadButton: "Cancel",
    removeRemoteButton: "Remove",
    unregisterLocalButton: "Unregister",
    removeSuccessRemote: "Removed {name} and freed managed storage.",
    removeSuccessLocal:
      "Unregistered {name}. Your original folder was not modified.",
    cancelSuccess: "Cancelled download for {name}.",

    // Errors
    errorAirgap:
      "Blocked by offline protection. Turn off offline protection to check or download remote repositories.",
    errorInvalidRepo:
      "Enter a valid repository name in owner/name format without links or credentials.",
    errorInvalidPath:
      "Enter a valid folder path on this computer that contains model weight files.",
    errorBuiltinProtected:
      "Built-in models are protected and cannot be overwritten or removed here.",
    errorSymlinkForbidden:
      "Symbolic links are not allowed for local folder imports.",
    errorNoWeights:
      "No supported model weight files were found inside that folder.",
    errorGeneric: "Could not complete the custom model action. Try again.",

    // Hub Search Drawer multi-modality & one-click install upgrades
    hubModalityLabel: "Filter by capability",
    hubModalityAll: "All",
    hubModalityChatVision: "Chat & Vision",
    hubModalityRetrieval: "Embeddings & Rerank",
    hubModalityAsr: "Speech (ASR)",
    hubModalityTts: "Voice (TTS)",
    hubModalityOcr: "OCR",
    hubModalityMedia: "Image & Video",
    hubFormatOnnx: "ONNX",
    hubFormatAll: "All formats",
    hubOneClickInstall: "Install to this computer",
    hubInstalling: "Starting…",
    hubInstalledQueued: "Added to Custom",
    hubAirgapInstallHint:
      "Offline protection is active. Remote installs are disabled.",
    hubResultDiskSize: "Disk ~{size}",
    hubResultSuggestedEngine: "Engine: {engine}",

    // VAD Status Card (Settings > Local Models > ASR & All)
    vadRegion: "Voice activity detection status",
    vadTitle: "Voice Activity Detection (VAD)",
    vadEngineSilero: "Silero VAD",
    vadEngineRms: "RMS energy fallback",
    vadStatusReady: "Ready",
    vadStatusInstalling: "Installing Voice Pack…",
    vadStatusFallback: "Fallback active",
    vadDescSilero:
      "Built into the local Voice Pack for accurate neural speech boundary detection before local transcription.",
    vadDescInstalling:
      "Downloading the local Voice Pack. Basic RMS energy detection is active until installation finishes.",
    vadDescRmsNoPack:
      "The local Voice Pack is not installed yet, so voice capture currently uses lightweight RMS volume detection instead of Silero VAD.",
    vadDescRmsDisabled:
      "Local speech processing is turned off in this workspace. Voice capture falls back to basic RMS energy detection.",
    vadInstallPackButton: "Install Voice Pack",
    vadInstallingPackButton: "Installing…",
    vadOpenVoiceSettings: "Voice settings",

    // Multimodal Memory Pool Breakdown (ONNX + Audio)
    poolBreakdownTitle: "Runtime memory breakdown",
    poolOnnxLabel: "ONNX runtime",
    poolAudioLabel: "Audio runtime",
    poolLegendOnnx: "ONNX {size}",
    poolLegendAudio: "Audio {size}",
    poolStandbyZero: "0 B · Standby",
    poolActiveModelsList: "Active: {models}",
  },
);
