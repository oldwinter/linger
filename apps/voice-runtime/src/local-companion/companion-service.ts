import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";
import { z } from "zod";

import {
  BriefingPodcastProducer,
  CommutePlaybackController,
  type BargeInHandoffPayload,
  type BriefingPodcastManifest,
  type LocalJsonLlmClient,
  type PlaybackState,
} from "./briefing-podcast.js";
import {
  assertLoopbackEndpoint,
  createVoiceCompanionLogger,
  fetchLoopbackWithLimit,
  hasAsciiControlChars,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  parseSafeJson,
  sanitizeErrorForLog,
  VoiceCompanionError,
} from "./loopback.js";
import {
  DJ_EVENT_KINDS,
  composeBotFmDjDropText,
  detectTextLocale,
  type BotFmDjEventKind,
} from "./negative-persona.js";
import {
  MeetingCoachEngine,
  type CoachCard,
  type CoachCardCategory,
  type CoachChunkResult,
  type MeetingCoachOptions,
  type MeetingCoachStateSnapshot,
} from "./meeting-coach.js";
import {
  MAX_REFERENCE_AUDIO_BYTES,
  parseWavPcm,
  VOICE_PROFILE_ROLES,
  VoiceCloneRegistry,
  type LocalVoiceCloneTtsAdapter,
  type VoiceProfile,
  type VoiceProfileRole,
  type VoiceRegistrySnapshot,
  type VoiceRoleAssignments,
} from "./voice-clone.js";

export const VOICE_COMPANION_BASE_PATH = "/v1/voice-companion";
const MAX_HTTP_BODY_BYTES = Math.ceil(MAX_REFERENCE_AUDIO_BYTES * 1.4) + 65_536;
const MAX_JSON_CONTROL_BODY_BYTES = 1 * 1024 * 1024;
export const MAX_TRANSCRIBE_AUDIO_BYTES = 12 * 1024 * 1024;
export const MAX_TRANSCRIBE_AUDIO_DURATION_SEC = 60;
export const DEFAULT_BOT_FM_DJ_COOLDOWN_MS = 90_000;
export const DEFAULT_MAX_CACHED_BRIEFINGS = 3;
export const DEFAULT_MAX_CACHED_AUDIO_BYTES = 64 * 1024 * 1024;
const DEFAULT_ASR_TRANSCRIBE_TIMEOUT_MS = 30_000;
const MAX_ASR_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_BASE64_REFERENCE_AUDIO_CHARS =
  Math.ceil((MAX_REFERENCE_AUDIO_BYTES * 4) / 3) + 64;
const MAX_BASE64_TRANSCRIBE_AUDIO_CHARS =
  Math.ceil((MAX_TRANSCRIBE_AUDIO_BYTES * 4) / 3) + 64;
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;
const COMPANION_HEADERS_TIMEOUT_MS = 15_000;
const COMPANION_REQUEST_TIMEOUT_MS = 120_000;
const COMPANION_KEEP_ALIVE_TIMEOUT_MS = 10_000;
const COMPANION_MAX_HEADERS_COUNT = 100;
const COMPANION_MAX_CONNECTIONS = 64;

export interface CompanionHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  readonly requestId?: string;
  readonly authorization?: string;
}

export interface CompanionHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface VoiceCompanionHealthView {
  readonly status: "ok";
  readonly localOnly: true;
  readonly cloudUploadBlocked: true;
  readonly asrEndpointHost: string;
  readonly ttsEndpointHost: string | null;
  readonly llmEndpointHost: string | null;
  readonly voiceProfileCount: number;
  readonly hasActiveBriefing: boolean;
  readonly meetingCoachQuietMode: boolean;
}

export interface BriefingSessionView {
  readonly manifest: BriefingPodcastManifest;
  readonly playback: PlaybackState;
}

export interface VoiceCompanionServiceOptions {
  readonly storageDir: string;
  readonly asrEndpointUrl: string;
  readonly llmClient?: LocalJsonLlmClient;
  readonly ttsAdapter?: LocalVoiceCloneTtsAdapter;
  readonly fetchImpl?: typeof fetch;
  readonly djCooldownMs?: number;
  readonly asrTimeoutMs?: number;
  readonly maxCachedBriefings?: number;
  readonly maxCachedAudioBytes?: number;
  readonly meetingCoachOptions?: Omit<
    MeetingCoachOptions,
    "asrEndpointUrl" | "llmClient" | "logger"
  >;
  readonly authToken?: string;
  readonly now?: () => Date;
  readonly logger?: JsonLogger;
}

const registerVoiceBodySchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  role: z.enum(VOICE_PROFILE_ROLES),
  audioWavBase64: z.string().min(44).max(MAX_BASE64_REFERENCE_AUDIO_CHARS),
  activateForRole: z.boolean().optional(),
  referenceTranscript: z.string().max(1_000).optional(),
});

const assignRoleBodySchema = z.object({
  profileId: z.string().trim().min(1).max(64).nullable(),
});

const generateBriefingBodySchema = z.object({
  style: z.enum(["solo", "duo"]).optional(),
  targetDurationSec: z.number().finite().optional(),
  hostProfileId: z.string().trim().min(1).max(64).nullable().optional(),
  coHostProfileId: z.string().trim().min(1).max(64).nullable().optional(),
  anotherMeProfileId: z.string().trim().min(1).max(64).nullable().optional(),
  synthesizeAudio: z.boolean().optional(),
  input: z.object({
    dateLabel: z.string().max(120).optional(),
    listenerName: z.string().max(120).optional(),
    locale: z.string().max(32).optional(),
    awayRecap: z
      .array(
        z.object({
          roomName: z.string().min(1).max(240),
          summary: z.string().min(1).max(1_000),
          unreadCount: z.number().int().nonnegative().optional(),
          highlightedBy: z.string().max(120).optional(),
        }),
      )
      .max(100)
      .default([]),
    calendarEvents: z
      .array(
        z.object({
          title: z.string().min(1).max(240),
          startTime: z.string().min(1).max(64),
          endTime: z.string().max(64).optional(),
          location: z.string().max(240).optional(),
          attendees: z.array(z.string().max(120)).max(100).optional(),
          notes: z.string().max(1_000).optional(),
        }),
      )
      .max(100)
      .default([]),
    meetingFollowUps: z
      .array(
        z.object({
          meetingTitle: z.string().min(1).max(240),
          action: z.string().min(1).max(1_000),
          owner: z.string().max(120).optional(),
          dueAt: z.string().max(64).optional(),
          status: z.enum(["open", "blocked", "pending_decision"]).optional(),
        }),
      )
      .max(100)
      .default([]),
    pocketNotes: z
      .array(
        z.object({
          id: z.string().max(128).optional(),
          title: z.string().max(240).optional(),
          content: z.string().min(1).max(2_000),
          createdAt: z.string().max(64).optional(),
        }),
      )
      .max(100)
      .default([]),
    highlights: z
      .array(
        z.object({
          source: z.string().min(1).max(240),
          summary: z.string().min(1).max(1_000),
          importance: z.enum(["high", "normal"]).optional(),
        }),
      )
      .max(100)
      .default([]),
  }),
});

const playbackCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("play") }),
  z.object({ action: z.literal("pause") }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("next_chapter") }),
  z.object({ action: z.literal("previous_chapter") }),
  z.object({ action: z.literal("seek"), positionMs: z.number().finite() }),
  z.object({
    action: z.literal("chapter"),
    chapterIndex: z.number().int().nonnegative(),
  }),
  z.object({ action: z.literal("rate"), playbackRate: z.number().finite() }),
  z.object({
    action: z.literal("barge_in"),
    utterance: z.string().trim().min(1).max(1_000),
  }),
  z.object({
    action: z.literal("complete_handoff"),
    resume: z.boolean().optional(),
    rewindMs: z.number().int().nonnegative().optional(),
  }),
]);

const ingestChunkBodySchema = z.object({
  id: z.string().max(80).optional(),
  speaker: z.string().trim().min(1).max(80),
  text: z.string().trim().min(1).max(2_000),
  timestampMs: z.number().finite().nonnegative(),
  isFinal: z.boolean().optional(),
  confidence: z.number().min(0).max(1).optional(),
});

const coachModeBodySchema = z.object({
  quietMode: z.boolean(),
});

const pinCardBodySchema = z.object({
  pinned: z.boolean(),
});

const transcribeAudioBodySchema = z.object({
  audio_wav_base64: z
    .string()
    .trim()
    .min(44)
    .max(MAX_BASE64_TRANSCRIBE_AUDIO_CHARS),
  language: z.string().trim().min(1).max(32).optional(),
  mime_type: z.string().trim().min(1).max(128).optional(),
});

const djSpeakBodySchema = z.object({
  event_kind: z.enum(DJ_EVENT_KINDS),
  actor_name: z.string().trim().min(1).max(120).optional(),
  summary: z.string().trim().min(1).max(1_000),
  locale: z.string().trim().min(1).max(32).optional(),
  room_name: z.string().trim().min(1).max(240).optional(),
});

const DJ_COOLDOWN_BYPASS_KINDS: ReadonlySet<BotFmDjEventKind> = new Set([
  "needs_you",
  "briefing_ack",
  "briefing_excerpt",
]);

function parseSingleByteRange(
  headerValue: string,
  totalBytes: number,
): { readonly start: number; readonly end: number } | null {
  if (totalBytes <= 0) return null;
  const trimmed = headerValue.trim();
  if (!/^bytes=/iu.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  // RFC 9110 single byte range only (multi-range comma specs are rejected).
  if (!spec || spec.includes(",")) return null;
  const match = /^(\d*)-(\d*)$/u.exec(spec);
  if (!match) return null;
  const startStr = match[1] ?? "";
  const endStr = match[2] ?? "";
  if (!startStr && !endStr) return null;

  if (!startStr) {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    const start = Math.max(0, totalBytes - suffixLength);
    return { start, end: totalBytes - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
    return null;
  }

  if (!endStr) {
    return { start, end: totalBytes - 1 };
  }

  const rawEnd = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return null;
  }
  return { start, end: Math.min(rawEnd, totalBytes - 1) };
}

function resolveAsrTranscribeUrl(rawEndpoint: string): string {
  const validated = assertLoopbackEndpoint(rawEndpoint, {
    label: "local ASR endpoint",
  });
  const trimmedPath = validated.pathname.replace(/\/+$/u, "");
  if (trimmedPath.endsWith("/v1/audio/transcriptions")) {
    return validated.toString();
  }
  const normalizedBase = validated.toString().replace(/\/+$/u, "");
  return `${normalizedBase}/v1/audio/transcriptions`;
}

function stripBriefingAudio(
  manifest: BriefingPodcastManifest,
): BriefingPodcastManifest {
  return {
    ...manifest,
    chapters: manifest.chapters.map((chapter) => {
      const { audioBase64: _omitted, ...rest } = chapter;
      return rest;
    }),
  };
}

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: result.error.issues
        .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
        .join("; "),
    });
  }
  return result.data;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): CompanionHttpResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
    body,
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  details?: Readonly<Record<string, unknown>>,
  extraHeaders?: Readonly<Record<string, string>>,
): CompanionHttpResponse {
  return jsonResponse(
    status,
    {
      error: {
        code,
        message,
        request_id: requestId,
        ...(details !== undefined ? { details } : {}),
      },
    },
    extraHeaders,
  );
}

function safeDecodePathSegment(raw: string, maxLength = 128): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch (cause) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: "Malformed percent-encoding in request path.",
      cause,
    });
  }
  if (
    decoded.length === 0 ||
    decoded.length > maxLength ||
    hasAsciiControlChars(decoded)
  ) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: "Invalid path segment in request.",
    });
  }
  return decoded;
}

function decodeBase64Strict(
  raw: string,
  maxDecodedBytes: number,
  label: string,
): Buffer {
  const normalized = raw.replace(/\s+/gu, "");
  if (
    normalized.length === 0 ||
    normalized.length % 4 !== 0 ||
    !STRICT_BASE64_PATTERN.test(normalized)
  ) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: `${label} must be valid base64-encoded audio.`,
    });
  }
  const padding = normalized.endsWith("==")
    ? 2
    : normalized.endsWith("=")
      ? 1
      : 0;
  const decodedLength = (normalized.length * 3) / 4 - padding;
  if (decodedLength > maxDecodedBytes) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      statusCode: 413,
      message: `${label} exceeds maximum ${Math.round(maxDecodedBytes / (1024 * 1024))} MiB decoded size limit.`,
    });
  }
  const buffer = Buffer.from(normalized, "base64");
  if (buffer.byteLength > maxDecodedBytes) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      statusCode: 413,
      message: `${label} exceeds maximum ${Math.round(maxDecodedBytes / (1024 * 1024))} MiB decoded size limit.`,
    });
  }
  return buffer;
}

function isJsonContentType(header: string | readonly string[]): boolean {
  if (typeof header !== "string") return false;
  const mediaType = header.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

function sanitizeRequestId(
  header: string | readonly string[] | undefined,
): string {
  if (typeof header === "string") {
    const trimmed = header.trim();
    if (SAFE_REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return randomUUID();
}

function isVoiceProfileRole(value: string): value is VoiceProfileRole {
  return (VOICE_PROFILE_ROLES as readonly string[]).includes(value);
}

/**
 * Facade combining local voice cloning, commute daily briefing podcasts, and
 * the private live meeting coach behind a single Wave-2 mountable HTTP/service API.
 */
export class VoiceCompanionService {
  readonly voices: VoiceCloneRegistry;
  readonly briefings: BriefingPodcastProducer;
  readonly meetingCoach: MeetingCoachEngine;
  readonly #asrEndpointUrl: string;
  readonly #ttsAdapter?: LocalVoiceCloneTtsAdapter;
  readonly #fetchImpl: typeof fetch;
  readonly #djCooldownMs: number;
  readonly #asrTimeoutMs: number;
  readonly #maxCachedBriefings: number;
  readonly #maxCachedAudioBytes: number;
  readonly #authToken?: string;
  readonly #now: () => Date;
  readonly #logger: JsonLogger;
  readonly #playbackByBriefingId = new Map<string, CommutePlaybackController>();
  readonly #chapterAudioByBriefingId = new Map<string, Map<number, Buffer>>();
  readonly #audioBytesByBriefingId = new Map<string, number>();
  #totalCachedAudioBytes = 0;
  #latestBriefingId: string | null = null;
  #lastDjDropAtMs: number | null = null;

  constructor(options: VoiceCompanionServiceOptions) {
    this.#asrEndpointUrl = assertLoopbackEndpoint(options.asrEndpointUrl, {
      label: "local ASR endpoint",
    }).toString();
    if (options.ttsAdapter) {
      assertLoopbackEndpoint(options.ttsAdapter.endpointUrl, {
        label: "local TTS endpoint",
      });
    }
    if (
      options.authToken !== undefined &&
      options.authToken.trim().length === 0
    ) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "VoiceCompanionService authToken must be non-empty when set.",
      });
    }
    this.#ttsAdapter = options.ttsAdapter;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#djCooldownMs = options.djCooldownMs ?? DEFAULT_BOT_FM_DJ_COOLDOWN_MS;
    this.#asrTimeoutMs =
      options.asrTimeoutMs ?? DEFAULT_ASR_TRANSCRIBE_TIMEOUT_MS;
    this.#maxCachedBriefings = Math.max(
      1,
      Math.floor(options.maxCachedBriefings ?? DEFAULT_MAX_CACHED_BRIEFINGS),
    );
    this.#maxCachedAudioBytes = Math.max(
      1,
      Math.floor(options.maxCachedAudioBytes ?? DEFAULT_MAX_CACHED_AUDIO_BYTES),
    );
    this.#now = options.now ?? (() => new Date());
    this.#logger =
      options.logger ?? createVoiceCompanionLogger("voice-companion-service");
    this.#authToken = options.authToken;

    this.voices = new VoiceCloneRegistry({
      storageDir: options.storageDir,
      ttsAdapter: options.ttsAdapter,
      now: this.#now,
      logger: this.#logger.child({ module: "voice-clone" }),
    });
    this.briefings = new BriefingPodcastProducer({
      voiceRegistry: this.voices,
      llmClient: options.llmClient,
      ttsAdapter: options.ttsAdapter,
      now: this.#now,
      logger: this.#logger.child({ module: "briefing-podcast" }),
    });
    this.meetingCoach = new MeetingCoachEngine({
      ...options.meetingCoachOptions,
      asrEndpointUrl: options.asrEndpointUrl,
      llmClient: options.llmClient,
      logger: this.#logger.child({ module: "meeting-coach" }),
    });
  }

  isAuthorized(authorizationHeader: string | undefined): boolean {
    if (this.#authToken === undefined) return true;
    return hasBearerToken(authorizationHeader, this.#authToken);
  }

  async getHealth(): Promise<VoiceCompanionHealthView> {
    const profiles = await this.voices.listProfiles();
    const privacy = this.meetingCoach.getPrivacyStatus();
    const ttsEndpointHost = this.#ttsAdapter
      ? new URL(this.#ttsAdapter.endpointUrl).host
      : null;
    return {
      status: "ok",
      localOnly: privacy.localOnly,
      cloudUploadBlocked: privacy.cloudUploadBlocked,
      asrEndpointHost: privacy.asrEndpointHost,
      ttsEndpointHost,
      llmEndpointHost: privacy.llmEndpointHost,
      voiceProfileCount: profiles.length,
      hasActiveBriefing: this.#latestBriefingId !== null,
      meetingCoachQuietMode: this.meetingCoach.isQuietMode(),
    };
  }

  getLatestBriefing(
    options: { readonly includeAudio?: boolean } = {},
  ): BriefingSessionView | null {
    if (!this.#latestBriefingId) return null;
    const briefingId = this.#latestBriefingId;
    const controller = this.#playbackByBriefingId.get(briefingId);
    if (!controller) return null;
    this.#touchBriefingCache(briefingId);
    const includeAudio = options.includeAudio ?? true;
    const audioByChapter = includeAudio
      ? this.#chapterAudioByBriefingId.get(briefingId)
      : undefined;
    const manifest: BriefingPodcastManifest = includeAudio
      ? {
          ...controller.manifest,
          chapters: controller.manifest.chapters.map((chapter) => {
            const buf = audioByChapter?.get(chapter.index);
            if (!buf || buf.byteLength === 0) return chapter;
            return {
              ...chapter,
              audioBase64: buf.toString("base64"),
            };
          }),
        }
      : controller.manifest;
    return {
      manifest,
      playback: controller.getState(),
    };
  }

  getChapterAudioBuffer(briefingId: string, chapterIndex: number): Buffer {
    const resolvedId =
      briefingId === "latest" ? this.#latestBriefingId : briefingId;
    if (!resolvedId) {
      throw new VoiceCompanionError({
        code: "not_found",
        message: `Briefing session "${briefingId}" was not found.`,
        details: { briefing_id: briefingId },
      });
    }
    const controller = this.getPlaybackController(resolvedId);
    if (
      !Number.isInteger(chapterIndex) ||
      chapterIndex < 0 ||
      chapterIndex >= controller.manifest.chapters.length
    ) {
      throw new VoiceCompanionError({
        code: "not_found",
        message: `Chapter ${chapterIndex} was not found in briefing "${resolvedId}".`,
        details: { briefing_id: resolvedId, chapter_index: chapterIndex },
      });
    }

    const audioByChapter = this.#chapterAudioByBriefingId.get(resolvedId);
    const cached = audioByChapter?.get(chapterIndex);
    if (cached && cached.byteLength > 0) {
      return cached;
    }

    throw new VoiceCompanionError({
      code: "not_found",
      message: `Chapter ${chapterIndex} in briefing "${resolvedId}" has no synthesized audio.`,
      details: { briefing_id: resolvedId, chapter_index: chapterIndex },
    });
  }

  #touchBriefingCache(briefingId: string): void {
    const controller = this.#playbackByBriefingId.get(briefingId);
    if (controller) {
      this.#playbackByBriefingId.delete(briefingId);
      this.#playbackByBriefingId.set(briefingId, controller);
    }
    const audio = this.#chapterAudioByBriefingId.get(briefingId);
    if (audio) {
      this.#chapterAudioByBriefingId.delete(briefingId);
      this.#chapterAudioByBriefingId.set(briefingId, audio);
    }
    const bytes = this.#audioBytesByBriefingId.get(briefingId);
    if (bytes !== undefined) {
      this.#audioBytesByBriefingId.delete(briefingId);
      this.#audioBytesByBriefingId.set(briefingId, bytes);
    }
  }

  #deleteBriefingCacheEntry(briefingId: string): void {
    this.#playbackByBriefingId.delete(briefingId);
    this.#chapterAudioByBriefingId.delete(briefingId);
    const bytes = this.#audioBytesByBriefingId.get(briefingId) ?? 0;
    this.#audioBytesByBriefingId.delete(briefingId);
    this.#totalCachedAudioBytes = Math.max(
      0,
      this.#totalCachedAudioBytes - bytes,
    );
    if (this.#latestBriefingId === briefingId) {
      let newest: string | null = null;
      for (const id of this.#playbackByBriefingId.keys()) {
        newest = id;
      }
      this.#latestBriefingId = newest;
    }
  }

  #storeBriefingCache(
    manifest: BriefingPodcastManifest,
  ): CommutePlaybackController {
    if (this.#playbackByBriefingId.has(manifest.id)) {
      this.#deleteBriefingCacheEntry(manifest.id);
    }

    // Store decoded chapter WAV buffers once and strip redundant audioBase64
    // strings from the long-lived playback controller manifest.
    const chapterAudio = new Map<number, Buffer>();
    let briefingBytes = 0;
    for (const chapter of manifest.chapters) {
      if (chapter.audioBase64) {
        const wavBuffer = Buffer.from(chapter.audioBase64, "base64");
        if (wavBuffer.byteLength > 0) {
          chapterAudio.set(chapter.index, wavBuffer);
          briefingBytes += wavBuffer.byteLength;
        }
      }
    }

    const strippedManifest = stripBriefingAudio(manifest);
    const controller = new CommutePlaybackController(strippedManifest, {
      nowMs: () => this.#now().getTime(),
    });

    this.#playbackByBriefingId.set(manifest.id, controller);
    this.#chapterAudioByBriefingId.set(manifest.id, chapterAudio);
    this.#audioBytesByBriefingId.set(manifest.id, briefingBytes);
    this.#totalCachedAudioBytes += briefingBytes;
    this.#latestBriefingId = manifest.id;

    // Enforce bounded LRU entry count and total cached audio byte budget.
    for (const candidateId of Array.from(this.#playbackByBriefingId.keys())) {
      if (candidateId === manifest.id) {
        break;
      }
      if (
        this.#playbackByBriefingId.size <= this.#maxCachedBriefings &&
        this.#totalCachedAudioBytes <= this.#maxCachedAudioBytes
      ) {
        break;
      }
      this.#deleteBriefingCacheEntry(candidateId);
    }

    // If a single briefing exceeds the byte budget on its own, trim excess
    // chapter buffers from the tail so total resident audio never exceeds cap.
    if (this.#totalCachedAudioBytes > this.#maxCachedAudioBytes) {
      const chaptersDesc = Array.from(chapterAudio.keys()).sort(
        (a, b) => b - a,
      );
      for (const chapterIdx of chaptersDesc) {
        if (this.#totalCachedAudioBytes <= this.#maxCachedAudioBytes) {
          break;
        }
        const removed = chapterAudio.get(chapterIdx);
        if (removed) {
          chapterAudio.delete(chapterIdx);
          briefingBytes = Math.max(0, briefingBytes - removed.byteLength);
          this.#totalCachedAudioBytes = Math.max(
            0,
            this.#totalCachedAudioBytes - removed.byteLength,
          );
        }
      }
      this.#audioBytesByBriefingId.set(manifest.id, briefingBytes);
    }

    return controller;
  }

  async transcribeAudioClip(input: {
    readonly audioWavBase64: string;
    readonly language?: string;
    readonly mimeType?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly transcript: string;
    readonly duration_ms: number;
    readonly language?: string;
  }> {
    const wavBuffer = decodeBase64Strict(
      input.audioWavBase64,
      MAX_TRANSCRIBE_AUDIO_BYTES,
      "Audio clip",
    );

    const parsed = parseWavPcm(wavBuffer);
    if (parsed.durationSec > MAX_TRANSCRIBE_AUDIO_DURATION_SEC) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        statusCode: 413,
        message: `Audio clip exceeds maximum ${MAX_TRANSCRIBE_AUDIO_DURATION_SEC}s duration limit.`,
        details: { duration_sec: Number(parsed.durationSec.toFixed(2)) },
      });
    }

    const targetUrl = resolveAsrTranscribeUrl(this.#asrEndpointUrl);
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array(wavBuffer)], {
        type: input.mimeType ?? "audio/wav",
      }),
      "clip.wav",
    );
    form.append("model", "default");
    if (input.language && input.language.toLowerCase() !== "auto") {
      form.append("language", input.language);
    }
    form.append("response_format", "json");

    const { response, body } = await fetchLoopbackWithLimit({
      url: targetUrl,
      label: "local ASR endpoint",
      errorCode: "local_asr_failed",
      failureStatusCode: 503,
      init: {
        method: "POST",
        body: form,
      },
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#asrTimeoutMs,
      maxResponseBytes: MAX_ASR_RESPONSE_BYTES,
      callerSignal: input.signal,
      onUnreachable: (endpointHost) => {
        this.#logger.log("warn", "voice_companion.local_asr_unreachable", {
          endpoint_host: endpointHost,
        });
      },
    });

    if (!response.ok) {
      throw new VoiceCompanionError({
        code: "local_asr_failed",
        statusCode: 503,
        message: `Local ASR transcription failed with HTTP ${response.status}.`,
        details: { status: response.status },
      });
    }

    const payload = parseSafeJson(body.toString("utf8"), {
      code: "local_asr_failed",
      statusCode: 503,
      message: "Local ASR endpoint returned invalid JSON.",
    });

    const parsedPayload = z
      .object({
        text: z.string().optional(),
        transcript: z.string().optional(),
        language: z.string().optional(),
      })
      .safeParse(payload);
    if (
      !parsedPayload.success ||
      (parsedPayload.data.text === undefined &&
        parsedPayload.data.transcript === undefined)
    ) {
      throw new VoiceCompanionError({
        code: "local_asr_failed",
        statusCode: 503,
        message: "Local ASR endpoint returned an unexpected payload.",
      });
    }

    const transcript = (
      parsedPayload.data.text ??
      parsedPayload.data.transcript ??
      ""
    ).trim();
    const detectedLanguage =
      parsedPayload.data.language?.trim() || input.language?.trim();
    const durationMs = Math.max(0, Math.round(parsed.durationSec * 1_000));
    return {
      transcript,
      duration_ms: durationMs,
      ...(detectedLanguage ? { language: detectedLanguage } : {}),
    };
  }

  async speakDjDrop(input: {
    readonly eventKind: BotFmDjEventKind;
    readonly actorName?: string;
    readonly summary: string;
    readonly locale?: string;
    readonly roomName?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly text: string;
    readonly audio_base64?: string;
    readonly content_type?: "audio/wav";
    readonly duration_ms?: number;
    readonly skipped_reason?: string;
  }> {
    const text = composeBotFmDjDropText({
      eventKind: input.eventKind,
      actorName: input.actorName,
      summary: input.summary,
      locale: input.locale,
      roomName: input.roomName,
    });
    if (!text) return { text, skipped_reason: "empty_excerpt" };
    const locale = detectTextLocale(text, input.locale);
    const nowMs = this.#now().getTime();
    const bypassCooldown = DJ_COOLDOWN_BYPASS_KINDS.has(input.eventKind);

    if (
      !bypassCooldown &&
      this.#lastDjDropAtMs !== null &&
      nowMs - this.#lastDjDropAtMs < this.#djCooldownMs
    ) {
      return {
        text,
        skipped_reason: "cooldown_active",
      };
    }

    if (!bypassCooldown) {
      this.#lastDjDropAtMs = nowMs;
    }

    if (!this.#ttsAdapter) {
      return {
        text,
        skipped_reason: "tts_unavailable",
      };
    }

    let voiceProfileId: string | undefined;
    let referenceAudioPath: string | undefined;
    try {
      const assigned =
        (await this.voices.getAssignedProfile("another_me")) ??
        (await this.voices.getAssignedProfile("podcast_host"));
      voiceProfileId = assigned?.id;
      referenceAudioPath = assigned?.referenceAudioPath;
    } catch {
      // Best-effort profile lookup; fall back to default TTS voice.
    }

    try {
      if (voiceProfileId) {
        referenceAudioPath =
          await this.voices.assertReferenceAudioReadable(voiceProfileId);
      }
      const synthesized = await this.#ttsAdapter.synthesize({
        text,
        voiceProfileId,
        speakerRole: "another_me",
        referenceAudioPath,
        language: locale,
        signal: input.signal,
      });
      return {
        text,
        audio_base64: synthesized.wavAudio.toString("base64"),
        content_type: synthesized.contentType,
        duration_ms: Math.max(1, Math.round(synthesized.durationMs)),
      };
    } catch (error) {
      if (
        error instanceof VoiceCompanionError &&
        error.code === "privacy_non_loopback_endpoint"
      ) {
        throw error;
      }
      const skippedReason =
        error instanceof VoiceCompanionError &&
        error.code === "reference_audio_unavailable"
          ? "reference_audio_unavailable"
          : "tts_unavailable";
      this.#logger.log("warn", "voice_companion.dj_speak_tts_unavailable", {
        event_kind: input.eventKind,
        skipped_reason: skippedReason,
        error: sanitizeErrorForLog(error, [this.#authToken]),
      });
      return { text, skipped_reason: skippedReason };
    }
  }

  getPlaybackController(briefingId: string): CommutePlaybackController {
    const controller = this.#playbackByBriefingId.get(briefingId);
    if (!controller) {
      throw new VoiceCompanionError({
        code: "not_found",
        message: `Briefing session "${briefingId}" was not found.`,
        details: { briefing_id: briefingId },
      });
    }
    this.#touchBriefingCache(briefingId);
    return controller;
  }

  /**
   * Framework-agnostic HTTP router for Wave-2 mounting in node-services,
   * TeamHub relay, or standalone loopback companion listeners.
   */
  async handleHttpRequest(
    request: CompanionHttpRequest,
  ): Promise<CompanionHttpResponse> {
    const requestId = request.requestId ?? randomUUID();
    const method = request.method.toUpperCase();
    const normalizedPath = request.path.replace(/\/+$/u, "") || "/";

    if (!this.isAuthorized(request.authorization)) {
      return errorResponse(
        401,
        "unauthorized",
        "Missing or invalid voice companion authorization token.",
        requestId,
        undefined,
        { "www-authenticate": "Bearer" },
      );
    }

    try {
      // GET /v1/voice-companion/health
      if (
        method === "GET" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/health`
      ) {
        const health = await this.getHealth();
        return jsonResponse(200, health);
      }

      // GET /v1/voice-companion/voices
      if (
        method === "GET" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/voices`
      ) {
        const snapshot: VoiceRegistrySnapshot = await this.voices.getSnapshot();
        return jsonResponse(200, snapshot);
      }

      // POST /v1/voice-companion/voices
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/voices`
      ) {
        const body = parseOrThrow(registerVoiceBodySchema, request.body);
        const wavAudio = decodeBase64Strict(
          body.audioWavBase64,
          MAX_REFERENCE_AUDIO_BYTES,
          "Reference audio",
        );
        const profile: VoiceProfile = await this.voices.registerProfile({
          id: body.id,
          name: body.name,
          role: body.role,
          wavAudio,
          activateForRole: body.activateForRole,
          referenceTranscript: body.referenceTranscript,
        });
        const assignments = await this.voices.getRoleAssignments();
        return jsonResponse(201, { profile, assignments });
      }

      // PUT /v1/voice-companion/voices/assignments/:role
      const assignMatch = new RegExp(
        `^${VOICE_COMPANION_BASE_PATH}/voices/assignments/([^/]+)$`,
        "u",
      ).exec(normalizedPath);
      if (method === "PUT" && assignMatch?.[1]) {
        const role = safeDecodePathSegment(assignMatch[1], 64);
        if (!isVoiceProfileRole(role)) {
          throw new VoiceCompanionError({
            code: "invalid_input",
            message: `Unknown voice role "${role}".`,
          });
        }
        const body = parseOrThrow(assignRoleBodySchema, request.body);
        const assignments: VoiceRoleAssignments = await this.voices.assignRole(
          role,
          body.profileId,
        );
        return jsonResponse(200, { assignments });
      }

      // DELETE /v1/voice-companion/voices/:id
      const deleteVoiceMatch = new RegExp(
        `^${VOICE_COMPANION_BASE_PATH}/voices/([^/]+)$`,
        "u",
      ).exec(normalizedPath);
      if (method === "DELETE" && deleteVoiceMatch?.[1]) {
        const id = safeDecodePathSegment(deleteVoiceMatch[1], 64);
        const deleted = await this.voices.deleteProfile(id);
        if (!deleted) {
          throw new VoiceCompanionError({
            code: "not_found",
            message: `Voice profile "${id}" was not found.`,
          });
        }
        const assignments = await this.voices.getRoleAssignments();
        return jsonResponse(200, { deleted: true, id, assignments });
      }

      // POST /v1/voice-companion/briefings/generate
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/briefings/generate`
      ) {
        const body = parseOrThrow(generateBriefingBodySchema, request.body);
        const manifest = await this.briefings.produce({
          input: body.input,
          style: body.style,
          targetDurationSec: body.targetDurationSec,
          hostProfileId: body.hostProfileId,
          coHostProfileId: body.coHostProfileId,
          anotherMeProfileId: body.anotherMeProfileId,
          synthesizeAudio: body.synthesizeAudio,
        });
        const controller = this.#storeBriefingCache(manifest);
        return jsonResponse(201, {
          manifest,
          playback: controller.getState(),
        });
      }

      // GET /v1/voice-companion/briefings/latest
      if (
        method === "GET" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/briefings/latest`
      ) {
        const rawIncludeAudio = request.query?.includeAudio
          ?.trim()
          .toLowerCase();
        const includeAudio =
          rawIncludeAudio !== "false" && rawIncludeAudio !== "0";
        const latest = this.getLatestBriefing({ includeAudio });
        return jsonResponse(200, { briefing: latest });
      }

      // GET /v1/voice-companion/briefings/:briefingId/chapters/:chapterIndex/audio
      const chapterAudioMatch = new RegExp(
        `^${VOICE_COMPANION_BASE_PATH}/briefings/([^/]+)/chapters/([^/]+)/audio$`,
        "u",
      ).exec(normalizedPath);
      if (method === "GET" && chapterAudioMatch?.[1] && chapterAudioMatch[2]) {
        const briefingId = safeDecodePathSegment(chapterAudioMatch[1], 128);
        const rawChapterIndex = safeDecodePathSegment(chapterAudioMatch[2], 16);
        if (!/^\d+$/u.test(rawChapterIndex)) {
          throw new VoiceCompanionError({
            code: "invalid_input",
            message: `Chapter index "${rawChapterIndex}" must be a non-negative integer.`,
          });
        }
        const chapterIndex = Number.parseInt(rawChapterIndex, 10);
        const wavBuffer = this.getChapterAudioBuffer(briefingId, chapterIndex);
        const totalBytes = wavBuffer.byteLength;
        const rangeHeader = request.headers?.range?.trim();

        if (!rangeHeader) {
          return {
            status: 200,
            headers: {
              "content-type": "audio/wav",
              "accept-ranges": "bytes",
              "content-length": String(totalBytes),
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
            body: wavBuffer,
          };
        }

        const parsedRange = parseSingleByteRange(rangeHeader, totalBytes);
        if (!parsedRange) {
          return {
            status: 416,
            headers: {
              "accept-ranges": "bytes",
              "content-range": `bytes */${totalBytes}`,
              "content-length": "0",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
            body: undefined,
          };
        }

        const slice = wavBuffer.subarray(
          parsedRange.start,
          parsedRange.end + 1,
        );
        return {
          status: 206,
          headers: {
            "content-type": "audio/wav",
            "accept-ranges": "bytes",
            "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${totalBytes}`,
            "content-length": String(slice.byteLength),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
          body: slice,
        };
      }

      // POST /v1/voice-companion/audio/transcribe
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/audio/transcribe`
      ) {
        const body = parseOrThrow(transcribeAudioBodySchema, request.body);
        const result = await this.transcribeAudioClip({
          audioWavBase64: body.audio_wav_base64,
          language: body.language,
          mimeType: body.mime_type,
        });
        return jsonResponse(200, result);
      }

      // POST /v1/voice-companion/dj/speak
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/dj/speak`
      ) {
        const body = parseOrThrow(djSpeakBodySchema, request.body);
        const result = await this.speakDjDrop({
          eventKind: body.event_kind,
          actorName: body.actor_name,
          summary: body.summary,
          locale: body.locale,
          roomName: body.room_name,
        });
        return jsonResponse(200, result);
      }

      // POST /v1/voice-companion/briefings/:id/playback
      const playbackMatch = new RegExp(
        `^${VOICE_COMPANION_BASE_PATH}/briefings/([^/]+)/playback$`,
        "u",
      ).exec(normalizedPath);
      if (method === "POST" && playbackMatch?.[1]) {
        const briefingId = safeDecodePathSegment(playbackMatch[1], 128);
        const controller = this.getPlaybackController(briefingId);
        const command = parseOrThrow(playbackCommandSchema, request.body);
        let handoff: BargeInHandoffPayload | undefined;
        let playback: PlaybackState;

        switch (command.action) {
          case "play":
            playback = controller.play();
            break;
          case "pause":
            playback = controller.pause();
            break;
          case "resume":
            playback = controller.resume();
            break;
          case "next_chapter":
            playback = controller.nextChapter();
            break;
          case "previous_chapter":
            playback = controller.previousChapter();
            break;
          case "seek":
            playback = controller.seekToMs(command.positionMs);
            break;
          case "chapter":
            playback = controller.skipToChapter(command.chapterIndex);
            break;
          case "rate":
            playback = controller.setPlaybackRate(command.playbackRate);
            break;
          case "barge_in":
            handoff = controller.bargeIn({ utterance: command.utterance });
            playback = controller.getState();
            break;
          case "complete_handoff":
            playback = controller.completeHandoff({
              resume: command.resume,
              rewindMs: command.rewindMs,
            });
            break;
        }
        return jsonResponse(200, {
          playback,
          ...(handoff !== undefined ? { handoff } : {}),
        });
      }

      // GET /v1/voice-companion/meeting-coach/state
      if (
        method === "GET" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`
      ) {
        const state: MeetingCoachStateSnapshot = this.meetingCoach.getState();
        const category = request.query?.category;
        if (
          category === "jargon_gloss" ||
          category === "key_figure" ||
          category === "commitment_or_risk"
        ) {
          const filtered: CoachCardCategory = category;
          return jsonResponse(200, {
            ...state,
            cards: this.meetingCoach.getCards(filtered),
          });
        }
        return jsonResponse(200, state);
      }

      // POST /v1/voice-companion/meeting-coach/chunks
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`
      ) {
        const body = parseOrThrow(ingestChunkBodySchema, request.body);
        const result: CoachChunkResult =
          await this.meetingCoach.ingestChunk(body);
        return jsonResponse(200, result);
      }

      // POST /v1/voice-companion/meeting-coach/mode
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`
      ) {
        const body = parseOrThrow(coachModeBodySchema, request.body);
        const quietMode = this.meetingCoach.setQuietMode(body.quietMode);
        return jsonResponse(200, { quietMode });
      }

      // POST /v1/voice-companion/meeting-coach/cards/:id/pin
      const pinMatch = new RegExp(
        `^${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/([^/]+)/pin$`,
        "u",
      ).exec(normalizedPath);
      if (method === "POST" && pinMatch?.[1]) {
        const cardId = safeDecodePathSegment(pinMatch[1], 128);
        const body = parseOrThrow(pinCardBodySchema, request.body);
        const card: CoachCard = this.meetingCoach.setCardPinned(
          cardId,
          body.pinned,
        );
        return jsonResponse(200, { card });
      }

      // POST /v1/voice-companion/meeting-coach/reset
      if (
        method === "POST" &&
        normalizedPath === `${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`
      ) {
        this.meetingCoach.reset();
        return jsonResponse(200, this.meetingCoach.getState());
      }

      return errorResponse(
        404,
        "not_found",
        `Route ${method} ${normalizedPath} was not found.`,
        requestId,
      );
    } catch (error) {
      if (error instanceof VoiceCompanionError) {
        return errorResponse(
          error.statusCode,
          error.code,
          error.message,
          requestId,
          error.details,
        );
      }
      this.#logger.log("error", "voice_companion.http_unhandled_error", {
        request_id: requestId,
        method,
        path: normalizedPath.slice(0, 256),
        error: sanitizeErrorForLog(error, [this.#authToken]),
      });
      return errorResponse(
        500,
        "internal_error",
        "Unexpected error processing voice companion request.",
        requestId,
      );
    }
  }
}

function maxBodyBytesForRoute(pathname: string): number {
  const normalized = pathname.replace(/\/+$/u, "") || "/";
  if (
    normalized === `${VOICE_COMPANION_BASE_PATH}/voices` ||
    normalized === `${VOICE_COMPANION_BASE_PATH}/audio/transcribe`
  ) {
    return MAX_HTTP_BODY_BYTES;
  }
  return MAX_JSON_CONTROL_BODY_BYTES;
}

async function readJsonRequestBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const contentLengthHeader = request.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    if (Array.isArray(contentLengthHeader)) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Duplicate Content-Length header is not allowed.",
        statusCode: 400,
      });
    }
    const declared = Number(contentLengthHeader.trim());
    if (!Number.isSafeInteger(declared) || declared < 0) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Invalid Content-Length header.",
        statusCode: 400,
      });
    }
    if (declared > maxBytes) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Request body exceeds maximum allowed size.",
        statusCode: 413,
      });
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Request body exceeds maximum allowed size.",
        statusCode: 413,
      });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
  if (!raw) return undefined;
  return parseSafeJson(raw, {
    code: "invalid_input",
    message: "Request body must be valid JSON.",
  });
}

function writeCompanionResponse(
  response: ServerResponse,
  result: CompanionHttpResponse,
  closeConnection = false,
): void {
  if (response.destroyed || response.headersSent || response.writableEnded) {
    return;
  }
  const headers = closeConnection
    ? { ...result.headers, connection: "close" }
    : result.headers;
  response.writeHead(result.status, headers);
  if (Buffer.isBuffer(result.body) || result.body instanceof Uint8Array) {
    response.end(result.body);
  } else if (result.body === undefined || result.body === null) {
    response.end();
  } else {
    response.end(JSON.stringify(result.body));
  }
}

/**
 * Node `http` request listener adapter for mounting `VoiceCompanionService`
 * directly onto an HTTP server in Wave 2.
 */
export function createCompanionHttpHandler(
  service: VoiceCompanionService,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request: IncomingMessage, response: ServerResponse) => {
    const requestId = sanitizeRequestId(request.headers["x-request-id"]);

    void (async () => {
      try {
        // Reject DNS rebinding / non-loopback Host headers before any processing.
        if (!isLoopbackHostHeader(request.headers.host)) {
          writeCompanionResponse(
            response,
            errorResponse(
              403,
              "privacy_non_loopback_endpoint",
              "Non-loopback Host header is rejected.",
              requestId,
            ),
            true,
          );
          return;
        }

        // Reject cross-origin requests from remote or opaque (`null`) origins.
        if (
          request.headers.origin !== undefined &&
          !isLoopbackOriginHeader(request.headers.origin)
        ) {
          writeCompanionResponse(
            response,
            errorResponse(
              403,
              "privacy_non_loopback_endpoint",
              "Cross-origin requests from non-loopback origins are rejected.",
              requestId,
            ),
            true,
          );
          return;
        }

        const rawUrl = request.url ?? "/";
        if (
          !rawUrl.startsWith("/") ||
          rawUrl.startsWith("//") ||
          hasAsciiControlChars(rawUrl)
        ) {
          writeCompanionResponse(
            response,
            errorResponse(
              400,
              "invalid_input",
              "Invalid request URL.",
              requestId,
            ),
            true,
          );
          return;
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl, "http://127.0.0.1");
        } catch {
          writeCompanionResponse(
            response,
            errorResponse(
              400,
              "invalid_input",
              "Invalid request URL.",
              requestId,
            ),
            true,
          );
          return;
        }

        // Authenticate before reading or parsing any potentially large body.
        if (!service.isAuthorized(request.headers.authorization)) {
          writeCompanionResponse(
            response,
            errorResponse(
              401,
              "unauthorized",
              "Missing or invalid voice companion authorization token.",
              requestId,
              undefined,
              { "www-authenticate": "Bearer" },
            ),
            true,
          );
          return;
        }

        const query = Object.create(null) as Record<string, string | undefined>;
        for (const [key, value] of parsedUrl.searchParams.entries()) {
          query[key] = value;
        }
        const method = (request.method ?? "GET").toUpperCase();
        const expectsBody =
          method !== "GET" && method !== "HEAD" && method !== "DELETE";
        if (
          expectsBody &&
          request.headers["content-type"] !== undefined &&
          !isJsonContentType(request.headers["content-type"])
        ) {
          writeCompanionResponse(
            response,
            errorResponse(
              415,
              "invalid_input",
              "Content-Type must be application/json.",
              requestId,
            ),
            true,
          );
          return;
        }
        const body = expectsBody
          ? await readJsonRequestBody(
              request,
              maxBodyBytesForRoute(parsedUrl.pathname),
            )
          : undefined;
        const rangeHeader = request.headers.range;
        const result = await service.handleHttpRequest({
          method,
          path: parsedUrl.pathname,
          query,
          headers: {
            ...(typeof rangeHeader === "string" ? { range: rangeHeader } : {}),
          },
          body,
          requestId,
          authorization: request.headers.authorization,
        });
        writeCompanionResponse(response, result);
      } catch (error) {
        if (response.destroyed || response.writableEnded) {
          return;
        }
        if (response.headersSent) {
          response.end();
          return;
        }
        const fallback =
          error instanceof VoiceCompanionError
            ? errorResponse(
                error.statusCode,
                error.code,
                error.message,
                requestId,
                error.details,
              )
            : errorResponse(
                500,
                "internal_error",
                "Unexpected error reading request.",
                requestId,
              );
        writeCompanionResponse(response, fallback, fallback.status === 413);
      }
    })();
  };
}

export interface CompanionHttpServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly server: Server;
  close(): Promise<void>;
}

/**
 * Starts a loopback-only (`127.0.0.1`) HTTP listener for `VoiceCompanionService`.
 */
export async function startCompanionHttpServer(
  service: VoiceCompanionService,
  options: { readonly port?: number } = {},
): Promise<CompanionHttpServerHandle> {
  const server = createServer(createCompanionHttpHandler(service));
  server.headersTimeout = COMPANION_HEADERS_TIMEOUT_MS;
  server.requestTimeout = COMPANION_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = COMPANION_KEEP_ALIVE_TIMEOUT_MS;
  server.maxHeadersCount = COMPANION_MAX_HEADERS_COUNT;
  server.maxConnections = COMPANION_MAX_CONNECTIONS;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    server,
    async close() {
      service.meetingCoach.dispose();
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections();
      server.closeAllConnections();
      await closed;
    },
  };
}
