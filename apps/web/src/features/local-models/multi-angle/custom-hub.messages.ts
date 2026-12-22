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
    cancelAlreadyInstalled:
      "{name} already finished downloading and was kept intact.",
    cancelNoActiveDownload: "No active download to cancel for {name}.",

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
    errorModelExists:
      "This custom model or folder is already registered on this computer.",
    errorRegistryFull:
      "The custom model list is full. Remove an unused entry and try again.",
    errorJobRunning:
      "Another download or removal is already running for this model. Wait for it to finish or cancel it first.",
    errorOffline:
      "This computer went offline before the request could finish. Reconnect it and try again.",
    errorTimeout:
      "The request timed out while contacting the computer or model hub. Try again shortly.",
    errorNetworkUnavailable:
      "Could not reach the model repository. Check your network connection or try another source.",
    errorProbeFailed:
      "Could not inspect this repository. Verify the repository name and try again.",
    errorGeneric: "Could not complete the custom model action. Try again.",

    // Hub Search Drawer multi-modality & one-click install upgrades
    hubModalityLabel: "Filter by capability",
    hubModalityAll: "All",
    hubModalityLlm: "Chat (LLM)",
    hubModalityVlm: "Vision (VLM)",
    hubModalityEmbedding: "Embeddings",
    hubModalityReranker: "Reranker",
    hubModalityAsr: "Speech (ASR)",
    hubModalityTts: "Voice (TTS)",
    hubModalityOcr: "OCR",
    hubModalityImage: "Image",
    hubModalityVideo: "Video",
    hubFormatOnnx: "ONNX",
    hubFormatAll: "All formats",
    hubOneClickInstall: "Install to this computer",
    hubInstalling: "Starting…",
    hubDownloading: "Downloading…",
    hubInstalledReady: "Installed",
    hubInstalledQueued: "Added to Custom",
    hubAirgapInstallHint:
      "Offline protection is active. Remote installs are disabled.",
    hubResultDiskSize: "Disk ~{size}",
    hubResultSuggestedEngine: "Engine: {engine}",

    // VAD Status Card (Settings > Local Models > ASR & All)
    vadRegion: "Voice activity detection status",
    vadTitle: "Voice Activity Detection (VAD)",
    vadEngineSilero: "Silero VAD",
    vadEngineRms: "RMS energy detection",
    vadEnginePackMissing: "Voice Pack required",
    vadEngineStandby: "Voice Pack installed",
    vadEngineInactive: "Not active",
    vadEngineUnverified: "Not reported",
    vadStatusReady: "Ready",
    vadStatusOffline: "Offline",
    vadStatusStopped: "Stopped",
    vadStatusStandby: "Standby",
    vadStatusPackMissing: "Not installed",
    vadStatusUnverified: "Not verified",
    vadStatusInstalling: "Installing Voice Pack…",
    vadStatusFallback: "RMS fallback",
    vadDescSilero:
      "Confirmed active in the local voice runtime for neural speech boundary detection before local transcription.",
    vadDescOffline:
      "This computer is currently offline. Reconnect it to inspect live voice activity detection status.",
    vadDescStopped:
      "The local voice runtime is currently stopped. Start a local voice session to activate speech boundary detection.",
    vadDescStandby:
      "The local Voice Pack is installed, but the voice runtime has not reported an active detector yet. Start a voice session to verify Silero VAD.",
    vadDescPackMissing:
      "The local Voice Pack is not installed yet. Install it to enable local speech capture and Silero VAD.",
    vadDescUnverified:
      "The voice runtime has not reported an active detector yet. Start local voice capture or check Voice settings to verify Silero VAD.",
    vadDescInstalling:
      "Downloading the local Voice Pack. Speech boundary detection will activate once installation finishes.",
    vadDescRmsWithPack:
      "The local Voice Pack is installed, but the voice runtime fell back to RMS energy detection instead of Silero VAD.",
    vadDescRmsNoPack:
      "The Voice Pack is not installed, and the voice runtime is currently using RMS energy detection.",
    vadDescRmsNeutral:
      "The voice runtime is currently using RMS energy detection instead of Silero VAD.",
    vadDescRmsDisabled:
      "Local speech processing is turned off in this workspace. Enable local speech in Voice settings to activate on-device VAD.",
    vadInstallPackButton: "Install Voice Pack",
    vadInstallingPackButton: "Installing…",
    vadOpenVoiceSettings: "Voice settings",

    // Multimodal Memory Pool Breakdown (ONNX + Audio)
    poolBreakdownTitle: "Runtime memory breakdown",
    poolEstimatedBadge: "Estimated",
    poolOnnxLabel: "ONNX runtime",
    poolAudioLabel: "Audio runtime",
    poolLegendOnnx: "ONNX {size}",
    poolLegendAudio: "Audio {size}",
    poolStandbyZero: "0 B · Standby",
    poolActiveModelsList: "Active: {models}",
  },
);
