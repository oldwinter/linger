import { isRecord } from "@linger/service-kit";
import type {
  PendingApprovalCardState,
  PendingCardState,
  PendingQuestionCardState,
  PendingQuestionStep,
} from "@linger/service-kit/channel-bridge";
import { sha256Hex } from "@linger/service-kit/node";

import { extractDiscordBotIdFromToken } from "./providers/discord/protocol.js";
import { extractTelegramBotIdFromToken } from "./providers/telegram/protocol.js";
import {
  attachPendingApprovalReactionMeta,
  isValidPayloadDigest,
  parsePendingApprovalReactionMeta,
} from "./reaction-approval-lingerx.js";
import type { InternalIMChannelBinding } from "./teamhub-client.js";

export function isMarkdownFile(filename: string, mediaType?: string): boolean {
  const lowerName = filename.toLowerCase();
  const lowerType = mediaType?.toLowerCase();
  return (
    lowerType === "text/markdown" ||
    lowerType === "text/x-markdown" ||
    lowerName.endsWith(".md") ||
    lowerName.endsWith(".markdown")
  );
}

export function readableDocumentFilename(
  downloadedFilename: string | undefined,
  fallbackLabel: string,
  markdown: boolean,
): string {
  const preferred =
    downloadedFilename && downloadedFilename.toLowerCase() !== "latest.md"
      ? downloadedFilename
      : fallbackLabel;
  const safe = (preferred.trim() || "document").replace(/[\\/:*?"<>|]/g, "_");
  if (!markdown) return safe;
  return /\.(md|markdown)$/i.test(safe) ? safe : `${safe}.md`;
}

export function bindingFingerprint(binding: InternalIMChannelBinding): string {
  return sha256Hex(
    JSON.stringify({
      provider: binding.provider,
      credentials: binding.credentials,
      config: binding.config,
    }),
  );
}

export function resolveBindingBotKey(
  binding: InternalIMChannelBinding,
): string | undefined {
  const cfgBotId =
    typeof binding.config.bot_id === "string"
      ? binding.config.bot_id.trim()
      : "";
  if (cfgBotId) return `${binding.provider}:${cfgBotId}`;
  if (binding.provider === "telegram" || binding.provider === "discord") {
    const token =
      typeof binding.credentials.bot_token === "string"
        ? binding.credentials.bot_token.trim()
        : "";
    const extracted =
      binding.provider === "telegram"
        ? extractTelegramBotIdFromToken(token)
        : extractDiscordBotIdFromToken(token);
    if (extracted) return `${binding.provider}:${extracted}`;
  }
  return undefined;
}

export function resolveInitialBindingRoomState(
  binding: InternalIMChannelBinding,
): {
  readonly roomId: string | undefined;
  readonly outboundSeq: number;
  readonly pendingCard: PendingCardState | undefined;
} {
  const switchedFromPersistedOutbound = Boolean(
    binding.another_me_room_id &&
    binding.outbound_room_id &&
    binding.another_me_room_id !== binding.outbound_room_id,
  );
  return {
    roomId: binding.another_me_room_id || binding.outbound_room_id,
    outboundSeq: switchedFromPersistedOutbound ? 0 : binding.outbound_room_seq,
    pendingCard: switchedFromPersistedOutbound
      ? undefined
      : parsePendingCardState(binding.pending_card),
  };
}

export interface PendingCardOriginMeta {
  readonly roomId?: string;
  readonly roomSeq?: number;
}

type PendingCardWithOriginMeta = PendingCardState & PendingCardOriginMeta;

export function parsePendingCardOriginMeta(
  raw: Record<string, unknown> | undefined,
): PendingCardOriginMeta {
  if (!raw || !isRecord(raw)) return {};
  const roomId =
    typeof raw.roomId === "string" && raw.roomId.trim()
      ? raw.roomId.trim()
      : undefined;
  const roomSeq =
    typeof raw.roomSeq === "number" &&
    Number.isSafeInteger(raw.roomSeq) &&
    raw.roomSeq >= 1
      ? raw.roomSeq
      : undefined;
  return {
    ...(roomId ? { roomId } : {}),
    ...(roomSeq !== undefined ? { roomSeq } : {}),
  };
}

/** Attaches optional room origin coordinates `(roomId, roomSeq)` onto a PendingCardState. */
export function attachPendingCardOriginMeta(
  card: PendingCardState,
  origin: PendingCardOriginMeta,
): PendingCardState {
  if (!origin.roomId && origin.roomSeq === undefined) return card;
  const enriched: PendingCardWithOriginMeta = {
    ...card,
    ...(origin.roomId ? { roomId: origin.roomId } : {}),
    ...(origin.roomSeq !== undefined ? { roomSeq: origin.roomSeq } : {}),
  };
  return enriched;
}

/** Reads optional room origin coordinates `(roomId, roomSeq)` from a PendingCardState. */
export function readPendingCardOriginMeta(
  card: PendingCardState | undefined,
): PendingCardOriginMeta {
  if (!card) return {};
  return parsePendingCardOriginMeta(card as unknown as Record<string, unknown>);
}

export function parsePendingCardState(
  raw: Record<string, unknown> | undefined,
): PendingCardState | undefined {
  if (!raw || !isRecord(raw)) return undefined;
  const originMeta = parsePendingCardOriginMeta(raw);
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  const messageId =
    typeof raw.messageId === "string" && raw.messageId.trim()
      ? raw.messageId.trim()
      : undefined;
  const lastExternalId =
    typeof raw.lastExternalId === "string" && raw.lastExternalId.trim()
      ? raw.lastExternalId.trim()
      : undefined;
  const parsedHandledIds: string[] = [];
  if (Array.isArray(raw.handledExternalIds)) {
    for (const item of raw.handledExternalIds) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed && !parsedHandledIds.includes(trimmed)) {
          parsedHandledIds.push(trimmed);
        }
      }
    }
  }
  if (lastExternalId && !parsedHandledIds.includes(lastExternalId)) {
    parsedHandledIds.push(lastExternalId);
  }
  const handledExternalIds =
    parsedHandledIds.length > 0 ? parsedHandledIds : undefined;
  const version = typeof raw.version === "number" ? raw.version : 0;
  if (!decisionId || !Number.isInteger(version) || version < 1) {
    return undefined;
  }
  const promptedAtMs =
    typeof raw.promptedAtMs === "number" &&
    Number.isFinite(raw.promptedAtMs) &&
    raw.promptedAtMs > 0
      ? raw.promptedAtMs
      : undefined;
  if (raw.kind === "approval" && typeof raw.title === "string") {
    const decisionKind =
      typeof raw.decisionKind === "string" ? raw.decisionKind : "approval";
    const approval: PendingApprovalCardState = {
      kind: "approval",
      decisionId,
      ...(messageId ? { messageId } : {}),
      version,
      title: raw.title,
      decisionKind,
      ...(promptedAtMs !== undefined ? { promptedAtMs } : {}),
    };
    return attachPendingCardOriginMeta(
      attachPendingApprovalReactionMeta(
        approval,
        parsePendingApprovalReactionMeta(raw),
      ),
      originMeta,
    );
  }
  if (
    raw.kind === "question" &&
    typeof raw.currentIndex === "number" &&
    Array.isArray(raw.questions) &&
    isRecord(raw.answers)
  ) {
    const questions: PendingQuestionStep[] = [];
    for (const q of raw.questions) {
      if (
        !isRecord(q) ||
        typeof q.id !== "string" ||
        typeof q.prompt !== "string" ||
        (q.input !== "radio" && q.input !== "checkbox") ||
        !Array.isArray(q.options)
      ) {
        return undefined;
      }
      const options: Array<{ readonly id: string; readonly label: string }> =
        [];
      for (const opt of q.options) {
        if (
          !isRecord(opt) ||
          typeof opt.id !== "string" ||
          typeof opt.label !== "string"
        ) {
          return undefined;
        }
        options.push({ id: opt.id, label: opt.label });
      }
      questions.push({
        id: q.id,
        prompt: q.prompt,
        input: q.input,
        options,
      });
    }
    const answers: Record<string, string | readonly string[]> = {};
    for (const [k, v] of Object.entries(raw.answers)) {
      if (typeof v === "string") {
        answers[k] = v;
      } else if (
        Array.isArray(v) &&
        v.every((item): item is string => typeof item === "string")
      ) {
        answers[k] = v;
      }
    }
    const questionCard: PendingQuestionCardState = {
      kind: "question",
      decisionId,
      ...(messageId ? { messageId } : {}),
      ...(lastExternalId ? { lastExternalId } : {}),
      ...(handledExternalIds ? { handledExternalIds } : {}),
      version,
      title: typeof raw.title === "string" ? raw.title : "",
      currentIndex: raw.currentIndex,
      questions,
      answers,
      ...(promptedAtMs !== undefined ? { promptedAtMs } : {}),
    };
    return attachPendingCardOriginMeta(questionCard, originMeta);
  }
  return undefined;
}

export interface BoundReactionInboundIntent {
  readonly kind: "reaction";
  readonly sourceExternalId: string;
  readonly cardId: string;
  readonly decisionId: string;
  readonly version: number;
  readonly digest?: string;
  readonly decision: "approve" | "deny";
  readonly roomId?: string;
  readonly roomEpoch?: number;
}

export type BoundInboundIntent =
  | {
      readonly kind: "card";
      readonly decisionId: string;
      readonly version: number;
      readonly cardKind: "approval" | "question";
      readonly stepIndex?: number;
    }
  | BoundReactionInboundIntent
  | { readonly kind: "command" }
  | {
      readonly kind: "chat";
    };

export interface PersistedInboundIntentEntry {
  readonly externalId: string;
  readonly intent: BoundInboundIntent;
}

export function parseInboundIntents(
  raw: unknown,
  maxEntries = 100,
): Map<string, BoundInboundIntent> {
  const map = new Map<string, BoundInboundIntent>();
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const externalId =
      typeof item.externalId === "string" ? item.externalId.trim() : "";
    if (!externalId || !isRecord(item.intent)) continue;
    const rawIntent = item.intent;
    if (rawIntent.kind === "command") {
      map.set(externalId, { kind: "command" });
    } else if (rawIntent.kind === "chat") {
      map.set(externalId, { kind: "chat" });
    } else if (rawIntent.kind === "card") {
      const decisionId =
        typeof rawIntent.decisionId === "string"
          ? rawIntent.decisionId.trim()
          : "";
      const version =
        typeof rawIntent.version === "number" &&
        Number.isInteger(rawIntent.version) &&
        rawIntent.version >= 1
          ? rawIntent.version
          : undefined;
      const cardKind =
        rawIntent.cardKind === "approval" || rawIntent.cardKind === "question"
          ? rawIntent.cardKind
          : undefined;
      const stepIndex =
        typeof rawIntent.stepIndex === "number" &&
        Number.isInteger(rawIntent.stepIndex) &&
        rawIntent.stepIndex >= 0
          ? rawIntent.stepIndex
          : undefined;
      if (decisionId && version !== undefined && cardKind) {
        if (cardKind === "question" && stepIndex === undefined) continue;
        map.set(externalId, {
          kind: "card",
          decisionId,
          version,
          cardKind,
          ...(stepIndex !== undefined ? { stepIndex } : {}),
        });
      }
    } else if (rawIntent.kind === "reaction") {
      const sourceExternalId =
        typeof rawIntent.sourceExternalId === "string" &&
        rawIntent.sourceExternalId.trim()
          ? rawIntent.sourceExternalId.trim()
          : externalId;
      const decisionId =
        typeof rawIntent.decisionId === "string" && rawIntent.decisionId.trim()
          ? rawIntent.decisionId.trim()
          : typeof rawIntent.cardId === "string"
            ? rawIntent.cardId.trim()
            : "";
      const cardId =
        typeof rawIntent.cardId === "string" && rawIntent.cardId.trim()
          ? rawIntent.cardId.trim()
          : decisionId;
      const version =
        typeof rawIntent.version === "number" &&
        Number.isInteger(rawIntent.version) &&
        rawIntent.version >= 1
          ? rawIntent.version
          : undefined;
      const decision =
        rawIntent.decision === "approve" || rawIntent.decision === "deny"
          ? rawIntent.decision
          : undefined;
      const digest = isValidPayloadDigest(rawIntent.digest)
        ? rawIntent.digest
        : undefined;
      const roomId =
        typeof rawIntent.roomId === "string" && rawIntent.roomId.trim()
          ? rawIntent.roomId.trim()
          : undefined;
      const roomEpoch =
        typeof rawIntent.roomEpoch === "number" &&
        Number.isSafeInteger(rawIntent.roomEpoch) &&
        rawIntent.roomEpoch >= 0
          ? rawIntent.roomEpoch
          : undefined;
      if (decisionId && cardId && version !== undefined && decision) {
        map.set(externalId, {
          kind: "reaction",
          sourceExternalId,
          cardId,
          decisionId,
          version,
          ...(digest ? { digest } : {}),
          decision,
          ...(roomId ? { roomId } : {}),
          ...(roomEpoch !== undefined ? { roomEpoch } : {}),
        });
      }
    }
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  return map;
}

export function serializeInboundIntents(
  map: ReadonlyMap<string, BoundInboundIntent>,
): PersistedInboundIntentEntry[] {
  const out: PersistedInboundIntentEntry[] = [];
  for (const [externalId, intent] of map) {
    out.push({ externalId, intent });
  }
  return out;
}

export interface ExpectedPendingCardTarget {
  readonly decisionId: string;
  readonly version?: number;
  readonly cardKind?: "approval" | "question";
  readonly stepIndex?: number;
}

export function matchesPendingCardTarget(
  card: PendingCardState | undefined,
  target: ExpectedPendingCardTarget,
): boolean {
  if (!card) return false;
  if (card.decisionId !== target.decisionId) return false;
  if (target.version !== undefined && card.version !== target.version) {
    return false;
  }
  if (target.cardKind !== undefined && card.kind !== target.cardKind) {
    return false;
  }
  if (target.stepIndex !== undefined) {
    if (card.kind !== "question" || card.currentIndex !== target.stepIndex) {
      return false;
    }
  }
  return true;
}

export interface PendingCardTransition {
  readonly roomId: string;
  readonly roomSeq: number;
  readonly decisionId: string;
  readonly version: number;
  readonly cardKind: "approval" | "question";
  readonly stepIndex?: number;
  readonly messageId?: string;
  readonly supersededCardId?: string;
}

export function parsePendingCardTransition(
  raw: unknown,
): PendingCardTransition | undefined {
  if (!isRecord(raw)) return undefined;
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  const roomSeq = typeof raw.roomSeq === "number" ? raw.roomSeq : 0;
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  const version = typeof raw.version === "number" ? raw.version : 0;
  const cardKind =
    raw.cardKind === "approval" || raw.cardKind === "question"
      ? raw.cardKind
      : undefined;
  const stepIndex =
    typeof raw.stepIndex === "number" &&
    Number.isInteger(raw.stepIndex) &&
    raw.stepIndex >= 0
      ? raw.stepIndex
      : undefined;
  const messageId =
    typeof raw.messageId === "string" && raw.messageId.trim()
      ? raw.messageId.trim()
      : undefined;
  const supersededCardId =
    typeof raw.supersededCardId === "string" && raw.supersededCardId.trim()
      ? raw.supersededCardId.trim()
      : undefined;
  if (
    !roomId ||
    !Number.isSafeInteger(roomSeq) ||
    roomSeq < 1 ||
    !decisionId ||
    !Number.isInteger(version) ||
    version < 1 ||
    !cardKind
  ) {
    return undefined;
  }
  return {
    roomId,
    roomSeq,
    decisionId,
    version,
    cardKind,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(messageId ? { messageId } : {}),
    ...(supersededCardId ? { supersededCardId } : {}),
  };
}

export function isSamePendingCardTransition(
  a: PendingCardTransition | undefined,
  b: PendingCardTransition | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.roomId === b.roomId &&
    a.roomSeq === b.roomSeq &&
    a.decisionId === b.decisionId &&
    a.version === b.version &&
    a.cardKind === b.cardKind &&
    a.stepIndex === b.stepIndex &&
    a.messageId === b.messageId
  );
}

export type PendingQuestionDeliveryPhase =
  | "dispatching_question"
  | "sent_question";

export function isPendingCardAlreadyAdvanced(
  current: PendingCardState | undefined,
  incoming: PendingCardState,
): boolean {
  if (!current || current.decisionId !== incoming.decisionId) {
    return false;
  }
  if (current.version > incoming.version) {
    return true;
  }
  if (
    current.version === incoming.version &&
    current.kind === "question" &&
    incoming.kind === "question" &&
    current.currentIndex > incoming.currentIndex
  ) {
    return true;
  }
  return false;
}

export function hasAdvancedQuestionDeliveryForCard(
  delivery: PendingQuestionDeliveryProgress | undefined,
  incoming: PendingCardState,
): boolean {
  return Boolean(
    delivery &&
    incoming.kind === "question" &&
    delivery.decisionId === incoming.decisionId &&
    delivery.version === incoming.version &&
    delivery.stepIndex > incoming.currentIndex,
  );
}

/**
 * Returns true when a persisted `pending_question_delivery` WAL MUST be
 * preserved while processing an outbound event at `(eventRoomId, eventRoomSeq)`
 * — protecting the card's own WAL (unless `allowSelf`) and any later card's
 * WAL in the same room (`wal.roomSeq > eventRoomSeq`, or an untagged same-room
 * WAL before initial outbound catch-up finishes).
 */
export function isQuestionDeliveryProtectedForEvent(
  wal: PendingQuestionDeliveryProgress | undefined,
  eventRoomId: string | undefined,
  eventRoomSeq: number,
  options: {
    readonly currentDecisionId?: string | undefined;
    readonly allowSelf?: boolean;
    readonly initialOutboundSynced?: boolean | undefined;
  } = {},
): boolean {
  if (!wal) return false;
  if (wal.roomId && eventRoomId && wal.roomId !== eventRoomId) {
    return false;
  }
  if (
    options.currentDecisionId &&
    wal.decisionId === options.currentDecisionId
  ) {
    return !options.allowSelf;
  }
  if (wal.roomId && eventRoomId && wal.roomId === eventRoomId) {
    if (wal.roomSeq !== undefined) {
      return wal.roomSeq > eventRoomSeq;
    }
    return options.initialOutboundSynced !== true;
  }
  if (wal.roomSeq !== undefined && wal.roomSeq > eventRoomSeq) {
    return true;
  }
  return false;
}

export interface QuestionDeliveryWalTarget {
  readonly roomId: string | undefined;
  readonly roomSeq: number | undefined;
  readonly decisionId: string;
  /**
   * True when `roomSeq` fell back to the room's committed watermark rather than
   * the card's exact origin `room_seq`. Since distinct decision cards in the
   * same room never share a `room_seq`, a same-room WAL with
   * `wal.roomSeq >= roomSeq` strictly supersedes any different card bounded
   * above by `roomSeq`.
   */
  readonly roomSeqIsUpperBound?: boolean;
}

/**
 * Returns the existing `pending_question_delivery` WAL when it belongs to a
 * different, newer card in the same room (`wal.roomSeq > target.roomSeq`,
 * `wal.roomSeq >= target.roomSeq` when `target.roomSeq` is a watermark upper
 * bound, or an untagged same-room WAL before initial outbound catch-up
 * finishes) and therefore MUST NOT be overwritten or cleared by `target`.
 */
export function findSupersedingQuestionDeliveryWal(
  wal: PendingQuestionDeliveryProgress | undefined,
  target: QuestionDeliveryWalTarget,
  options: { readonly initialOutboundSynced?: boolean | undefined } = {},
): PendingQuestionDeliveryProgress | undefined {
  if (!wal || wal.decisionId === target.decisionId) return undefined;
  if (wal.roomId && target.roomId && wal.roomId !== target.roomId) {
    return undefined;
  }
  if (wal.roomSeq !== undefined) {
    if (
      target.roomSeq === undefined ||
      wal.roomSeq > target.roomSeq ||
      (target.roomSeqIsUpperBound === true && wal.roomSeq >= target.roomSeq)
    ) {
      return wal;
    }
    return undefined;
  }
  if (options.initialOutboundSynced !== true) {
    return wal;
  }
  return undefined;
}

export interface PendingQuestionDeliveryProgress {
  readonly phase: PendingQuestionDeliveryPhase;
  readonly decisionId: string;
  readonly version: number;
  readonly stepIndex: number;
  readonly questionIndex: number;
  readonly sourceExternalId: string;
  readonly sentChunks: number;
  /**
   * Non-negative chunk index (`0..totalChunks-1`) when a physical chunk or
   * final card POST is currently in flight. Cleared (`undefined`) at clean
   * between-chunk checkpoints (`resumePending: true`) so cold restarts resume
   * deterministically when `inFlightChunk === undefined` and fail closed as
   * `uncertainRestart` ONLY when a crash happened while a chunk was in flight.
   */
  readonly inFlightChunk?: number;
  readonly cardSent: boolean;
  readonly roomId?: string;
  readonly roomSeq?: number;
  readonly messageId?: string;
  readonly sentMessageId?: string | number;
  readonly sendPatch?: Record<string, unknown>;
  readonly sentAtMs?: number;
  /**
   * Authoritative next question step state (including the prior step's answer
   * and handled external IDs) pre-written into the WAL so crash/write-failure
   * recovery commits the exact step even when the triggering event is never
   * replayed (e.g. Discord Gateway interactions).
   */
  readonly nextState?: PendingQuestionCardState;
  /**
   * Exact formatted prompt text for `stepIndex`, persisted in the WAL so
   * background/restart resume of a partially-sent multi-chunk question splits
   * identically and sends ONLY remaining unsent chunks.
   */
  readonly nextPrompt?: string;
  /**
   * Durable marker set when a prefix chunk (`sentChunks > 0`) was already sent
   * and the next chunk/card failed with a confirmed-not-sent outcome (e.g. HTTP
   * 429 or pre-send active check 503), authorizing automatic background/restart
   * resume of ONLY the unsent suffix without duplicating sent chunks.
   */
  readonly resumePending?: boolean;
  /**
   * Durable marker set when a provider 2xx response lacked a message ID during
   * next-question delivery so subsequent retries or restarts never re-POST Q2.
   */
  readonly ambiguousDelivery?: boolean;
  readonly ambiguousErrorCode?: string;
  /**
   * In-memory only (never persisted): true when the previous send attempt for
   * this `dispatching_question` WAL was authoritatively confirmed not sent
   * (e.g. HTTP 429) and DB cleanup failed transiently.
   */
  readonly confirmedNotSent?: boolean;
  /**
   * In-memory only (never persisted): true when a `dispatching_question`
   * marker was hydrated on cold start/restart, meaning a prior process may
   * have sent the question before crashing without persisting a receipt.
   */
  readonly uncertainRestart?: boolean;
}

export function serializePendingQuestionDeliveryProgress(
  progress: PendingQuestionDeliveryProgress,
): Record<string, unknown> {
  return {
    phase: progress.phase,
    decisionId: progress.decisionId,
    version: progress.version,
    stepIndex: progress.stepIndex,
    questionIndex: progress.questionIndex,
    sourceExternalId: progress.sourceExternalId,
    sentChunks: progress.sentChunks,
    ...(progress.inFlightChunk !== undefined
      ? { inFlightChunk: progress.inFlightChunk }
      : {}),
    cardSent: progress.cardSent,
    ...(progress.roomId ? { roomId: progress.roomId } : {}),
    ...(progress.roomSeq !== undefined ? { roomSeq: progress.roomSeq } : {}),
    ...(progress.messageId ? { messageId: progress.messageId } : {}),
    ...(progress.sentMessageId !== undefined
      ? { sentMessageId: progress.sentMessageId }
      : {}),
    ...(progress.sendPatch ? { sendPatch: progress.sendPatch } : {}),
    ...(progress.sentAtMs !== undefined ? { sentAtMs: progress.sentAtMs } : {}),
    ...(progress.nextState ? { nextState: progress.nextState } : {}),
    ...(progress.nextPrompt ? { nextPrompt: progress.nextPrompt } : {}),
    ...(progress.resumePending ? { resumePending: true } : {}),
    ...(progress.ambiguousDelivery ? { ambiguousDelivery: true } : {}),
    ...(progress.ambiguousErrorCode
      ? { ambiguousErrorCode: progress.ambiguousErrorCode }
      : {}),
  };
}

export function parsePendingQuestionDeliveryProgress(
  raw: unknown,
): PendingQuestionDeliveryProgress | undefined {
  if (!isRecord(raw)) return undefined;
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  const version = typeof raw.version === "number" ? raw.version : 0;
  const stepIndex =
    typeof raw.stepIndex === "number"
      ? raw.stepIndex
      : typeof raw.questionIndex === "number"
        ? raw.questionIndex
        : -1;
  const sourceExternalId =
    typeof raw.sourceExternalId === "string" ? raw.sourceExternalId.trim() : "";
  const sentChunks = typeof raw.sentChunks === "number" ? raw.sentChunks : -1;
  const inFlightChunk =
    typeof raw.inFlightChunk === "number" &&
    Number.isInteger(raw.inFlightChunk) &&
    raw.inFlightChunk >= 0
      ? raw.inFlightChunk
      : undefined;
  const cardSent = raw.cardSent === true;
  const roomId =
    typeof raw.roomId === "string" && raw.roomId.trim()
      ? raw.roomId.trim()
      : undefined;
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
  const phase: PendingQuestionDeliveryPhase =
    raw.phase === "sent_question"
      ? "sent_question"
      : raw.phase === "dispatching_question"
        ? "dispatching_question"
        : cardSent
          ? "sent_question"
          : "dispatching_question";
  const sentMessageId =
    typeof raw.sentMessageId === "number" &&
    Number.isSafeInteger(raw.sentMessageId)
      ? raw.sentMessageId
      : typeof raw.sentMessageId === "string" && raw.sentMessageId.trim()
        ? raw.sentMessageId.trim()
        : undefined;
  const sendPatch = isRecord(raw.sendPatch) ? raw.sendPatch : undefined;
  const sentAtMs =
    typeof raw.sentAtMs === "number" &&
    Number.isFinite(raw.sentAtMs) &&
    raw.sentAtMs > 0
      ? raw.sentAtMs
      : undefined;
  const parsedNextCard = isRecord(raw.nextState)
    ? parsePendingCardState(raw.nextState)
    : undefined;
  const nextState =
    parsedNextCard &&
    parsedNextCard.kind === "question" &&
    parsedNextCard.decisionId === decisionId &&
    parsedNextCard.version === version &&
    parsedNextCard.currentIndex === stepIndex
      ? parsedNextCard
      : undefined;
  const nextPrompt =
    typeof raw.nextPrompt === "string" && raw.nextPrompt.length > 0
      ? raw.nextPrompt
      : undefined;
  const resumePending = raw.resumePending === true;
  const ambiguousDelivery = raw.ambiguousDelivery === true;
  const ambiguousErrorCode =
    typeof raw.ambiguousErrorCode === "string" && raw.ambiguousErrorCode.trim()
      ? raw.ambiguousErrorCode.trim()
      : undefined;
  if (
    !decisionId ||
    !sourceExternalId ||
    !Number.isInteger(version) ||
    version < 1 ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    !Number.isInteger(sentChunks) ||
    sentChunks < 0
  ) {
    return undefined;
  }
  return {
    phase,
    decisionId,
    version,
    stepIndex,
    questionIndex: stepIndex,
    sourceExternalId,
    sentChunks,
    ...(inFlightChunk !== undefined && phase !== "sent_question" && !cardSent
      ? { inFlightChunk }
      : {}),
    cardSent: phase === "sent_question" ? true : cardSent,
    ...(roomId ? { roomId } : {}),
    ...(roomSeq !== undefined ? { roomSeq } : {}),
    ...(messageId ? { messageId } : {}),
    ...(sentMessageId !== undefined ? { sentMessageId } : {}),
    ...(sendPatch ? { sendPatch } : {}),
    ...(sentAtMs !== undefined ? { sentAtMs } : {}),
    ...(nextState ? { nextState } : {}),
    ...(nextPrompt ? { nextPrompt } : {}),
    ...(resumePending ? { resumePending: true } : {}),
    ...(ambiguousDelivery ? { ambiguousDelivery: true } : {}),
    ...(ambiguousErrorCode ? { ambiguousErrorCode } : {}),
  };
}
