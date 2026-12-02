import { randomUUID } from "node:crypto";

import type { JsonLogger } from "@linger/service-kit/node";
import { z } from "zod";

import {
  assertLoopbackEndpoint,
  createVoiceCompanionLogger,
  VoiceCompanionError,
} from "./loopback.js";
import {
  encodeMonoWav16,
  parseWavPcm,
  type LocalVoiceCloneTtsAdapter,
  type VoiceCloneRegistry,
  type VoiceProfile,
  type VoiceProfileRole,
} from "./voice-clone.js";

export type BriefingPodcastStyle = "solo" | "duo";

export const MIN_TARGET_DURATION_SEC = 180;
export const MAX_TARGET_DURATION_SEC = 300;
export const DEFAULT_TARGET_DURATION_SEC = 240;
export const MIN_PLAYBACK_RATE = 0.75;
export const MAX_PLAYBACK_RATE = 2.0;

const WORDS_PER_MINUTE = 150;

export interface BriefingAwayRecapItem {
  readonly roomName: string;
  readonly summary: string;
  readonly unreadCount?: number;
  readonly highlightedBy?: string;
}

export interface BriefingCalendarEvent {
  readonly title: string;
  readonly startTime: string;
  readonly endTime?: string;
  readonly location?: string;
  readonly attendees?: readonly string[];
  readonly notes?: string;
}

export interface BriefingMeetingFollowUp {
  readonly meetingTitle: string;
  readonly action: string;
  readonly owner?: string;
  readonly dueAt?: string;
  readonly status?: "open" | "blocked" | "pending_decision";
}

export interface BriefingPocketNote {
  readonly id?: string;
  readonly title?: string;
  readonly content: string;
  readonly createdAt?: string;
}

export interface BriefingHighlight {
  readonly source: string;
  readonly summary: string;
  readonly importance?: "high" | "normal";
}

export interface BriefingInput {
  readonly dateLabel?: string;
  readonly listenerName?: string;
  readonly awayRecap: readonly BriefingAwayRecapItem[];
  readonly calendarEvents: readonly BriefingCalendarEvent[];
  readonly meetingFollowUps: readonly BriefingMeetingFollowUp[];
  readonly pocketNotes: readonly BriefingPocketNote[];
  readonly highlights: readonly BriefingHighlight[];
}

export interface LocalJsonLlmClient {
  readonly endpointUrl: string;
  completeJson(input: {
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }): Promise<string>;
}

export interface HttpLoopbackLlmClientOptions {
  readonly endpointUrl: string;
  readonly model: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly logger?: JsonLogger;
}

export interface PodcastScriptChapter {
  readonly title: string;
  readonly speakerRole: VoiceProfileRole;
  readonly text: string;
}

export interface PodcastScript {
  readonly title: string;
  readonly chapters: readonly PodcastScriptChapter[];
}

export interface BriefingChapterManifest {
  readonly chapterId: string;
  readonly index: number;
  readonly title: string;
  readonly speaker: string;
  readonly speakerRole: VoiceProfileRole;
  readonly voiceProfileId: string | null;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly audioBase64?: string;
  readonly contentType?: "audio/wav";
  readonly sampleRateHz?: number;
}

export interface BriefingVoiceAssignmentsSummary {
  readonly hostProfileId: string | null;
  readonly coHostProfileId: string | null;
  readonly anotherMeProfileId: string | null;
}

export interface BriefingPodcastManifest {
  readonly id: string;
  readonly title: string;
  readonly style: BriefingPodcastStyle;
  readonly generatedBy: "local_llm" | "deterministic_fallback";
  readonly createdAt: string;
  readonly totalDurationMs: number;
  readonly targetDurationSec: number;
  readonly audioFormat: "audio/wav" | "script_only";
  readonly voiceProfiles: BriefingVoiceAssignmentsSummary;
  readonly chapters: readonly BriefingChapterManifest[];
}

export interface ProduceBriefingOptions {
  readonly input: BriefingInput;
  readonly style?: BriefingPodcastStyle;
  readonly targetDurationSec?: number;
  readonly hostProfileId?: string | null;
  readonly coHostProfileId?: string | null;
  readonly anotherMeProfileId?: string | null;
  readonly synthesizeAudio?: boolean;
  readonly signal?: AbortSignal;
}

export interface BriefingPodcastProducerOptions {
  readonly voiceRegistry?: VoiceCloneRegistry;
  readonly llmClient?: LocalJsonLlmClient;
  readonly ttsAdapter?: LocalVoiceCloneTtsAdapter;
  readonly now?: () => Date;
  readonly logger?: JsonLogger;
}

export interface BargeInHandoffPayload {
  readonly handoffId: string;
  readonly briefingId: string;
  readonly targetVoiceProfileId: string | null;
  readonly interruptedAtMs: number;
  readonly resumePositionMs: number;
  readonly chapterId: string;
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly chapterSpeaker: string;
  readonly chapterExcerpt: string;
  readonly userUtterance: string;
  readonly createdAtMs: number;
}

export type PlaybackState =
  | {
      readonly kind: "idle";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
    }
  | {
      readonly kind: "playing";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
      readonly startedAtMs: number;
    }
  | {
      readonly kind: "paused";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
      readonly reason: "user_pause" | "barge_in";
    }
  | {
      readonly kind: "handed_off";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
      readonly handoff: BargeInHandoffPayload;
    }
  | {
      readonly kind: "completed";
      readonly positionMs: number;
      readonly chapterIndex: number;
      readonly playbackRate: number;
    };

export type PlaybackStateListener = (state: PlaybackState) => void;

const podcastChapterSchema = z.object({
  title: z.string().trim().min(1).max(120),
  speakerRole: z.enum(["podcast_host", "co_host", "another_me"]),
  text: z.string().trim().min(1).max(4_000),
});

const podcastScriptSchema = z.object({
  title: z.string().trim().min(1).max(140),
  chapters: z.array(podcastChapterSchema).min(1).max(20),
});

/** Extracts a JSON object or array from raw LLM text (including markdown fences). */
export function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  const firstBracket = trimmed.indexOf("[");
  const lastBracket = trimmed.lastIndexOf("]");
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return trimmed.slice(firstBracket, lastBracket + 1);
  }
  return trimmed;
}

/**
 * Loopback-only OpenAI-compatible local LLM client for offline script
 * generation and live meeting coach enrichment.
 */
export class HttpLoopbackLlmClient implements LocalJsonLlmClient {
  readonly endpointUrl: string;
  readonly #model: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  readonly #logger: JsonLogger;

  constructor(options: HttpLoopbackLlmClientOptions) {
    const validated = assertLoopbackEndpoint(options.endpointUrl, {
      label: "local LLM endpoint",
    });
    this.endpointUrl = validated.toString().replace(/\/$/u, "");
    this.#model = options.model;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#logger = options.logger ?? createVoiceCompanionLogger("local-llm");
  }

  async completeJson(input: {
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }): Promise<string> {
    assertLoopbackEndpoint(this.endpointUrl, { label: "local LLM endpoint" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    input.signal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const response = await this.#fetchImpl(
        `${this.endpointUrl}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: this.#model,
            temperature: input.temperature ?? 0.3,
            max_tokens: input.maxTokens ?? 1_600,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: input.systemPrompt },
              { role: "user", content: input.userPrompt },
            ],
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        this.#logger.log("warn", "voice_companion.local_llm_http_error", {
          status: response.status,
        });
        throw new VoiceCompanionError({
          code: "local_llm_failed",
          message: `Local LLM returned HTTP ${response.status}.`,
          details: { status: response.status },
        });
      }
      const data: unknown = await response.json();
      const parsed = z
        .object({
          choices: z
            .array(
              z.object({
                message: z.object({
                  content: z.string(),
                }),
              }),
            )
            .min(1),
        })
        .safeParse(data);
      if (!parsed.success) {
        throw new VoiceCompanionError({
          code: "local_llm_failed",
          message: "Local LLM returned an unexpected response envelope.",
        });
      }
      return parsed.data.choices[0]?.message.content ?? "";
    } catch (error) {
      if (error instanceof VoiceCompanionError) throw error;
      throw new VoiceCompanionError({
        code: "local_llm_failed",
        message: "Failed to reach loopback local LLM endpoint.",
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onCallerAbort);
    }
  }
}

function clampTargetDurationSec(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_TARGET_DURATION_SEC;
  }
  return Math.max(
    MIN_TARGET_DURATION_SEC,
    Math.min(MAX_TARGET_DURATION_SEC, Math.round(value)),
  );
}

function estimateSpeechDurationMs(text: string): number {
  const words = text.trim().split(/\s+/u).filter(Boolean).length;
  const seconds = Math.max(4, (words / WORDS_PER_MINUTE) * 60);
  return Math.round(seconds * 1_000);
}

function formatSpeakerName(
  role: VoiceProfileRole,
  profiles: {
    readonly host: VoiceProfile | null;
    readonly coHost: VoiceProfile | null;
    readonly anotherMe: VoiceProfile | null;
  },
): string {
  if (role === "podcast_host") {
    return profiles.host?.name ?? profiles.anotherMe?.name ?? "Host";
  }
  if (role === "co_host") {
    return profiles.coHost?.name ?? "Co-Host";
  }
  return profiles.anotherMe?.name ?? "Another Me";
}

function resolveChapterVoiceId(
  role: VoiceProfileRole,
  profiles: {
    readonly host: VoiceProfile | null;
    readonly coHost: VoiceProfile | null;
    readonly anotherMe: VoiceProfile | null;
  },
): string | null {
  if (role === "podcast_host") {
    return profiles.host?.id ?? profiles.anotherMe?.id ?? null;
  }
  if (role === "co_host") {
    return profiles.coHost?.id ?? profiles.host?.id ?? null;
  }
  return profiles.anotherMe?.id ?? profiles.host?.id ?? null;
}

function resolveChapterReferencePath(
  role: VoiceProfileRole,
  profiles: {
    readonly host: VoiceProfile | null;
    readonly coHost: VoiceProfile | null;
    readonly anotherMe: VoiceProfile | null;
  },
): string | undefined {
  if (role === "podcast_host") {
    return (
      profiles.host?.referenceAudioPath ??
      profiles.anotherMe?.referenceAudioPath
    );
  }
  if (role === "co_host") {
    return (
      profiles.coHost?.referenceAudioPath ?? profiles.host?.referenceAudioPath
    );
  }
  return (
    profiles.anotherMe?.referenceAudioPath ?? profiles.host?.referenceAudioPath
  );
}

/**
 * Clean deterministic offline briefing script builder used when no local LLM is
 * configured or when LLM output fails schema validation.
 */
export function buildDeterministicBriefingScript(options: {
  readonly input: BriefingInput;
  readonly style: BriefingPodcastStyle;
  readonly hostName?: string;
  readonly coHostName?: string;
}): PodcastScript {
  const { input, style } = options;
  const dateLabel = input.dateLabel?.trim() || "Today";
  const listener = input.listenerName?.trim();
  const hostName = options.hostName ?? "Host";
  const coHostName = options.coHostName ?? "Co-Host";
  const greeting = listener ? `Good morning, ${listener}.` : "Good morning.";

  const chapters: PodcastScriptChapter[] = [];

  // 1. Opening + Away Recap
  if (input.awayRecap.length > 0) {
    const recapSentences = input.awayRecap.map((item) => {
      const unread =
        item.unreadCount !== undefined && item.unreadCount > 0
          ? ` (${item.unreadCount} unread updates)`
          : "";
      const byline = item.highlightedBy
        ? ` flagged by ${item.highlightedBy}`
        : "";
      return `In ${item.roomName}${unread}${byline}: ${item.summary}`;
    });
    chapters.push({
      title: "Opening & While You Were Away",
      speakerRole: "podcast_host",
      text: `${greeting} Welcome to your ${dateLabel} commute briefing. Starting with what moved while you were away. ${recapSentences.join(" ")}`,
    });
    if (style === "duo") {
      chapters.push({
        title: "Quick Take on Room Activity",
        speakerRole: "co_host",
        text: `Thanks ${hostName}. That covers ${input.awayRecap.length} active room${input.awayRecap.length === 1 ? "" : "s"}. Let us keep an eye on the highest-priority threads once we get to your follow-ups.`,
      });
    }
  } else {
    chapters.push({
      title: "Opening & Overnight Status",
      speakerRole: "podcast_host",
      text: `${greeting} Welcome to your ${dateLabel} commute briefing. Your rooms stayed quiet overnight, so you have a clear runway to focus on your planned priorities.`,
    });
  }

  // 2. Calendar Events
  if (input.calendarEvents.length > 0) {
    const eventLines = input.calendarEvents.map((event) => {
      const range = event.endTime
        ? `${event.startTime} to ${event.endTime}`
        : event.startTime;
      const where = event.location ? ` at ${event.location}` : "";
      const note = event.notes ? ` Note: ${event.notes}` : "";
      return `At ${range}, you have ${event.title}${where}.${note}`;
    });
    chapters.push({
      title: "Today's Schedule",
      speakerRole: style === "duo" ? "co_host" : "podcast_host",
      text: `Looking at your calendar, you have ${input.calendarEvents.length} scheduled session${input.calendarEvents.length === 1 ? "" : "s"}. ${eventLines.join(" ")}`,
    });
  }

  // 3. Meeting Follow-Ups
  if (input.meetingFollowUps.length > 0) {
    const followUpLines = input.meetingFollowUps.map((item) => {
      const owner = item.owner ? ` owned by ${item.owner}` : "";
      const due = item.dueAt ? ` due ${item.dueAt}` : "";
      const status =
        item.status === "blocked"
          ? " — currently blocked"
          : item.status === "pending_decision"
            ? " — waiting on a decision"
            : "";
      return `From ${item.meetingTitle}: ${item.action}${owner}${due}${status}.`;
    });
    chapters.push({
      title: "Meeting Follow-Ups & Decisions",
      speakerRole: "podcast_host",
      text: `Next up, ${input.meetingFollowUps.length} open meeting follow-up${input.meetingFollowUps.length === 1 ? "" : "s"} to keep moving. ${followUpLines.join(" ")}`,
    });
  }

  // 4. Pocket Notes & Highlights
  const hasNotes = input.pocketNotes.length > 0;
  const hasHighlights = input.highlights.length > 0;
  if (hasNotes || hasHighlights) {
    const parts: string[] = [];
    if (hasNotes) {
      const noteLines = input.pocketNotes.map((note) =>
        note.title ? `${note.title}: ${note.content}` : note.content,
      );
      parts.push(`From your Pocket Notes: ${noteLines.join(" ")}`);
    }
    if (hasHighlights) {
      const highlightLines = input.highlights.map(
        (highlight) => `${highlight.source} highlights: ${highlight.summary}`,
      );
      parts.push(`Key highlights: ${highlightLines.join(" ")}`);
    }
    chapters.push({
      title: "Pocket Notes & Highlights",
      speakerRole: style === "duo" ? "co_host" : "podcast_host",
      text: parts.join(" "),
    });
  }

  // 5. Closing Sign-Off
  chapters.push({
    title: "Commute Wrap-Up",
    speakerRole: "podcast_host",
    text:
      style === "duo"
        ? `That wraps your ${dateLabel} briefing from ${hostName} and ${coHostName}. Tap Interrupt anytime if you want to ask Another Me to dig deeper or send a quick follow-up.`
        : `That wraps your ${dateLabel} commute briefing. Interrupt anytime to hand off a follow-up question directly to Another Me.`,
  });

  return {
    title: `${dateLabel} Commute Briefing`,
    chapters,
  };
}

/**
 * Concatenates multiple mono/stereo WAV buffers that share the same sample rate
 * into a single mono 16-bit WAV buffer (with optional inter-chapter pause).
 */
export function concatenateChapterWavBuffers(
  wavBuffers: readonly Buffer[],
  pauseBetweenChaptersMs = 350,
): Buffer {
  if (wavBuffers.length === 0) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: "At least one WAV chapter buffer is required to concatenate.",
    });
  }
  const parsedChapters = wavBuffers.map((buf) => parseWavPcm(buf));
  const sampleRateHz = parsedChapters[0]?.sampleRateHz ?? 24_000;
  for (const parsed of parsedChapters) {
    if (parsed.sampleRateHz !== sampleRateHz) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "All chapter WAV buffers must share the same sample rate.",
        details: {
          expected_sample_rate_hz: sampleRateHz,
          received_sample_rate_hz: parsed.sampleRateHz,
        },
      });
    }
  }
  const pauseSamples = Math.round(
    (pauseBetweenChaptersMs / 1_000) * sampleRateHz,
  );
  let totalSamples = 0;
  for (let i = 0; i < parsedChapters.length; i += 1) {
    totalSamples += parsedChapters[i]?.monoSamples.length ?? 0;
    if (i < parsedChapters.length - 1) totalSamples += pauseSamples;
  }
  const merged = new Float32Array(totalSamples);
  let cursor = 0;
  for (let i = 0; i < parsedChapters.length; i += 1) {
    const samples = parsedChapters[i]?.monoSamples;
    if (samples) {
      merged.set(samples, cursor);
      cursor += samples.length;
    }
    if (i < parsedChapters.length - 1) {
      cursor += pauseSamples;
    }
  }
  return encodeMonoWav16(merged, sampleRateHz);
}

/**
 * Produces personal 3-5 minute daily commute briefing podcasts using loopback
 * local LLM script generation (with deterministic fallback) and local cloned
 * voice synthesis.
 */
export class BriefingPodcastProducer {
  readonly #voiceRegistry?: VoiceCloneRegistry;
  readonly #llmClient?: LocalJsonLlmClient;
  readonly #ttsAdapter?: LocalVoiceCloneTtsAdapter;
  readonly #now: () => Date;
  readonly #logger: JsonLogger;

  constructor(options: BriefingPodcastProducerOptions = {}) {
    if (options.llmClient) {
      assertLoopbackEndpoint(options.llmClient.endpointUrl, {
        label: "briefing LLM client",
      });
    }
    if (options.ttsAdapter) {
      assertLoopbackEndpoint(options.ttsAdapter.endpointUrl, {
        label: "briefing TTS adapter",
      });
    }
    this.#voiceRegistry = options.voiceRegistry;
    this.#llmClient = options.llmClient;
    this.#ttsAdapter = options.ttsAdapter;
    this.#now = options.now ?? (() => new Date());
    this.#logger =
      options.logger ?? createVoiceCompanionLogger("briefing-podcast");
  }

  async produce(
    options: ProduceBriefingOptions,
  ): Promise<BriefingPodcastManifest> {
    const style: BriefingPodcastStyle = options.style ?? "solo";
    const targetDurationSec = clampTargetDurationSec(options.targetDurationSec);
    const profiles = await this.#resolveProfiles(options);

    let script: PodcastScript | null = null;
    let generatedBy: "local_llm" | "deterministic_fallback" =
      "deterministic_fallback";

    if (this.#llmClient) {
      script = await this.#generateScriptWithLlm({
        input: options.input,
        style,
        targetDurationSec,
        hostName: formatSpeakerName("podcast_host", profiles),
        coHostName: formatSpeakerName("co_host", profiles),
        signal: options.signal,
      });
      if (script) {
        generatedBy = "local_llm";
      }
    }

    if (!script) {
      script = buildDeterministicBriefingScript({
        input: options.input,
        style,
        hostName: formatSpeakerName("podcast_host", profiles),
        coHostName: formatSpeakerName("co_host", profiles),
      });
    }

    const shouldSynthesize =
      (options.synthesizeAudio ?? Boolean(this.#ttsAdapter)) &&
      this.#ttsAdapter !== undefined;

    const chapters: BriefingChapterManifest[] = [];
    let cursorMs = 0;

    for (let index = 0; index < script.chapters.length; index += 1) {
      const chapter = script.chapters[index];
      if (!chapter) continue;
      const effectiveRole: VoiceProfileRole =
        style === "solo" && chapter.speakerRole === "co_host"
          ? "podcast_host"
          : chapter.speakerRole;
      const speaker = formatSpeakerName(effectiveRole, profiles);
      const voiceProfileId = resolveChapterVoiceId(effectiveRole, profiles);
      const referenceAudioPath = resolveChapterReferencePath(
        effectiveRole,
        profiles,
      );

      let durationMs = estimateSpeechDurationMs(chapter.text);
      let audioBase64: string | undefined;
      let sampleRateHz: number | undefined;
      let contentType: "audio/wav" | undefined;

      if (shouldSynthesize && this.#ttsAdapter) {
        const synthesized = await this.#ttsAdapter.synthesize({
          text: chapter.text,
          voiceProfileId: voiceProfileId ?? undefined,
          referenceAudioPath,
          signal: options.signal,
        });
        durationMs = Math.max(500, synthesized.durationMs);
        audioBase64 = synthesized.wavAudio.toString("base64");
        sampleRateHz = synthesized.sampleRateHz;
        contentType = synthesized.contentType;
      }

      const startMs = cursorMs;
      const endMs = startMs + durationMs;
      cursorMs = endMs;

      chapters.push({
        chapterId: `ch_${index + 1}`,
        index,
        title: chapter.title,
        speaker,
        speakerRole: effectiveRole,
        voiceProfileId,
        text: chapter.text,
        startMs,
        endMs,
        durationMs,
        ...(audioBase64 !== undefined ? { audioBase64 } : {}),
        ...(contentType !== undefined ? { contentType } : {}),
        ...(sampleRateHz !== undefined ? { sampleRateHz } : {}),
      });
    }

    const manifest: BriefingPodcastManifest = {
      id: `brief_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
      title: script.title,
      style,
      generatedBy,
      createdAt: this.#now().toISOString(),
      totalDurationMs: cursorMs,
      targetDurationSec,
      audioFormat: shouldSynthesize ? "audio/wav" : "script_only",
      voiceProfiles: {
        hostProfileId: profiles.host?.id ?? null,
        coHostProfileId: profiles.coHost?.id ?? null,
        anotherMeProfileId: profiles.anotherMe?.id ?? null,
      },
      chapters,
    };

    this.#logger.log("info", "voice_companion.briefing_produced", {
      briefing_id: manifest.id,
      style: manifest.style,
      generated_by: manifest.generatedBy,
      chapter_count: manifest.chapters.length,
      total_duration_ms: manifest.totalDurationMs,
      audio_format: manifest.audioFormat,
    });

    return manifest;
  }

  async #resolveProfiles(options: ProduceBriefingOptions): Promise<{
    readonly host: VoiceProfile | null;
    readonly coHost: VoiceProfile | null;
    readonly anotherMe: VoiceProfile | null;
  }> {
    if (!this.#voiceRegistry) {
      return { host: null, coHost: null, anotherMe: null };
    }
    const resolveOne = async (
      explicitId: string | null | undefined,
      role: VoiceProfileRole,
    ): Promise<VoiceProfile | null> => {
      if (explicitId === null) return null;
      if (explicitId !== undefined) {
        return this.#voiceRegistry?.getProfile(explicitId) ?? null;
      }
      return this.#voiceRegistry?.getAssignedProfile(role) ?? null;
    };
    const [host, coHost, anotherMe] = await Promise.all([
      resolveOne(options.hostProfileId, "podcast_host"),
      resolveOne(options.coHostProfileId, "co_host"),
      resolveOne(options.anotherMeProfileId, "another_me"),
    ]);
    return { host, coHost, anotherMe };
  }

  async #generateScriptWithLlm(params: {
    readonly input: BriefingInput;
    readonly style: BriefingPodcastStyle;
    readonly targetDurationSec: number;
    readonly hostName: string;
    readonly coHostName: string;
    readonly signal?: AbortSignal;
  }): Promise<PodcastScript | null> {
    if (!this.#llmClient) return null;
    const targetWords = Math.round(
      (params.targetDurationSec / 60) * WORDS_PER_MINUTE,
    );
    const systemPrompt = [
      "You are an offline personal commute briefing podcast producer.",
      `Produce a natural ${params.style === "duo" ? "two-host conversational banter" : "single-host"} podcast script lasting roughly ${params.targetDurationSec} seconds (~${targetWords} words total).`,
      params.style === "duo"
        ? `Alternate naturally between speakerRole "podcast_host" (${params.hostName}) and "co_host" (${params.coHostName}).`
        : `Use speakerRole "podcast_host" (${params.hostName}) for all chapters.`,
      'Respond strictly as JSON: {"title": string, "chapters": [{"title": string, "speakerRole": "podcast_host" | "co_host" | "another_me", "text": string}]}.',
    ].join(" ");

    try {
      const raw = await this.#llmClient.completeJson({
        systemPrompt,
        userPrompt: JSON.stringify(params.input),
        temperature: 0.4,
        maxTokens: 1_800,
        signal: params.signal,
      });
      const jsonText = extractJsonPayload(raw);
      const parsedJson: unknown = JSON.parse(jsonText);
      const validated = podcastScriptSchema.safeParse(parsedJson);
      if (!validated.success) {
        this.#logger.log(
          "warn",
          "voice_companion.briefing_llm_schema_invalid",
          {
            issue_count: validated.error.issues.length,
          },
        );
        return null;
      }
      return validated.data;
    } catch {
      this.#logger.log("warn", "voice_companion.briefing_llm_fallback", {
        style: params.style,
      });
      return null;
    }
  }
}

/**
 * Interruptible playback state machine for commute briefing playback.
 * Supports play/pause/resume/seek/chapter jumps, speed control, and voice
 * barge-in handoffs back to Another Me with context preservation and rewind.
 */
export class CommutePlaybackController {
  readonly #manifest: BriefingPodcastManifest;
  readonly #nowMs: () => number;
  readonly #listeners = new Set<PlaybackStateListener>();
  #state: PlaybackState;

  constructor(
    manifest: BriefingPodcastManifest,
    options: {
      readonly nowMs?: () => number;
      readonly playbackRate?: number;
    } = {},
  ) {
    this.#manifest = manifest;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    const initialRate = clampPlaybackRate(options.playbackRate ?? 1);
    this.#state = {
      kind: "idle",
      positionMs: 0,
      chapterIndex: 0,
      playbackRate: initialRate,
    };
  }

  get manifest(): BriefingPodcastManifest {
    return this.#manifest;
  }

  getState(): PlaybackState {
    return this.#state;
  }

  subscribe(listener: PlaybackStateListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  play(): PlaybackState {
    if (this.#manifest.chapters.length === 0) {
      throw new VoiceCompanionError({
        code: "invalid_playback_transition",
        message: "Cannot play a briefing with no chapters.",
      });
    }
    if (this.#state.kind === "handed_off") {
      throw new VoiceCompanionError({
        code: "invalid_playback_transition",
        message:
          "Complete the active Another Me handoff before resuming playback.",
      });
    }
    const positionMs =
      this.#state.kind === "completed" ? 0 : this.#state.positionMs;
    const chapterIndex = this.#resolveChapterIndex(positionMs);
    return this.#transition({
      kind: "playing",
      positionMs,
      chapterIndex,
      playbackRate: this.#state.playbackRate,
      startedAtMs: this.#nowMs(),
    });
  }

  pause(): PlaybackState {
    if (this.#state.kind !== "playing") {
      return this.#state;
    }
    return this.#transition({
      kind: "paused",
      positionMs: this.#state.positionMs,
      chapterIndex: this.#state.chapterIndex,
      playbackRate: this.#state.playbackRate,
      reason: "user_pause",
    });
  }

  resume(): PlaybackState {
    if (this.#state.kind === "paused") {
      return this.play();
    }
    if (this.#state.kind === "idle" || this.#state.kind === "completed") {
      return this.play();
    }
    if (this.#state.kind === "handed_off") {
      return this.completeHandoff({ resume: true });
    }
    return this.#state;
  }

  seekToMs(targetMs: number): PlaybackState {
    if (!Number.isFinite(targetMs)) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Seek position must be a finite millisecond value.",
      });
    }
    const clamped = Math.max(
      0,
      Math.min(this.#manifest.totalDurationMs, Math.round(targetMs)),
    );
    const chapterIndex = this.#resolveChapterIndex(clamped);
    if (
      clamped >= this.#manifest.totalDurationMs &&
      this.#manifest.totalDurationMs > 0
    ) {
      return this.#transition({
        kind: "completed",
        positionMs: this.#manifest.totalDurationMs,
        chapterIndex: Math.max(0, this.#manifest.chapters.length - 1),
        playbackRate: this.#state.playbackRate,
      });
    }
    switch (this.#state.kind) {
      case "playing":
        return this.#transition({
          kind: "playing",
          positionMs: clamped,
          chapterIndex,
          playbackRate: this.#state.playbackRate,
          startedAtMs: this.#nowMs(),
        });
      case "paused":
        return this.#transition({
          ...this.#state,
          positionMs: clamped,
          chapterIndex,
        });
      case "handed_off":
        return this.#transition({
          kind: "paused",
          positionMs: clamped,
          chapterIndex,
          playbackRate: this.#state.playbackRate,
          reason: "user_pause",
        });
      case "idle":
      case "completed":
        return this.#transition({
          kind: "paused",
          positionMs: clamped,
          chapterIndex,
          playbackRate: this.#state.playbackRate,
          reason: "user_pause",
        });
    }
  }

  skipToChapter(chapterIndex: number): PlaybackState {
    const chapter = this.#manifest.chapters[chapterIndex];
    if (!chapter) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: `Chapter index ${chapterIndex} is out of range.`,
        details: { chapter_index: chapterIndex },
      });
    }
    return this.seekToMs(chapter.startMs);
  }

  nextChapter(): PlaybackState {
    const nextIndex = Math.min(
      this.#manifest.chapters.length - 1,
      this.#state.chapterIndex + 1,
    );
    return this.skipToChapter(nextIndex);
  }

  previousChapter(): PlaybackState {
    const currentChapter = this.#manifest.chapters[this.#state.chapterIndex];
    // If more than 3 seconds into a chapter, restart current chapter; otherwise go previous.
    if (
      currentChapter &&
      this.#state.positionMs - currentChapter.startMs > 3_000
    ) {
      return this.seekToMs(currentChapter.startMs);
    }
    const prevIndex = Math.max(0, this.#state.chapterIndex - 1);
    return this.skipToChapter(prevIndex);
  }

  setPlaybackRate(rate: number): PlaybackState {
    const clamped = clampPlaybackRate(rate);
    return this.#transition({
      ...this.#state,
      playbackRate: clamped,
    });
  }

  /** Advances virtual playback time while playing (scaled by playbackRate). */
  advanceByMs(wallElapsedMs: number): PlaybackState {
    if (this.#state.kind !== "playing" || wallElapsedMs <= 0) {
      return this.#state;
    }
    const delta = Math.round(wallElapsedMs * this.#state.playbackRate);
    return this.seekToMs(this.#state.positionMs + delta);
  }

  /**
   * Interrupts playback for a voice command barge-in and captures active
   * chapter context for Another Me.
   */
  bargeIn(command: {
    readonly utterance: string;
    readonly timestampMs?: number;
  }): BargeInHandoffPayload {
    const utterance = command.utterance.trim();
    if (!utterance) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Barge-in voice command requires a non-empty utterance.",
      });
    }
    const activeChapter =
      this.#manifest.chapters[this.#state.chapterIndex] ??
      this.#manifest.chapters[0];
    if (!activeChapter) {
      throw new VoiceCompanionError({
        code: "invalid_playback_transition",
        message: "Cannot barge in on an empty briefing.",
      });
    }
    const now = command.timestampMs ?? this.#nowMs();
    const handoff: BargeInHandoffPayload = {
      handoffId: `handoff_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      briefingId: this.#manifest.id,
      targetVoiceProfileId: this.#manifest.voiceProfiles.anotherMeProfileId,
      interruptedAtMs: this.#state.positionMs,
      resumePositionMs: Math.max(0, this.#state.positionMs - 2_000),
      chapterId: activeChapter.chapterId,
      chapterIndex: activeChapter.index,
      chapterTitle: activeChapter.title,
      chapterSpeaker: activeChapter.speaker,
      chapterExcerpt: activeChapter.text.slice(0, 240),
      userUtterance: utterance,
      createdAtMs: now,
    };

    this.#transition({
      kind: "handed_off",
      positionMs: this.#state.positionMs,
      chapterIndex: activeChapter.index,
      playbackRate: this.#state.playbackRate,
      handoff,
    });

    return handoff;
  }

  /**
   * Returns control from Another Me back to the briefing player, optionally
   * rewinding slightly so the listener regains context seamlessly.
   */
  completeHandoff(
    options: { readonly resume?: boolean; readonly rewindMs?: number } = {},
  ): PlaybackState {
    if (this.#state.kind !== "handed_off") {
      throw new VoiceCompanionError({
        code: "invalid_playback_transition",
        message: "No active barge-in handoff to complete.",
      });
    }
    const rewindMs = Math.max(0, options.rewindMs ?? 2_000);
    const targetMs = Math.max(0, this.#state.positionMs - rewindMs);
    const chapterIndex = this.#resolveChapterIndex(targetMs);
    if (options.resume ?? true) {
      return this.#transition({
        kind: "playing",
        positionMs: targetMs,
        chapterIndex,
        playbackRate: this.#state.playbackRate,
        startedAtMs: this.#nowMs(),
      });
    }
    return this.#transition({
      kind: "paused",
      positionMs: targetMs,
      chapterIndex,
      playbackRate: this.#state.playbackRate,
      reason: "barge_in",
    });
  }

  #resolveChapterIndex(positionMs: number): number {
    for (let i = 0; i < this.#manifest.chapters.length; i += 1) {
      const chapter = this.#manifest.chapters[i];
      if (chapter && positionMs < chapter.endMs) {
        return i;
      }
    }
    return Math.max(0, this.#manifest.chapters.length - 1);
  }

  #transition(next: PlaybackState): PlaybackState {
    this.#state = next;
    for (const listener of this.#listeners) {
      listener(next);
    }
    return next;
  }
}

function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.max(
    MIN_PLAYBACK_RATE,
    Math.min(MAX_PLAYBACK_RATE, Number(rate.toFixed(2))),
  );
}
