import { isRecord } from "@linger/service-kit";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type { ChannelRuntimeStatus } from "./adapter.js";
import { readPendingCardOriginMeta } from "./pending-card-codec.js";

export interface PendingOutboundFailureReport {
  readonly runtimeStatus?: ChannelRuntimeStatus;
  readonly errorCode: string;
  readonly cooldownUntil?: string;
}

export type AmbiguousOutboundStage =
  | "chunk"
  | "card"
  | "html_attachment"
  | "html_fallback"
  | "document"
  | "document_fallback";

export interface AmbiguousOutboundStep {
  readonly stage: AmbiguousOutboundStage;
  readonly index: number;
  readonly errorCode: string;
}

export interface OutboundInFlightIntent {
  readonly intentId?: string;
  readonly stage: AmbiguousOutboundStage;
  readonly index: number;
  readonly messageId?: string;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch?: number;
}

export interface OutboundEventProgress {
  readonly roomId: string;
  readonly roomSeq: number;
  readonly sentChunks: number;
  readonly cardSent: boolean;
  readonly cardPersisted: boolean;
  readonly cardPromptedAtMs?: number;
  readonly cardStatePatch?: Record<string, unknown>;
  readonly sentHtmlAttachments: number;
  readonly sentDocuments: number;
  readonly inFlightIntent?: OutboundInFlightIntent;
  readonly ambiguousDelivery?: AmbiguousOutboundStep;
  /**
   * In-memory only (never serialized): true when `ambiguousDelivery` has been
   * recorded locally after a 2xx missing-id/read-failure or hydrated intent
   * crash, and TeamHub status write-back still needs confirmation.
   */
  readonly ambiguousPersistPending?: boolean;
  /**
   * In-memory only (never serialized): true when an intermediate completed step
   * or confirmed-not-sent failure cleared `inFlightIntent` in memory, but
   * persisting the clean checkpoint to TeamHub failed transiently (e.g. HTTP
   * 503). The next retry MUST flush and confirm this clean checkpoint BEFORE
   * entering the next step's auth `GET /active` or media download.
   */
  readonly checkpointPersistPending?: boolean;
  /**
   * In-memory only (never serialized): optional adapter state patch captured
   * alongside a pending intermediate checkpoint so retry flushes it together
   * with `outbound_progress`.
   */
  readonly pendingCheckpointPatch?: Record<string, unknown>;
  /**
   * In-memory only (never serialized): exact `intentId` of the armed
   * `inFlightIntent` in TeamHub DB that this pending clean checkpoint MUST
   * clear via `expected_outbound_intent_id` CAS.
   */
  readonly pendingCheckpointIntentId?: string;
  /**
   * In-memory only (never serialized): exact room epoch captured alongside
   * `pendingCheckpointIntentId` so retries never borrow a newer room epoch.
   */
  readonly pendingCheckpointRoomEpoch?: number;
  /**
   * In-memory only (never serialized): optional confirmed-not-sent failure
   * metadata (e.g. 429 cooldown) captured when a failure report hit 503 while
   * clearing an armed `inFlightIntent`.
   */
  readonly pendingCheckpointFailure?: PendingOutboundFailureReport;
  /**
   * In-memory only (never serialized): exact `intentId` whose promotion to
   * `ambiguousDelivery` is pending TeamHub write-back under intent CAS.
   */
  readonly ambiguousIntentId?: string;
}

const VALID_AMBIGUOUS_STAGES = new Set<string>([
  "chunk",
  "card",
  "html_attachment",
  "html_fallback",
  "document",
  "document_fallback",
]);

function parseAmbiguousOutboundStep(
  raw: unknown,
): AmbiguousOutboundStep | undefined {
  if (!isRecord(raw)) return undefined;
  const stage =
    typeof raw.stage === "string" && VALID_AMBIGUOUS_STAGES.has(raw.stage)
      ? (raw.stage as AmbiguousOutboundStage)
      : undefined;
  const index =
    typeof raw.index === "number" &&
    Number.isInteger(raw.index) &&
    raw.index >= 0
      ? raw.index
      : undefined;
  const errorCode =
    typeof raw.errorCode === "string" ? raw.errorCode.trim() : "";
  if (!stage || index === undefined || !errorCode) return undefined;
  return { stage, index, errorCode };
}

function parseOutboundInFlightIntent(
  raw: unknown,
): OutboundInFlightIntent | undefined {
  if (!isRecord(raw)) return undefined;
  const intentId =
    typeof raw.intentId === "string" && raw.intentId.trim()
      ? raw.intentId.trim()
      : undefined;
  const stage =
    typeof raw.stage === "string" && VALID_AMBIGUOUS_STAGES.has(raw.stage)
      ? (raw.stage as AmbiguousOutboundStage)
      : undefined;
  const index =
    typeof raw.index === "number" &&
    Number.isInteger(raw.index) &&
    raw.index >= 0
      ? raw.index
      : undefined;
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  const roomSeq =
    typeof raw.roomSeq === "number" &&
    Number.isSafeInteger(raw.roomSeq) &&
    raw.roomSeq >= 1
      ? raw.roomSeq
      : undefined;
  const messageId =
    typeof raw.messageId === "string" && raw.messageId.trim()
      ? raw.messageId.trim()
      : undefined;
  const roomEpoch =
    typeof raw.roomEpoch === "number" &&
    Number.isSafeInteger(raw.roomEpoch) &&
    raw.roomEpoch >= 0
      ? raw.roomEpoch
      : undefined;
  if (!stage || index === undefined || !roomId || roomSeq === undefined) {
    return undefined;
  }
  return {
    ...(intentId ? { intentId } : {}),
    stage,
    index,
    ...(messageId ? { messageId } : {}),
    roomId,
    roomSeq,
    ...(roomEpoch !== undefined ? { roomEpoch } : {}),
  };
}

export function withInFlightOutboundProgress(
  progress: OutboundEventProgress,
  intent: OutboundInFlightIntent,
): OutboundEventProgress {
  return {
    roomId: progress.roomId,
    roomSeq: progress.roomSeq,
    sentChunks: progress.sentChunks,
    cardSent: progress.cardSent,
    cardPersisted: progress.cardPersisted,
    ...(progress.cardPromptedAtMs !== undefined
      ? { cardPromptedAtMs: progress.cardPromptedAtMs }
      : {}),
    ...(progress.cardStatePatch
      ? { cardStatePatch: progress.cardStatePatch }
      : {}),
    sentHtmlAttachments: progress.sentHtmlAttachments,
    sentDocuments: progress.sentDocuments,
    inFlightIntent: intent,
    ...(progress.ambiguousDelivery
      ? { ambiguousDelivery: progress.ambiguousDelivery }
      : {}),
  };
}

export function clearInFlightOutboundProgress(
  progress: OutboundEventProgress,
): OutboundEventProgress {
  if (!progress.inFlightIntent) return progress;
  return {
    roomId: progress.roomId,
    roomSeq: progress.roomSeq,
    sentChunks: progress.sentChunks,
    cardSent: progress.cardSent,
    cardPersisted: progress.cardPersisted,
    ...(progress.cardPromptedAtMs !== undefined
      ? { cardPromptedAtMs: progress.cardPromptedAtMs }
      : {}),
    ...(progress.cardStatePatch
      ? { cardStatePatch: progress.cardStatePatch }
      : {}),
    sentHtmlAttachments: progress.sentHtmlAttachments,
    sentDocuments: progress.sentDocuments,
    ...(progress.ambiguousDelivery
      ? { ambiguousDelivery: progress.ambiguousDelivery }
      : {}),
    ...(progress.ambiguousPersistPending
      ? { ambiguousPersistPending: true }
      : {}),
    ...(progress.checkpointPersistPending
      ? { checkpointPersistPending: true }
      : {}),
    ...(progress.pendingCheckpointPatch
      ? { pendingCheckpointPatch: progress.pendingCheckpointPatch }
      : {}),
    ...(progress.pendingCheckpointIntentId
      ? { pendingCheckpointIntentId: progress.pendingCheckpointIntentId }
      : {}),
    ...(progress.pendingCheckpointRoomEpoch !== undefined
      ? { pendingCheckpointRoomEpoch: progress.pendingCheckpointRoomEpoch }
      : {}),
    ...(progress.pendingCheckpointFailure
      ? { pendingCheckpointFailure: progress.pendingCheckpointFailure }
      : {}),
    ...(progress.ambiguousIntentId
      ? { ambiguousIntentId: progress.ambiguousIntentId }
      : {}),
  };
}

export function serializeOutboundEventProgress(
  progress: OutboundEventProgress,
): Record<string, unknown> {
  return {
    roomId: progress.roomId,
    roomSeq: progress.roomSeq,
    sentChunks: progress.sentChunks,
    cardSent: progress.cardSent,
    cardPersisted: progress.cardPersisted,
    ...(progress.cardPromptedAtMs !== undefined
      ? { cardPromptedAtMs: progress.cardPromptedAtMs }
      : {}),
    ...(progress.cardStatePatch
      ? { cardStatePatch: progress.cardStatePatch }
      : {}),
    sentHtmlAttachments: progress.sentHtmlAttachments,
    sentDocuments: progress.sentDocuments,
    ...(progress.inFlightIntent
      ? { inFlightIntent: progress.inFlightIntent }
      : {}),
    ...(progress.ambiguousDelivery
      ? { ambiguousDelivery: progress.ambiguousDelivery }
      : {}),
  };
}

export function withAmbiguousOutboundProgress(
  progress: OutboundEventProgress | undefined,
  stage: AmbiguousOutboundStage,
  index: number,
  errorCode: string,
  ambiguousPersistPending = true,
): OutboundEventProgress | undefined {
  if (!progress) return undefined;
  const capturedIntentId =
    progress.inFlightIntent?.intentId ?? progress.ambiguousIntentId;
  const {
    checkpointPersistPending: _cpPending,
    pendingCheckpointPatch: _cpPatch,
    pendingCheckpointIntentId: _cpIntentId,
    pendingCheckpointRoomEpoch: _cpRoomEpoch,
    pendingCheckpointFailure: _cpFailure,
    ambiguousIntentId: _prevAmbIntentId,
    ...cleaned
  } = clearInFlightOutboundProgress(progress);
  return {
    ...cleaned,
    ambiguousDelivery: { stage, index, errorCode },
    ...(ambiguousPersistPending ? { ambiguousPersistPending: true } : {}),
    ...(ambiguousPersistPending && capturedIntentId
      ? { ambiguousIntentId: capturedIntentId }
      : {}),
  };
}

/** Strips all transient in-memory-only checkpoint/ambiguous persistence flags. */
export function stripTransientOutboundProgressFields(
  progress: OutboundEventProgress,
): OutboundEventProgress {
  const {
    ambiguousPersistPending: _ambPending,
    ambiguousIntentId: _ambIntent,
    checkpointPersistPending: _cpPending,
    pendingCheckpointPatch: _cpPatch,
    pendingCheckpointIntentId: _cpIntentId,
    pendingCheckpointRoomEpoch: _cpRoomEpoch,
    pendingCheckpointFailure: _cpFailure,
    ...durable
  } = clearInFlightOutboundProgress(progress);
  return durable;
}

export function parseOutboundEventProgress(
  raw: unknown,
): OutboundEventProgress | undefined {
  if (!isRecord(raw)) return undefined;
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  const roomSeq = typeof raw.roomSeq === "number" ? raw.roomSeq : 0;
  const sentChunks = typeof raw.sentChunks === "number" ? raw.sentChunks : 0;
  const cardSent = raw.cardSent === true;
  const cardPersisted = raw.cardPersisted === true;
  const cardPromptedAtMs =
    typeof raw.cardPromptedAtMs === "number" &&
    Number.isFinite(raw.cardPromptedAtMs) &&
    raw.cardPromptedAtMs > 0
      ? raw.cardPromptedAtMs
      : undefined;
  const cardStatePatch = isRecord(raw.cardStatePatch)
    ? raw.cardStatePatch
    : undefined;
  const sentHtmlAttachments =
    typeof raw.sentHtmlAttachments === "number" ? raw.sentHtmlAttachments : 0;
  const sentDocuments =
    typeof raw.sentDocuments === "number" ? raw.sentDocuments : 0;
  const inFlightIntent = parseOutboundInFlightIntent(raw.inFlightIntent);
  const ambiguousDelivery = parseAmbiguousOutboundStep(raw.ambiguousDelivery);
  if (
    !roomId ||
    !Number.isSafeInteger(roomSeq) ||
    roomSeq < 1 ||
    !Number.isInteger(sentChunks) ||
    sentChunks < 0 ||
    !Number.isInteger(sentHtmlAttachments) ||
    sentHtmlAttachments < 0 ||
    !Number.isInteger(sentDocuments) ||
    sentDocuments < 0
  ) {
    return undefined;
  }
  return {
    roomId,
    roomSeq,
    sentChunks,
    cardSent,
    cardPersisted,
    ...(cardPromptedAtMs !== undefined ? { cardPromptedAtMs } : {}),
    ...(cardStatePatch ? { cardStatePatch } : {}),
    sentHtmlAttachments,
    sentDocuments,
    ...(inFlightIntent ? { inFlightIntent } : {}),
    ...(ambiguousDelivery ? { ambiguousDelivery } : {}),
  };
}

export function extractActiveCardRef(
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!patch || !isRecord(patch.active_card_ref)) return undefined;
  return patch.active_card_ref;
}

function armedKeyMatchesProgress(
  key: string | undefined,
  progress: OutboundEventProgress,
): boolean {
  if (!key) return false;
  return key.startsWith(`${progress.roomId}:${String(progress.roomSeq)}:`);
}

function armedKeyBelongsToDecision(
  key: string | undefined,
  decisionId: string | undefined,
): boolean {
  if (!key || !decisionId) return false;
  const lastColon = key.lastIndexOf(":");
  if (lastColon <= 0) return false;
  return key.slice(0, lastColon).endsWith(`:${decisionId}`);
}

export interface OutboundProgressRunnerLike {
  roomId: string | undefined;
  outboundSeq: number;
  outboundProgress?: OutboundEventProgress | undefined;
  armedCardProgressKey?: string | undefined;
}

/**
 * Cleans up any stale same-room `outboundProgress` (including old `cardSent`
 * entries) and `armedCardProgressKey` that belong to a superseded card or have
 * been covered by the room's newer watermark or replacement card `nextCard`.
 */
export function pruneSupersededSameRoomOutboundProgress(
  runner: OutboundProgressRunnerLike,
  options: {
    readonly roomId: string | undefined;
    readonly coveredSeq: number;
    readonly supersededDecisionId?: string | undefined;
    readonly supersededRoomSeq?: number | undefined;
    readonly nextCard?: PendingCardState | undefined;
    readonly dbProgress?: OutboundEventProgress | undefined;
  },
): void {
  const effectiveRoomId = options.roomId ?? runner.roomId;
  const nextCardOrigin = readPendingCardOriginMeta(options.nextCard);
  const nextCardSeq =
    nextCardOrigin.roomSeq !== undefined &&
    (!nextCardOrigin.roomId ||
      !effectiveRoomId ||
      nextCardOrigin.roomId === effectiveRoomId)
      ? nextCardOrigin.roomSeq
      : 0;
  const effectiveCoveredSeq = Math.max(
    options.coveredSeq,
    runner.outboundSeq,
    nextCardSeq,
  );
  const readProgressDecisionId = (
    progress: OutboundEventProgress,
  ): string | undefined => {
    const ref = extractActiveCardRef(progress.cardStatePatch);
    return ref && typeof ref.decisionId === "string" && ref.decisionId.trim()
      ? ref.decisionId.trim()
      : undefined;
  };
  const isStaleForSync = (progress: OutboundEventProgress): boolean => {
    if (effectiveRoomId && progress.roomId !== effectiveRoomId) {
      return true;
    }
    const refDecisionId = readProgressDecisionId(progress);
    if (options.supersededDecisionId) {
      if (refDecisionId === options.supersededDecisionId) {
        return true;
      }
      if (
        armedKeyMatchesProgress(runner.armedCardProgressKey, progress) &&
        armedKeyBelongsToDecision(
          runner.armedCardProgressKey,
          options.supersededDecisionId,
        )
      ) {
        return true;
      }
      if (
        options.supersededRoomSeq !== undefined &&
        progress.roomSeq <= options.supersededRoomSeq &&
        (!options.nextCard || refDecisionId !== options.nextCard.decisionId)
      ) {
        return true;
      }
    }
    if (
      options.nextCard &&
      nextCardSeq > 0 &&
      progress.roomSeq < nextCardSeq &&
      refDecisionId !== options.nextCard.decisionId
    ) {
      return true;
    }
    return false;
  };

  const validDbProgress =
    options.dbProgress && !isStaleForSync(options.dbProgress)
      ? options.dbProgress
      : undefined;
  const localProgress = runner.outboundProgress;
  const localStrictlyNewerThanDb = Boolean(
    localProgress &&
    !isStaleForSync(localProgress) &&
    localProgress.roomSeq > effectiveCoveredSeq &&
    (!validDbProgress || localProgress.roomSeq > validDbProgress.roomSeq),
  );

  if (validDbProgress && !localStrictlyNewerThanDb) {
    runner.outboundProgress = validDbProgress;
    if (
      !armedKeyMatchesProgress(runner.armedCardProgressKey, validDbProgress)
    ) {
      runner.armedCardProgressKey = undefined;
    }
  } else if (localProgress && !localStrictlyNewerThanDb) {
    const refDecisionId = readProgressDecisionId(localProgress);
    const matchesNextCard = Boolean(
      options.nextCard &&
      ((refDecisionId !== undefined &&
        refDecisionId === options.nextCard.decisionId) ||
        (nextCardSeq > 0 &&
          localProgress.roomSeq === nextCardSeq &&
          (!refDecisionId || refDecisionId === options.nextCard.decisionId))),
    );
    const coveredByWatermark =
      localProgress.roomSeq < effectiveCoveredSeq ||
      (localProgress.roomSeq <= effectiveCoveredSeq &&
        !validDbProgress &&
        !matchesNextCard);
    if (isStaleForSync(localProgress) || coveredByWatermark) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    }
  }

  if (
    !runner.outboundProgress ||
    !armedKeyMatchesProgress(
      runner.armedCardProgressKey,
      runner.outboundProgress,
    ) ||
    armedKeyBelongsToDecision(
      runner.armedCardProgressKey,
      options.supersededDecisionId,
    )
  ) {
    runner.armedCardProgressKey = undefined;
  }
}
