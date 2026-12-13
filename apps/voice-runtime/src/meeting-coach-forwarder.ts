import {
  assertLoopbackEndpoint,
  hasAsciiControlChars,
} from "./local-companion/loopback.js";
import type { VoiceSpeechDispatchMetadata } from "./voice-dispatch-metadata.js";

export const MEETING_COACH_CHUNKS_PATH =
  "/v1/voice-companion/meeting-coach/chunks";
export const MEETING_COACH_RESET_PATH =
  "/v1/voice-companion/meeting-coach/reset";
export const DEFAULT_MEETING_COACH_FORWARD_TIMEOUT_MS = 2_000;
export const DEFAULT_MEETING_COACH_MAX_QUEUED = 16;

const MAX_CHUNK_ID_CHARS = 80;
const MAX_CHUNK_SPEAKER_CHARS = 80;
const MAX_CHUNK_TEXT_CHARS = 2_000;
const SAFE_FORWARDER_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/u;
const FORBIDDEN_FORWARDER_IDS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface MeetingCoachTranscriptChunk {
  readonly id?: string;
  readonly speaker: string;
  readonly text: string;
  readonly timestampMs: number;
  readonly isFinal?: boolean;
  readonly confidence?: number;
}

export type MeetingCoachForwardDropReason =
  | "queue_full"
  | "closed"
  | "http_error"
  | "network_error";

export interface MeetingCoachChunkForwarderOptions {
  readonly baseUrl: string;
  readonly token: string;
  /** Optional Meeting Coach partition key (e.g. "default" or "account:<id>"). */
  readonly scopeKey?: string;
  /** Optional host owner account ID bound to this Meeting Coach partition. */
  readonly ownerAccountId?: string;
  /** Optional voice session ID guarding reset and chunk writes against concurrent sessions. */
  readonly sessionId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxQueued?: number;
  /** Sends POST /meeting-coach/reset ahead of forwarded chunks on creation. Defaults to true. */
  readonly resetOnStart?: boolean;
  /** Sends a bounded best-effort POST /meeting-coach/reset on close(). Defaults to true. */
  readonly resetOnClose?: boolean;
  readonly onDrop?: (
    reason: MeetingCoachForwardDropReason,
    status?: number,
  ) => void;
}

export interface MeetingCoachChunkForwarder {
  enqueue(chunk: MeetingCoachTranscriptChunk): void;
  reset(): void;
  close(): void;
}

interface NormalizedChunkPayload {
  readonly id?: string;
  readonly speaker: string;
  readonly text: string;
  readonly timestampMs: number;
  readonly isFinal: boolean;
  readonly confidence?: number;
}

type ResetMode = "claim" | "match" | "release";

type ForwarderQueueItem =
  | { readonly kind: "reset"; readonly mode: ResetMode }
  | { readonly kind: "chunk"; readonly payload: NormalizedChunkPayload };

function normalizeForwarderIdentifier(
  raw: string | undefined,
  label: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    hasAsciiControlChars(trimmed) ||
    !SAFE_FORWARDER_ID_PATTERN.test(trimmed) ||
    FORBIDDEN_FORWARDER_IDS.has(trimmed.toLowerCase())
  ) {
    throw new Error(`Meeting coach ${label} is invalid`);
  }
  return trimmed;
}

function normalizeChunkPayload(
  chunk: MeetingCoachTranscriptChunk,
): NormalizedChunkPayload | undefined {
  const text = chunk.text.trim().slice(0, MAX_CHUNK_TEXT_CHARS);
  if (!text) return undefined;
  const speaker =
    chunk.speaker.trim().slice(0, MAX_CHUNK_SPEAKER_CHARS) || "Speaker";
  const id = chunk.id?.trim().slice(0, MAX_CHUNK_ID_CHARS) || undefined;
  const timestampMs =
    Number.isFinite(chunk.timestampMs) && chunk.timestampMs >= 0
      ? Math.round(chunk.timestampMs)
      : 0;
  const confidence =
    chunk.confidence !== undefined &&
    Number.isFinite(chunk.confidence) &&
    chunk.confidence >= 0 &&
    chunk.confidence <= 1
      ? chunk.confidence
      : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    speaker,
    text,
    timestampMs,
    isFinal: chunk.isFinal ?? true,
    ...(confidence !== undefined ? { confidence } : {}),
  };
}

/**
 * Forwards final local-ASR recording transcripts to the supervised offline
 * Voice Companion Meeting Coach over loopback without ever blocking live
 * transcription or leaking transcript content into errors.
 */
export function createMeetingCoachChunkForwarder(
  options: MeetingCoachChunkForwarderOptions,
): MeetingCoachChunkForwarder {
  const validatedBase = assertLoopbackEndpoint(options.baseUrl, {
    label: "meeting coach relay endpoint",
  });
  const token = options.token.trim();
  if (!token || hasAsciiControlChars(token)) {
    throw new Error("Meeting coach relay token is invalid");
  }
  const scopeKey = normalizeForwarderIdentifier(options.scopeKey, "scopeKey");
  const ownerAccountId = normalizeForwarderIdentifier(
    options.ownerAccountId,
    "ownerAccountId",
  );
  const sessionId = normalizeForwarderIdentifier(
    options.sessionId,
    "sessionId",
  );
  const isolationFields: {
    readonly scopeKey?: string;
    readonly ownerAccountId?: string;
    readonly sessionId?: string;
  } = {
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    ...(ownerAccountId !== undefined ? { ownerAccountId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };

  const chunksEndpoint = new URL(
    MEETING_COACH_CHUNKS_PATH,
    validatedBase.origin,
  ).toString();
  const resetEndpoint = new URL(
    MEETING_COACH_RESET_PATH,
    validatedBase.origin,
  ).toString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_MEETING_COACH_FORWARD_TIMEOUT_MS;
  const maxQueued =
    options.maxQueued !== undefined &&
    Number.isFinite(options.maxQueued) &&
    options.maxQueued >= 1
      ? Math.trunc(options.maxQueued)
      : DEFAULT_MEETING_COACH_MAX_QUEUED;
  const resetOnStart = options.resetOnStart ?? true;
  const resetOnClose = options.resetOnClose ?? true;

  const queue: ForwarderQueueItem[] = [];
  const closeController = new AbortController();
  let inFlightChunkController: AbortController | null = null;
  let closed = false;
  let draining = false;

  const notifyDrop = (
    reason: MeetingCoachForwardDropReason,
    status?: number,
  ): void => {
    try {
      options.onDrop?.(reason, status);
    } catch {
      // Never allow telemetry hooks to disturb transcript forwarding.
    }
  };

  const postResetRequest = async (
    signal: AbortSignal,
    mode: ResetMode,
  ): Promise<void> => {
    const resetBody: Record<string, unknown> = {
      ...isolationFields,
      ...(mode === "claim" && sessionId !== undefined
        ? { claimSession: true }
        : {}),
      ...(mode === "release" && sessionId !== undefined
        ? { releaseSession: true }
        : {}),
    };
    try {
      const response = await fetchImpl(resetEndpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(resetBody),
        redirect: "error",
        signal,
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok && !closed) {
        notifyDrop("http_error", response.status);
      }
    } catch {
      if (!closed) {
        notifyDrop("network_error");
      }
    }
  };

  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (!closed && queue.length > 0) {
        const next = queue.shift();
        if (!next) continue;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        if (next.kind === "reset") {
          const signal = AbortSignal.any([
            closeController.signal,
            timeoutSignal,
          ]);
          await postResetRequest(signal, next.mode);
          continue;
        }
        const chunkController = new AbortController();
        inFlightChunkController = chunkController;
        const signal = AbortSignal.any([
          closeController.signal,
          chunkController.signal,
          timeoutSignal,
        ]);
        try {
          const response = await fetchImpl(chunksEndpoint, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...next.payload, ...isolationFields }),
            redirect: "error",
            signal,
          });
          await response.body?.cancel().catch(() => undefined);
          if (!response.ok) {
            notifyDrop("http_error", response.status);
          }
        } catch {
          if (!closed && !chunkController.signal.aborted) {
            notifyDrop("network_error");
          }
        } finally {
          if (inFlightChunkController === chunkController) {
            inFlightChunkController = null;
          }
        }
      }
    } finally {
      draining = false;
      if (!closed && queue.length > 0) {
        void drain();
      }
    }
  };

  const enqueueReset = (): void => {
    // Drop any queued chunks from the previous session while keeping at most
    // one pending reset ahead of future chunks.
    let hasReset = false;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i]?.kind === "reset") {
        if (hasReset) {
          queue.splice(i, 1);
        } else {
          hasReset = true;
        }
      } else {
        queue.splice(i, 1);
      }
    }
    inFlightChunkController?.abort();
    if (!hasReset) {
      queue.unshift({ kind: "reset", mode: "match" });
    }
    void drain();
  };

  if (resetOnStart) {
    queue.push({ kind: "reset", mode: "claim" });
    void drain();
  }

  return {
    enqueue(chunk: MeetingCoachTranscriptChunk): void {
      if (closed) {
        notifyDrop("closed");
        return;
      }
      const normalized = normalizeChunkPayload(chunk);
      if (!normalized) return;
      let queuedChunks = 0;
      let firstChunkIndex = -1;
      for (let i = 0; i < queue.length; i += 1) {
        if (queue[i]?.kind === "chunk") {
          if (firstChunkIndex < 0) firstChunkIndex = i;
          queuedChunks += 1;
        }
      }
      if (queuedChunks >= maxQueued && firstChunkIndex >= 0) {
        queue.splice(firstChunkIndex, 1);
        notifyDrop("queue_full");
      }
      queue.push({ kind: "chunk", payload: normalized });
      void drain();
    },
    reset(): void {
      if (closed) {
        notifyDrop("closed");
        return;
      }
      enqueueReset();
    },
    close(): void {
      if (closed) return;
      closed = true;
      queue.length = 0;
      inFlightChunkController?.abort();
      closeController.abort();
      if (resetOnClose) {
        void postResetRequest(AbortSignal.timeout(timeoutMs), "release");
      }
    },
  };
}

export interface AuthorizedMeetingCoachForwarderInput {
  readonly dictation: boolean;
  readonly speech?: VoiceSpeechDispatchMetadata;
  readonly voiceSessionId?: string;
  readonly baseUrl?: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxQueued?: number;
  readonly onDrop?: (
    reason: MeetingCoachForwardDropReason,
    status?: number,
  ) => void;
  readonly onInvalidConfig?: (error: unknown) => void;
}

/**
 * Creates a session- and scope-isolated Meeting Coach forwarder only when
 * TeamHub dispatch metadata explicitly authorizes local Meeting Coach for a
 * non-dictation local-ASR recording session. Fails closed otherwise so
 * non-owner or multi-user sessions never leak transcripts or reset host state.
 */
export function createAuthorizedMeetingCoachForwarder(
  input: AuthorizedMeetingCoachForwarderInput,
): MeetingCoachChunkForwarder | undefined {
  if (
    input.dictation ||
    input.speech?.provider !== "local" ||
    input.speech.meetingCoachEnabled !== true ||
    !input.baseUrl ||
    !input.token
  ) {
    return undefined;
  }
  const voiceSessionId = input.voiceSessionId?.trim();
  if (!voiceSessionId) {
    return undefined;
  }
  const scopeKey = input.speech.meetingCoachScopeKey?.trim() || "default";
  const ownerAccountId = input.speech.meetingCoachOwnerAccountId?.trim();
  try {
    return createMeetingCoachChunkForwarder({
      baseUrl: input.baseUrl,
      token: input.token,
      scopeKey,
      ...(ownerAccountId ? { ownerAccountId } : {}),
      sessionId: voiceSessionId,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
      maxQueued: input.maxQueued,
      resetOnStart: true,
      resetOnClose: true,
      onDrop: input.onDrop,
    });
  } catch (error) {
    input.onInvalidConfig?.(error);
    return undefined;
  }
}
