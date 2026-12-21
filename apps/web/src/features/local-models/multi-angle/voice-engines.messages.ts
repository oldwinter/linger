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
    platformCrossPlatform: "Cross-platform",
    platformAppleSilicon: "Apple Silicon",
    platformUnsupportedAsrHint:
      "Requires Apple Silicon Mac (M-series). Use FunASR Nano on this computer.",
    platformUnsupportedTtsHint:
      "Requires Apple Silicon Mac (M-series). Use Kokoro v1.1 (ZH/EN Bilingual) on this computer.",
    repoSourcePrefix: "Repo: {repo}",

    // Bilingual mixed-read TTS preview
    bilingualPreviewAction: "Preview ZH/EN",
    bilingualPreviewSample:
      "Hello LingerX, switching smoothly between Chinese and English speech.",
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
