import { defineMessages } from "@/i18n/messages";

export const localModelsVoiceEnginesMessages = defineMessages(
  "localModelsVoiceEngines",
  {
    // Model display names
    modelNameFunAsrNano: "FunASR Nano",
    modelNameQwen3Asr8Bit: "Qwen3-ASR 1.7B (8-bit)",
    modelNameKokoroV11: "Kokoro v1.1 (ZH/EN Bilingual)",
    modelNameQwen3TtsCustomVoice: "Qwen3-TTS CustomVoice (8-bit)",

    // Engine badges
    engineBadgeSherpaOnnx: "Sherpa-ONNX",
    engineBadgeMlxAudio8Bit: "MLX Audio 8-bit",

    // Platform labels & cross-platform honest guidance
    platformCrossPlatform: "macOS / Linux / Windows (x64)",
    platformAppleSilicon: "Apple Silicon",
    platformUnsupportedAsrHint:
      "Requires Apple Silicon Mac (M-series). Use FunASR Nano on this computer.",
    platformUnsupportedTtsHint:
      "Requires Apple Silicon Mac (M-series). Use Kokoro v1.1 (ZH/EN Bilingual) on this computer.",
    platformUnknown:
      "This computer hasn’t reported its chip yet. Reopen this page in a moment.",
    downloadChecking: "Checking this computer’s voice support…",
    downloadUnknown:
      "Couldn’t confirm voice support. Check the connection and reopen this page.",
    downloadOffline: "This computer is offline. Reconnect it to download.",
    downloadAirgap:
      "Downloads are paused in Air-Gapped Mode. You can still use installed models.",
    downloadOwner: "Ask this computer’s owner to download the model.",
    downloadUnavailable:
      "This model isn’t available to download right now. Check again shortly.",
    voiceUnavailable:
      "Voice tools are unavailable on this computer. Check for updates.",
    engineUnavailable:
      "The voice tools can’t be installed. Check for updates on this computer.",
    engineIncluded:
      "The required voice tools will be installed with the model.",
    spaceUnknown: "Check the free space on this computer and reopen this page.",
    spaceLow:
      "The download needs about {size} GB of free space, including temporary files. Free up space and reopen this page.",
    repoSourcePrefix: "Source: {repo}",

    // Bilingual mixed-read TTS preview
    bilingualPreviewAction: "Preview ZH/EN",
    bilingualPreviewSample: "\u4f60\u597d LingerX, today is a great day.",
    bilingualPreviewHint: "Sample: {sample}",

    // Curated voice display names (Kokoro v1.1 & Qwen3-TTS CustomVoice)
    voiceKokoroZf001: "Xiaomei · Chinese/English Female",
    voiceKokoroZf002: "Xiaoxue · Chinese/English Soft Female",
    voiceKokoroZf003: "Xiaolin · Chinese/English Clear Female",
    voiceKokoroZm009: "Yunfei · Chinese/English Male",
    voiceKokoroZm010: "Yunyang · Chinese/English Broadcast Male",
    voiceKokoroAfMaple: "Maple · US English Female",
    voiceKokoroAfSol: "Sol · US English Warm Female",
    voiceKokoroBfVale: "Vale · UK English Female",
    voiceQwenVivian: "Vivian · Bright Chinese Female",
    voiceQwenSerena: "Serena · Warm Chinese Female",
    voiceQwenUncleFu: "Uncle Fu · Deep Chinese Male",
    voiceQwenDylan: "Dylan · Beijing Accent Male",
    voiceQwenEric: "Eric · Sichuan Accent Male",
    voiceQwenRyan: "Ryan · Dynamic English Male",
    voiceQwenAiden: "Aiden · Clear English Male",
    voiceQwenOnoAnna: "Ono Anna · Japanese Female",
    voiceQwenSohee: "Sohee · Korean Female",
  },
);
