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
import { createVoiceCompanionLogger, VoiceCompanionError } from "./loopback.js";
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

export interface CompanionHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | undefined>>;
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
  audioWavBase64: z.string().min(44),
  activateForRole: z.boolean().optional(),
  referenceTranscript: z.string().max(1_000).optional(),
});

const assignRoleBodySchema = z.object({
  profileId: z.string().trim().min(1).nullable(),
});

const generateBriefingBodySchema = z.object({
  style: z.enum(["solo", "duo"]).optional(),
  targetDurationSec: z.number().finite().optional(),
  hostProfileId: z.string().trim().min(1).nullable().optional(),
  coHostProfileId: z.string().trim().min(1).nullable().optional(),
  anotherMeProfileId: z.string().trim().min(1).nullable().optional(),
  synthesizeAudio: z.boolean().optional(),
  input: z.object({
    dateLabel: z.string().max(80).optional(),
    listenerName: z.string().max(80).optional(),
    awayRecap: z
      .array(
        z.object({
          roomName: z.string().min(1).max(120),
          summary: z.string().min(1).max(600),
          unreadCount: z.number().int().nonnegative().optional(),
          highlightedBy: z.string().max(80).optional(),
        }),
      )
      .default([]),
    calendarEvents: z
      .array(
        z.object({
          title: z.string().min(1).max(160),
          startTime: z.string().min(1).max(64),
          endTime: z.string().max(64).optional(),
          location: z.string().max(120).optional(),
          attendees: z.array(z.string().max(80)).optional(),
          notes: z.string().max(400).optional(),
        }),
      )
      .default([]),
    meetingFollowUps: z
      .array(
        z.object({
          meetingTitle: z.string().min(1).max(160),
          action: z.string().min(1).max(400),
          owner: z.string().max(80).optional(),
          dueAt: z.string().max(64).optional(),
          status: z.enum(["open", "blocked", "pending_decision"]).optional(),
        }),
      )
      .default([]),
    pocketNotes: z
      .array(
        z.object({
          id: z.string().max(80).optional(),
          title: z.string().max(140).optional(),
          content: z.string().min(1).max(600),
          createdAt: z.string().max(64).optional(),
        }),
      )
      .default([]),
    highlights: z
      .array(
        z.object({
          source: z.string().min(1).max(120),
          summary: z.string().min(1).max(500),
          importance: z.enum(["high", "normal"]).optional(),
        }),
      )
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

function jsonResponse(status: number, body: unknown): CompanionHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body,
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
  details?: Readonly<Record<string, unknown>>,
): CompanionHttpResponse {
  return jsonResponse(status, {
    error: {
      code,
      message,
      request_id: requestId,
      ...(details !== undefined ? { details } : {}),
    },
  });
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
  readonly #authToken?: string;
  readonly #now: () => Date;
  readonly #logger: JsonLogger;
  readonly #playbackByBriefingId = new Map<string, CommutePlaybackController>();
  #latestBriefingId: string | null = null;

  constructor(options: VoiceCompanionServiceOptions) {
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

  async getHealth(): Promise<VoiceCompanionHealthView> {
    const profiles = await this.voices.listProfiles();
    const privacy = this.meetingCoach.getPrivacyStatus();
    return {
      status: "ok",
      localOnly: privacy.localOnly,
      cloudUploadBlocked: privacy.cloudUploadBlocked,
      asrEndpointHost: privacy.asrEndpointHost,
      llmEndpointHost: privacy.llmEndpointHost,
      voiceProfileCount: profiles.length,
      hasActiveBriefing: this.#latestBriefingId !== null,
      meetingCoachQuietMode: this.meetingCoach.isQuietMode(),
    };
  }

  getLatestBriefing(): BriefingSessionView | null {
    if (!this.#latestBriefingId) return null;
    const controller = this.#playbackByBriefingId.get(this.#latestBriefingId);
    if (!controller) return null;
    return {
      manifest: controller.manifest,
      playback: controller.getState(),
    };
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

    if (
      this.#authToken !== undefined &&
      !hasBearerToken(request.authorization, this.#authToken)
    ) {
      return errorResponse(
        401,
        "unauthorized",
        "Missing or invalid voice companion authorization token.",
        requestId,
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
        const wavAudio = Buffer.from(body.audioWavBase64, "base64");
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
        const role = decodeURIComponent(assignMatch[1]);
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
        const id = decodeURIComponent(deleteVoiceMatch[1]);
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
        const controller = new CommutePlaybackController(manifest, {
          nowMs: () => this.#now().getTime(),
        });
        this.#playbackByBriefingId.set(manifest.id, controller);
        this.#latestBriefingId = manifest.id;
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
        const latest = this.getLatestBriefing();
        return jsonResponse(200, { briefing: latest });
      }

      // POST /v1/voice-companion/briefings/:id/playback
      const playbackMatch = new RegExp(
        `^${VOICE_COMPANION_BASE_PATH}/briefings/([^/]+)/playback$`,
        "u",
      ).exec(normalizedPath);
      if (method === "POST" && playbackMatch?.[1]) {
        const briefingId = decodeURIComponent(playbackMatch[1]);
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
        const cardId = decodeURIComponent(pinMatch[1]);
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
        path: normalizedPath,
        error,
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

async function readJsonRequestBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > MAX_HTTP_BODY_BYTES) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Request body exceeds maximum allowed size.",
        statusCode: 413,
      });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new VoiceCompanionError({
      code: "invalid_input",
      message: "Request body must be valid JSON.",
      cause,
    });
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
    const requestIdHeader = request.headers["x-request-id"];
    const requestId =
      typeof requestIdHeader === "string" && requestIdHeader.trim()
        ? requestIdHeader.trim()
        : randomUUID();

    void (async () => {
      try {
        const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
        const query: Record<string, string | undefined> = {};
        for (const [key, value] of parsedUrl.searchParams.entries()) {
          query[key] = value;
        }
        const method = (request.method ?? "GET").toUpperCase();
        const body =
          method === "GET" || method === "HEAD" || method === "DELETE"
            ? undefined
            : await readJsonRequestBody(request);
        const result = await service.handleHttpRequest({
          method,
          path: parsedUrl.pathname,
          query,
          body,
          requestId,
          authorization: request.headers.authorization,
        });
        response.writeHead(result.status, result.headers);
        response.end(JSON.stringify(result.body));
      } catch (error) {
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
        response.writeHead(fallback.status, fallback.headers);
        response.end(JSON.stringify(fallback.body));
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
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
    },
  };
}
