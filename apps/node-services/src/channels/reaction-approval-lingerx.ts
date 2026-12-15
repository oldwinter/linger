import { createHash, timingSafeEqual } from "node:crypto";

import { isRecord } from "@linger/service-kit";
import type {
  PendingApprovalCardState,
  PendingCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
} from "./teamhub-client.js";

const PAYLOAD_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_HANDLED_REACTION_IDS = 200;

// Unicode thumbs-up / thumbs-down with optional skin-tone modifier (U+1F3FB..U+1F3FF)
// and optional variation selector (U+FE0F). Strictly matches emoji reactions —
// never natural-language prose.
const THUMBS_UP_UNICODE_RE = /^\u{1F44D}(?:[\u{1F3FB}-\u{1F3FF}])?\uFE0F?$/u;
const THUMBS_DOWN_UNICODE_RE = /^\u{1F44E}(?:[\u{1F3FB}-\u{1F3FF}])?\uFE0F?$/u;

const THUMBS_UP_SHORTCODES = new Set([
  "+1",
  ":+1:",
  "thumbsup",
  ":thumbsup:",
  "thumbs_up",
  ":thumbs_up:",
]);

const THUMBS_DOWN_SHORTCODES = new Set([
  "-1",
  ":-1:",
  "thumbsdown",
  ":thumbsdown:",
  "thumbs_down",
  ":thumbs_down:",
]);

/** Structured IM reaction event emitted by multi-provider channel adapters. */
export interface InboundChannelReaction {
  readonly reactionEventId: string;
  readonly senderExternalId: string;
  readonly emoji: string;
  readonly targetExternalMessageId?: string;
  readonly targetDecisionId?: string;
  readonly expectedVersion?: number;
  readonly expectedPayloadDigest?: string;
  readonly receivedAtMs: number;
  readonly adapterStatePatch?: Record<string, unknown>;
}

/** Fork-only security metadata persisted beside a PendingApprovalCardState. */
export interface PendingApprovalReactionMeta {
  readonly payloadDigest?: string;
  readonly expiresAt?: string;
  readonly outboundExternalMessageId?: string;
  readonly outboundExternalMessageIds?: readonly string[];
}

export type PendingApprovalCardWithMeta = PendingApprovalCardState &
  PendingApprovalReactionMeta;

export type ReactionApprovalOutcome =
  | "approved"
  | "denied"
  | "ignored"
  | "duplicate"
  | "rejected_owner_mismatch"
  | "rejected_unsupported_card"
  | "rejected_target_mismatch"
  | "rejected_expired"
  | "rejected_missing_digest"
  | "rejected_digest_mismatch"
  | "conflict"
  | "not_found"
  | "forbidden"
  | "invalid";

export interface ReactionApprovalResult {
  readonly handled: boolean;
  readonly patchPersisted: boolean;
  readonly outcome: ReactionApprovalOutcome;
}

export interface ReactionApprovalRunnerView {
  readonly bindingId: string;
  readonly provider: string;
  readonly ownerExternalId?: string;
  pendingCard: PendingCardState | undefined;
  readonly sendNotice: (text: string) => Promise<void>;
  readonly setTypingBestEffort?: (active: boolean) => void;
}

/** Validates the canonical "sha256:<64-lowercase-hex>" payload digest format. */
export function isValidPayloadDigest(value: unknown): value is string {
  return typeof value === "string" && PAYLOAD_DIGEST_RE.test(value);
}

/** Constant-time string comparison via SHA-256 pre-hashing so lengths never leak. */
export function constantTimeStringEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Classifies an IM reaction emoji into "approve" (👍), "deny" (👎), or undefined.
 * Shortcodes (e.g. "+1", "thumbsup") are only accepted for structured platform
 * reaction events, never for free-form text chat replies.
 */
export function parseApprovalReactionEmoji(
  raw: string,
  options: { readonly allowShortcodes?: boolean } = {},
): "approve" | "deny" | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (THUMBS_UP_UNICODE_RE.test(trimmed)) return "approve";
  if (THUMBS_DOWN_UNICODE_RE.test(trimmed)) return "deny";
  if (options.allowShortcodes) {
    const lower = trimmed.toLowerCase();
    if (THUMBS_UP_SHORTCODES.has(lower)) return "approve";
    if (THUMBS_DOWN_SHORTCODES.has(lower)) return "deny";
  }
  return undefined;
}

/** Resolves the bound owner's external IM user ID from binding config or adapter state. */
export function resolveBoundOwnerExternalId(
  binding: Pick<InternalIMChannelBinding, "config" | "adapter_state">,
): string | undefined {
  const cfgId =
    isRecord(binding.config) &&
    typeof binding.config.remote_user_id === "string"
      ? binding.config.remote_user_id.trim()
      : "";
  if (cfgId) return cfgId;
  const stateId =
    isRecord(binding.adapter_state) &&
    typeof binding.adapter_state.remote_user_id === "string"
      ? binding.adapter_state.remote_user_id.trim()
      : "";
  return stateId || undefined;
}

/** Extracts payload_digest and expires_at from an outbound TeamHub decision card. */
export function extractPendingApprovalReactionMeta(
  card: Record<string, unknown> | undefined,
): PendingApprovalReactionMeta {
  if (!card || !isRecord(card)) return {};
  const payloadDigest = isValidPayloadDigest(card.payload_digest)
    ? card.payload_digest
    : undefined;
  const expiresAt =
    typeof card.expires_at === "string" && card.expires_at.trim()
      ? card.expires_at.trim()
      : undefined;
  return {
    ...(payloadDigest ? { payloadDigest } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function collectTrackedOutboundMessageIds(
  meta: Pick<
    PendingApprovalReactionMeta,
    "outboundExternalMessageId" | "outboundExternalMessageIds"
  >,
): string[] {
  const ids: string[] = [];
  if (Array.isArray(meta.outboundExternalMessageIds)) {
    for (const entry of meta.outboundExternalMessageIds) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (trimmed && !ids.includes(trimmed)) {
        ids.push(trimmed);
      }
    }
  }
  if (typeof meta.outboundExternalMessageId === "string") {
    const trimmed = meta.outboundExternalMessageId.trim();
    if (trimmed && !ids.includes(trimmed)) {
      ids.push(trimmed);
    }
  }
  return ids;
}

/** Reads persisted reaction approval metadata from binding.pending_card JSON. */
export function parsePendingApprovalReactionMeta(
  raw: Record<string, unknown> | undefined,
): PendingApprovalReactionMeta {
  if (!raw || !isRecord(raw)) return {};
  const payloadDigest = isValidPayloadDigest(raw.payloadDigest)
    ? raw.payloadDigest
    : undefined;
  const expiresAt =
    typeof raw.expiresAt === "string" && raw.expiresAt.trim()
      ? raw.expiresAt.trim()
      : undefined;
  const rawSingular =
    typeof raw.outboundExternalMessageId === "string" &&
    raw.outboundExternalMessageId.trim()
      ? raw.outboundExternalMessageId.trim()
      : undefined;
  const rawList = Array.isArray(raw.outboundExternalMessageIds)
    ? raw.outboundExternalMessageIds.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : undefined;
  const trackedIds = collectTrackedOutboundMessageIds({
    ...(rawSingular ? { outboundExternalMessageId: rawSingular } : {}),
    ...(rawList ? { outboundExternalMessageIds: rawList } : {}),
  });
  const outboundExternalMessageId =
    rawSingular ?? trackedIds[trackedIds.length - 1];
  return {
    ...(payloadDigest ? { payloadDigest } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(outboundExternalMessageId ? { outboundExternalMessageId } : {}),
    ...(trackedIds.length > 0
      ? { outboundExternalMessageIds: trackedIds }
      : {}),
  };
}

/** Merges optional reaction security metadata onto a PendingApprovalCardState. */
export function attachPendingApprovalReactionMeta(
  card: PendingCardState,
  meta: PendingApprovalReactionMeta,
): PendingCardState {
  if (card.kind !== "approval") return card;
  const existing = readPendingApprovalReactionMeta(card);
  const trackedIds = collectTrackedOutboundMessageIds({
    outboundExternalMessageIds: [
      ...(existing.outboundExternalMessageIds ?? []),
      ...(existing.outboundExternalMessageId
        ? [existing.outboundExternalMessageId]
        : []),
      ...(meta.outboundExternalMessageIds ?? []),
      ...(meta.outboundExternalMessageId
        ? [meta.outboundExternalMessageId]
        : []),
    ],
  });
  const lastId =
    meta.outboundExternalMessageId?.trim() ||
    trackedIds[trackedIds.length - 1] ||
    existing.outboundExternalMessageId;
  const enriched: PendingApprovalCardWithMeta = {
    ...card,
    ...(meta.payloadDigest ? { payloadDigest: meta.payloadDigest } : {}),
    ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
    ...(lastId ? { outboundExternalMessageId: lastId } : {}),
    ...(trackedIds.length > 0
      ? { outboundExternalMessageIds: trackedIds }
      : {}),
  };
  return enriched;
}

/** Reads reaction approval metadata back from an in-memory PendingCardState. */
export function readPendingApprovalReactionMeta(
  card: PendingCardState | undefined,
): PendingApprovalReactionMeta {
  if (!card || card.kind !== "approval") return {};
  return parsePendingApprovalReactionMeta(
    card as unknown as Record<string, unknown>,
  );
}

/**
 * Provider-agnostic fork adaptation layer for lightweight IM 👍 / 👎 approval
 * reactions. Compatible with WeChat, iMessage, and Wave 1A/1B/2 multi-channel
 * providers without mutating upstream provider transports.
 */
export class ChannelReactionApprovalHook {
  readonly #teamHub: ChannelsTeamHubClient;
  readonly #logger: JsonLogger;
  readonly #nowMs: () => number;
  readonly #handledEvents = new Map<string, Set<string>>();

  constructor(options: {
    readonly teamHub: ChannelsTeamHubClient;
    readonly logger: JsonLogger;
    readonly nowMs?: () => number;
  }) {
    this.#teamHub = options.teamHub;
    this.#logger = options.logger;
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Handles an incoming structured reaction or bare emoji reply against a pending approval card. */
  async handleReaction(
    runner: ReactionApprovalRunnerView,
    reaction: InboundChannelReaction,
    options: { readonly allowShortcodes?: boolean } = { allowShortcodes: true },
  ): Promise<ReactionApprovalResult> {
    const eventId = reaction.reactionEventId.trim();
    if (!eventId) {
      return { handled: false, patchPersisted: false, outcome: "ignored" };
    }
    if (this.#isDuplicate(runner.bindingId, eventId)) {
      return { handled: true, patchPersisted: false, outcome: "duplicate" };
    }

    const decision = parseApprovalReactionEmoji(reaction.emoji, options);
    if (!decision) {
      return { handled: false, patchPersisted: false, outcome: "ignored" };
    }

    // Gate 1: Strict bound-owner identity verification (constant time, fail closed).
    const ownerId = runner.ownerExternalId?.trim() ?? "";
    const senderId = reaction.senderExternalId.trim();
    if (!ownerId || !senderId || !constantTimeStringEqual(ownerId, senderId)) {
      this.#logger.log("warn", "channels.reaction_approval_owner_mismatch", {
        binding_id: runner.bindingId,
        provider: runner.provider,
        reaction_event_id: eventId,
      });
      return {
        handled: false,
        patchPersisted: false,
        outcome: "rejected_owner_mismatch",
      };
    }

    // Gate 2: Must target an active approval card (never a question or Tier C CLI card).
    const card = runner.pendingCard;
    if (!card) {
      return { handled: false, patchPersisted: false, outcome: "ignored" };
    }
    if (
      card.kind !== "approval" ||
      card.decisionKind === "cli_action_confirmation"
    ) {
      return {
        handled: false,
        patchPersisted: false,
        outcome: "rejected_unsupported_card",
      };
    }

    const meta = readPendingApprovalReactionMeta(card);
    const trackedOutboundIds = collectTrackedOutboundMessageIds(meta);
    const targetDecisionId = reaction.targetDecisionId?.trim() ?? "";
    const targetExternalMessageId =
      reaction.targetExternalMessageId?.trim() ?? "";

    // Gate 3: Target correlation check (fail closed when tracked outbound IDs are absent).
    if (targetDecisionId && targetDecisionId !== card.decisionId) {
      return {
        handled: false,
        patchPersisted: false,
        outcome: "rejected_target_mismatch",
      };
    }
    if (
      reaction.expectedVersion !== undefined &&
      card.version !== reaction.expectedVersion
    ) {
      return {
        handled: false,
        patchPersisted: false,
        outcome: "rejected_target_mismatch",
      };
    }
    if (targetExternalMessageId) {
      if (
        trackedOutboundIds.length === 0 ||
        !trackedOutboundIds.includes(targetExternalMessageId)
      ) {
        return {
          handled: false,
          patchPersisted: false,
          outcome: "rejected_target_mismatch",
        };
      }
    } else if (
      options.allowShortcodes &&
      !targetDecisionId &&
      trackedOutboundIds.length === 0
    ) {
      return {
        handled: false,
        patchPersisted: false,
        outcome: "rejected_target_mismatch",
      };
    }

    // Gate 4: Expiry check (background approvals auto-expire cleanly).
    if (meta.expiresAt) {
      const expiresAtMs = Date.parse(meta.expiresAt);
      if (Number.isFinite(expiresAtMs) && expiresAtMs <= this.#nowMs()) {
        if (runner.pendingCard?.decisionId === card.decisionId) {
          runner.pendingCard = undefined;
        }
        await this.#teamHub.reportStatus(runner.bindingId, {
          clear_pending_card: true,
          clear_pending_card_decision_id: card.decisionId,
        });
        this.#rememberHandled(runner.bindingId, eventId);
        await runner.sendNotice(
          "That approval expired before you reacted. Nothing was executed.",
        );
        return {
          handled: true,
          patchPersisted: false,
          outcome: "rejected_expired",
        };
      }
    }

    // Gate 5: Strict SHA-256 payload_digest binding check.
    if (decision === "approve" && !isValidPayloadDigest(meta.payloadDigest)) {
      this.#logger.log("warn", "channels.reaction_approval_missing_digest", {
        binding_id: runner.bindingId,
        decision_id: card.decisionId,
      });
      return {
        handled: false,
        patchPersisted: false,
        outcome: "rejected_missing_digest",
      };
    }
    if (reaction.expectedPayloadDigest !== undefined) {
      if (
        !isValidPayloadDigest(reaction.expectedPayloadDigest) ||
        !isValidPayloadDigest(meta.payloadDigest) ||
        !constantTimeStringEqual(
          reaction.expectedPayloadDigest,
          meta.payloadDigest,
        )
      ) {
        this.#logger.log("warn", "channels.reaction_approval_digest_mismatch", {
          binding_id: runner.bindingId,
          decision_id: card.decisionId,
        });
        return {
          handled: false,
          patchPersisted: false,
          outcome: "rejected_digest_mismatch",
        };
      }
    }

    if (!this.#teamHub.decideCard) {
      return { handled: false, patchPersisted: false, outcome: "ignored" };
    }

    // Gate 6: Submit verified decision to TeamHub for server-side double check.
    const submitOutcome = await this.#teamHub.decideCard(
      runner.bindingId,
      card.decisionId,
      {
        expected_version: card.version,
        decision,
        sender_external_id: senderId,
        source: "emoji_reaction",
        ...(meta.payloadDigest
          ? { expected_payload_digest: meta.payloadDigest }
          : {}),
      },
    );

    if (submitOutcome === "error") {
      throw new Error("Could not submit IM reaction approval decision");
    }

    if (submitOutcome === "forbidden") {
      this.#logger.log("warn", "channels.reaction_approval_forbidden", {
        binding_id: runner.bindingId,
        decision_id: card.decisionId,
      });
      return {
        handled: true,
        patchPersisted: false,
        outcome: "forbidden",
      };
    }

    if (runner.pendingCard?.decisionId === card.decisionId) {
      runner.pendingCard = undefined;
    }

    if (submitOutcome === "ok") {
      this.#rememberHandled(runner.bindingId, eventId);
      const saved = await this.#teamHub.reportStatus(runner.bindingId, {
        touch_inbound: true,
        clear_pending_card: true,
        clear_pending_card_decision_id: card.decisionId,
        ...(reaction.adapterStatePatch
          ? { adapter_state_patch: reaction.adapterStatePatch }
          : {}),
      });
      runner.setTypingBestEffort?.(true);
      return {
        handled: true,
        patchPersisted: saved,
        outcome: decision === "approve" ? "approved" : "denied",
      };
    }

    this.#rememberHandled(runner.bindingId, eventId);
    await this.#teamHub.reportStatus(runner.bindingId, {
      clear_pending_card: true,
      clear_pending_card_decision_id: card.decisionId,
    });

    if (submitOutcome === "conflict" || submitOutcome === "not_found") {
      await runner.sendNotice(
        "That draft was already decided, expired, or changed in LingerX. Nothing was sent.",
      );
      return {
        handled: true,
        patchPersisted: false,
        outcome: submitOutcome,
      };
    }

    await runner.sendNotice("Please open LingerX to complete this approval.");
    return {
      handled: true,
      patchPersisted: false,
      outcome: submitOutcome,
    };
  }

  clearBinding(bindingId: string): void {
    this.#handledEvents.delete(bindingId);
  }

  #isDuplicate(bindingId: string, eventId: string): boolean {
    return this.#handledEvents.get(bindingId)?.has(eventId) ?? false;
  }

  #rememberHandled(bindingId: string, eventId: string): void {
    let seen = this.#handledEvents.get(bindingId);
    if (!seen) {
      seen = new Set<string>();
      this.#handledEvents.set(bindingId, seen);
    }
    seen.delete(eventId);
    seen.add(eventId);
    while (seen.size > MAX_HANDLED_REACTION_IDS) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }
}
