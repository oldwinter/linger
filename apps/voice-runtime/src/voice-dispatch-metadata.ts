import type { components as PublicComponents } from "@linger/wire-contracts/teamhub-public/types";

export const voiceSessionCreatedAtFromMetadata = (metadata: string) => {
  let createdAt: unknown;
  try {
    createdAt = (JSON.parse(metadata) as { voice_session_created_at?: unknown })
      .voice_session_created_at;
  } catch {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  const value = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  return value;
};

export function voicePurposeFromMetadata(
  metadata: string,
): PublicComponents["schemas"]["VoiceSessionPurpose"] {
  let purpose: unknown;
  try {
    purpose = (JSON.parse(metadata) as { voice_purpose?: unknown })
      .voice_purpose;
  } catch {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  if (purpose === undefined || purpose === "hardware_control")
    return "hardware_control";
  if (purpose === "chat_dictation" || purpose === "chat_live") return purpose;
  throw new Error("Voice Runtime dispatch purpose is invalid");
}

export interface VoiceTtsDispatchMetadata {
  readonly engine: "local" | "system" | "cloud";
  readonly computerId?: string;
  readonly modelId?: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly tenantId?: string;
  readonly ownerActorId?: string;
}

export interface VoiceSpeechDispatchMetadata {
  readonly provider: "local" | "cloud";
  readonly liveEngine?: "xai" | "openai" | "cascaded";
  readonly computerId?: string;
  readonly modelId?: string;
  readonly language?: string;
  readonly spokenLanguages?: readonly string[];
  readonly customVocabulary?: readonly string[];
  readonly useGpu?: boolean;
  readonly keepLoadedSeconds?: number;
  readonly tenantId?: string;
  readonly ownerActorId?: string;
  readonly meetingCoachEnabled?: boolean;
  readonly meetingCoachScopeKey?: string;
  readonly meetingCoachOwnerAccountId?: string;
  readonly tts?: VoiceTtsDispatchMetadata;
}

const STRICT_SPOKEN_LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u;
const DISALLOWED_VOCAB_CONTROL_PATTERN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

function optionalSpokenLanguages(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      trimmed === "auto" ||
      !STRICT_SPOKEN_LANGUAGE_PATTERN.test(trimmed)
    ) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : undefined;
}

function optionalCustomVocabulary(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    if (DISALLOWED_VOCAB_CONTROL_PATTERN.test(item)) continue;
    const trimmed = item.trim();
    if (!trimmed || [...trimmed].length > 64) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 200) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Resolves Soniox language_hints from dispatch speech metadata.
 * When speech metadata is present and effective spoken languages are empty
 * (spoken_languages=[] and language="auto"/unset), returns undefined so Soniox
 * omits language_hints for true auto-detection instead of falling back to
 * legacy default hints.
 */
export function resolveSonioxLanguageHints(
  speech: VoiceSpeechDispatchMetadata | undefined,
  legacyDefaultHints?: readonly string[],
): string[] | undefined {
  if (!speech) {
    return legacyDefaultHints && legacyDefaultHints.length > 0
      ? [...legacyDefaultHints]
      : undefined;
  }
  if (speech.spokenLanguages && speech.spokenLanguages.length > 0) {
    return [...speech.spokenLanguages];
  }
  if (speech.language && speech.language !== "auto") {
    return [speech.language];
  }
  return undefined;
}

export function voiceSpeechFromMetadata(
  metadata: string,
): VoiceSpeechDispatchMetadata | undefined {
  let speech: unknown;
  try {
    speech = (JSON.parse(metadata) as { speech?: unknown }).speech;
  } catch {
    throw new Error("Voice Runtime dispatch metadata is invalid");
  }
  if (speech === undefined || speech === null) return undefined;
  if (typeof speech !== "object" || Array.isArray(speech)) {
    throw new Error("Voice Runtime dispatch speech metadata is invalid");
  }
  const record = speech as Record<string, unknown>;
  if (record.provider !== "local" && record.provider !== "cloud") {
    throw new Error("Voice Runtime dispatch speech provider is invalid");
  }
  const optionalString = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim().length > 0
      ? value.trim()
      : undefined;
  const keepLoadedSeconds =
    typeof record.keep_loaded_seconds === "number" &&
    Number.isSafeInteger(record.keep_loaded_seconds)
      ? record.keep_loaded_seconds
      : undefined;
  let tts: VoiceTtsDispatchMetadata | undefined;
  if (
    record.tts !== undefined &&
    record.tts !== null &&
    typeof record.tts === "object" &&
    !Array.isArray(record.tts)
  ) {
    const ttsRecord = record.tts as Record<string, unknown>;
    if (
      ttsRecord.engine === "local" ||
      ttsRecord.engine === "system" ||
      ttsRecord.engine === "cloud"
    ) {
      const ttsSpeed =
        typeof ttsRecord.speed === "number" &&
        Number.isFinite(ttsRecord.speed) &&
        ttsRecord.speed >= 0.5 &&
        ttsRecord.speed <= 2.0
          ? ttsRecord.speed
          : undefined;
      const ttsKeepLoaded =
        typeof ttsRecord.keep_loaded_seconds === "number" &&
        Number.isSafeInteger(ttsRecord.keep_loaded_seconds)
          ? ttsRecord.keep_loaded_seconds
          : undefined;
      tts = {
        engine: ttsRecord.engine,
        computerId: optionalString(ttsRecord.computer_id),
        modelId: optionalString(ttsRecord.model_id),
        voice: optionalString(ttsRecord.voice),
        speed: ttsSpeed,
        useGpu:
          typeof ttsRecord.use_gpu === "boolean"
            ? ttsRecord.use_gpu
            : undefined,
        keepLoadedSeconds: ttsKeepLoaded,
        tenantId: optionalString(ttsRecord.tenant_id),
        ownerActorId: optionalString(ttsRecord.owner_actor_id),
      };
    }
  }
  const liveEngine = record.live_engine;
  if (
    liveEngine !== undefined &&
    liveEngine !== "xai" &&
    liveEngine !== "openai" &&
    liveEngine !== "cascaded"
  )
    throw new Error("Voice Runtime dispatch Live engine is invalid");
  const meetingCoachEnabled =
    typeof record.meeting_coach_enabled === "boolean"
      ? record.meeting_coach_enabled
      : undefined;
  const meetingCoachScopeKey = optionalString(record.meeting_coach_scope_key);
  const meetingCoachOwnerAccountId = optionalString(
    record.meeting_coach_owner_account_id,
  );
  const spokenLanguages = optionalSpokenLanguages(record.spoken_languages);
  const customVocabulary = optionalCustomVocabulary(record.custom_vocabulary);
  return {
    provider: record.provider,
    ...(liveEngine ? { liveEngine } : {}),
    computerId: optionalString(record.computer_id),
    modelId: optionalString(record.model_id),
    language: optionalString(record.language),
    ...(spokenLanguages ? { spokenLanguages } : {}),
    ...(customVocabulary ? { customVocabulary } : {}),
    useGpu: typeof record.use_gpu === "boolean" ? record.use_gpu : undefined,
    keepLoadedSeconds,
    tenantId: optionalString(record.tenant_id),
    ownerActorId: optionalString(record.owner_actor_id),
    ...(meetingCoachEnabled !== undefined ? { meetingCoachEnabled } : {}),
    ...(meetingCoachScopeKey ? { meetingCoachScopeKey } : {}),
    ...(meetingCoachOwnerAccountId ? { meetingCoachOwnerAccountId } : {}),
    ...(tts ? { tts } : {}),
  };
}
