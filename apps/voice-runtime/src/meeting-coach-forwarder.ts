import {
  assertLoopbackEndpoint,
  hasAsciiControlChars,
} from "./local-companion/loopback.js";

export const MEETING_COACH_CHUNKS_PATH =
  "/v1/voice-companion/meeting-coach/chunks";
export const DEFAULT_MEETING_COACH_FORWARD_TIMEOUT_MS = 2_000;
export const DEFAULT_MEETING_COACH_MAX_QUEUED = 16;

const MAX_CHUNK_ID_CHARS = 80;
const MAX_CHUNK_SPEAKER_CHARS = 80;
const MAX_CHUNK_TEXT_CHARS = 2_000;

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
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxQueued?: number;
  readonly onDrop?: (
    reason: MeetingCoachForwardDropReason,
    status?: number,
  ) => void;
}

export interface MeetingCoachChunkForwarder {
  enqueue(chunk: MeetingCoachTranscriptChunk): void;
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

  const endpoint = new URL(
    MEETING_COACH_CHUNKS_PATH,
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

  const queue: NormalizedChunkPayload[] = [];
  const closeController = new AbortController();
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

  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (!closed && queue.length > 0) {
        const next = queue.shift();
        if (!next) continue;
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([closeController.signal, timeoutSignal]);
        try {
          const response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(next),
            redirect: "error",
            signal,
          });
          await response.body?.cancel().catch(() => undefined);
          if (!response.ok) {
            notifyDrop("http_error", response.status);
          }
        } catch {
          if (!closed) {
            notifyDrop("network_error");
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

  return {
    enqueue(chunk: MeetingCoachTranscriptChunk): void {
      if (closed) {
        notifyDrop("closed");
        return;
      }
      const normalized = normalizeChunkPayload(chunk);
      if (!normalized) return;
      if (queue.length >= maxQueued) {
        queue.shift();
        notifyDrop("queue_full");
      }
      queue.push(normalized);
      void drain();
    },
    close(): void {
      if (closed) return;
      closed = true;
      queue.length = 0;
      closeController.abort();
    },
  };
}
