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
      "This computer hasn’t reported its chip yet. Check the connection and try again shortly.",
    downloadChecking: "Checking this computer’s voice support…",
    downloadUnknown:
      "Couldn’t confirm voice support. Check the connection and try again.",
    checkAgain: "Check again",
    recheckInstalled:
      "The model is installed. Check again to see if it’s ready.",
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
    repairEngine:
      "The model is already here. Retry to install only the missing voice tools.",
    repairFailed:
      "The voice tools couldn’t be installed. Check the connection and retry.",
    engineBusy: "Voice tools are being updated. Check again shortly.",
    spaceUnknown:
      "The computer will check free space where the model is saved when you download.",
    spaceRefused:
      "The last download ran out of space. Free up space where models are saved and retry.",
    spaceClose:
      "The last estimate was short by less than 0.1 GB. Download to check the current free space.",
    spaceLow:
      "The last estimate was short by about {size} GB. Download to check the current free space.",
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
