import type { TeamHubLocalTtsVoice } from "@/features/teamhub/teamhub-types";

export interface VoiceHostPlatform {
  readonly arch?: string | null;
  readonly os?: string | null;
}
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsVoiceEnginesMessages as m } from "./voice-engines.messages";

export type Phase3VoiceModelId =
  | "lx-funasr-nano-int8"
  | "lx-kokoro-v1.1-multi"
  | "lx-qwen3-asr-1.7b-8bit"
  | "lx-qwen3-tts-0.6b-customvoice";

export interface Phase3VoiceModelMeta {
  readonly appleSiliconOnly: boolean;
  readonly bilingualPreview: boolean;
  readonly engineBadge: Message<string>;
  readonly engineKind: "mlx-audio" | "sherpa-onnx";
  readonly id: Phase3VoiceModelId;
  readonly name: Message<string>;
  readonly role: "asr" | "tts";
  readonly unsupportedHint?: Message<string>;
  readonly upstreamRepoId: string;
}

const PHASE3_VOICE_MODELS: Readonly<
  Record<Phase3VoiceModelId, Phase3VoiceModelMeta>
> = {
  "lx-funasr-nano-int8": {
    appleSiliconOnly: false,
    bilingualPreview: false,
    engineBadge: m.engineBadgeSherpaOnnx,
    engineKind: "sherpa-onnx",
    id: "lx-funasr-nano-int8",
    name: m.modelNameFunAsrNano,
    role: "asr",
    upstreamRepoId: "csukuangfj/sherpa-onnx-funasr-nano-int8-2025-12-30",
  },
  "lx-qwen3-asr-1.7b-8bit": {
    appleSiliconOnly: true,
    bilingualPreview: false,
    engineBadge: m.engineBadgeMlxAudio8Bit,
    engineKind: "mlx-audio",
    id: "lx-qwen3-asr-1.7b-8bit",
    name: m.modelNameQwen3Asr8Bit,
    role: "asr",
    unsupportedHint: m.platformUnsupportedAsrHint,
    upstreamRepoId: "Qwen/Qwen3-ASR-1.7B-hf",
  },
  "lx-kokoro-v1.1-multi": {
    appleSiliconOnly: false,
    bilingualPreview: true,
    engineBadge: m.engineBadgeSherpaOnnx,
    engineKind: "sherpa-onnx",
    id: "lx-kokoro-v1.1-multi",
    name: m.modelNameKokoroV11,
    role: "tts",
    upstreamRepoId: "csukuangfj/kokoro-multi-lang-v1_1",
  },
  "lx-qwen3-tts-0.6b-customvoice": {
    appleSiliconOnly: true,
    bilingualPreview: true,
    engineBadge: m.engineBadgeMlxAudio8Bit,
    engineKind: "mlx-audio",
    id: "lx-qwen3-tts-0.6b-customvoice",
    name: m.modelNameQwen3TtsCustomVoice,
    role: "tts",
    unsupportedHint: m.platformUnsupportedTtsHint,
    upstreamRepoId: "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice",
  },
};

const PHASE3_VOICE_LABELS: Readonly<Record<string, Message<string>>> = {
  aiden: m.voiceQwenAiden,
  dylan: m.voiceQwenDylan,
  eric: m.voiceQwenEric,
  lx_kokoro_af_maple: m.voiceKokoroAfMaple,
  lx_kokoro_af_sol: m.voiceKokoroAfSol,
  lx_kokoro_bf_vale: m.voiceKokoroBfVale,
  lx_kokoro_zf_001: m.voiceKokoroZf001,
  lx_kokoro_zf_002: m.voiceKokoroZf002,
  lx_kokoro_zf_003: m.voiceKokoroZf003,
  lx_kokoro_zm_009: m.voiceKokoroZm009,
  lx_kokoro_zm_010: m.voiceKokoroZm010,
  ono_anna: m.voiceQwenOnoAnna,
  ryan: m.voiceQwenRyan,
  serena: m.voiceQwenSerena,
  sohee: m.voiceQwenSohee,
  uncle_fu: m.voiceQwenUncleFu,
  vivian: m.voiceQwenVivian,
};

export function getPhase3VoiceModelMeta(
  modelId: string | null | undefined,
): Phase3VoiceModelMeta | undefined {
  if (!modelId || !Object.hasOwn(PHASE3_VOICE_MODELS, modelId)) {
    return undefined;
  }
  return PHASE3_VOICE_MODELS[modelId as Phase3VoiceModelId];
}

export function isPhase3VoiceModelId(
  modelId: string | null | undefined,
): modelId is Phase3VoiceModelId {
  return getPhase3VoiceModelMeta(modelId) !== undefined;
}

export function phase3VoiceModelDisplayName(
  modelId: string,
  t: Translate,
): string | undefined {
  const meta = getPhase3VoiceModelMeta(modelId);
  return meta ? t(meta.name) : undefined;
}

export function isHostAppleSilicon(
  host: VoiceHostPlatform | null | undefined,
): boolean {
  if (!host) return false;
  const os = (host.os ?? "").trim().toLowerCase();
  const arch = (host.arch ?? "").trim().toLowerCase();
  if (!os || !arch) return false;
  return os === "darwin" && (arch === "arm64" || arch === "aarch64");
}

export function isPhase3VoiceModelSupportedOnHost(
  modelId: string,
  host: VoiceHostPlatform | null | undefined,
): boolean {
  const meta = getPhase3VoiceModelMeta(modelId);
  if (!meta || !meta.appleSiliconOnly) return true;
  return isHostAppleSilicon(host);
}

export function hasBilingualTtsPreview(
  modelId: string | null | undefined,
): boolean {
  return getPhase3VoiceModelMeta(modelId)?.bilingualPreview === true;
}

export function formatPhase3TtsVoiceLabel(
  voice: TeamHubLocalTtsVoice,
  t: Translate,
): string | undefined {
  if (!voice.id || !Object.hasOwn(PHASE3_VOICE_LABELS, voice.id)) {
    return undefined;
  }
  return t(PHASE3_VOICE_LABELS[voice.id]!);
}

/**
 * Compact, theme-aware engine badge + official repository provenance +
 * cross-platform guidance strip for Phase 3 lx-* voice models.
 * Renders cleanly across desktop 1440px, dark mode, and mobile 390px.
 */
export function VoiceModelEngineMetadataStrip({
  host,
  modelId,
}: {
  readonly host?: VoiceHostPlatform | null;
  readonly modelId: string;
}) {
  const t = useT();
  const meta = getPhase3VoiceModelMeta(modelId);
  if (!meta) return null;

  const supported = isPhase3VoiceModelSupportedOnHost(modelId, host);

  return (
    <div
      className="mt-1.5 space-y-1"
      data-voice-engine-meta={modelId}
      data-voice-engine-supported={supported ? "true" : "false"}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span
          className={cn(
            "inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium leading-tight",
            meta.engineKind === "mlx-audio"
              ? "border-primary/25 bg-primary/10 text-primary"
              : "border-border/80 bg-muted/70 text-foreground",
          )}
          data-voice-engine-badge={meta.engineKind}
        >
          {t(meta.engineBadge)}
        </span>
        <span
          className={cn(
            "inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-medium leading-tight",
            supported
              ? "bg-muted/50 text-muted-foreground"
              : "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
          )}
        >
          {meta.appleSiliconOnly
            ? t(m.platformAppleSilicon)
            : t(m.platformCrossPlatform)}
        </span>
        <span
          className="max-w-full truncate font-mono text-[10px] text-muted-foreground/85"
          data-voice-engine-repo={meta.upstreamRepoId}
          title={meta.upstreamRepoId}
        >
          {t(m.repoSourcePrefix, { repo: meta.upstreamRepoId })}
        </span>
      </div>
      {!supported && meta.unsupportedHint ? (
        <p
          className="text-[11px] leading-snug text-(--app-status-warning-text)"
          data-voice-platform-hint={modelId}
        >
          {t(meta.unsupportedHint)}
        </p>
      ) : null}
    </div>
  );
}
