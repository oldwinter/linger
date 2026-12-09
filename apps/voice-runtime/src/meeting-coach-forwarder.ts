import {
  assertLoopbackEndpoint,
  hasAsciiControlChars,
} from "./local-companion/loopback.js";

export const MEETING_COACH_CHUNKS_PATH =
  "/v1/voice-companion/meeting-coach/chunks";
export const MEETING_COACH_RESET_PATH =
  "/v1/voice-companion/meeting-coach/reset";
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

type ForwarderQueueItem =
  | { readonly kind: "reset" }
  | { readonly kind: "chunk"; readonly payload: NormalizedChunkPayload };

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

  const postResetRequest = async (signal: AbortSignal): Promise<void> => {
    try {
      const response = await fetchImpl(resetEndpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "{}",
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
          await postResetRequest(signal);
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
            body: JSON.stringify(next.payload),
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
      queue.unshift({ kind: "reset" });
    }
    void drain();
  };

  if (resetOnStart) {
    queue.push({ kind: "reset" });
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
        void postResetRequest(AbortSignal.timeout(timeoutMs));
      }
    },
  };
}
