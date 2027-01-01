import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { components as NodeComponents } from "@linger/wire-contracts/node-services-internal/types";
import type { components } from "@linger/wire-contracts/teamhub-internal/types";

import type { InboundChannelReaction } from "./reaction-approval-lingerx.js";

export type { InboundChannelReaction };

export type ChannelManifest = NodeComponents["schemas"]["IMChannelPlugin"];
export type AuthChallenge = NodeComponents["schemas"]["IMChannelAuthChallenge"];
export type ChannelProvider = components["schemas"]["IMChannelProvider"];
export type ChannelRuntimeStatus =
  components["schemas"]["IMChannelRuntimeStatus"];
export type ChannelPairingStatus =
  NodeComponents["schemas"]["IMChannelPairingStatus"];

export interface ChannelCapabilities {
  readonly maxTextChars: number;
  readonly supportsTyping: boolean;
  readonly media?: readonly ("image" | "file")[];
  /**
   * When true, outbound-delivery persists per-chunk/card progress and only
   * advances outbound_room_seq after all chunks, cards, and media succeed so
   * provider rate-limit (429) responses never permanently drop remaining parts.
   */
  readonly commitWatermarkAfterDelivery?: boolean;
  /**
   * When true, persist a Write-Ahead `inFlightIntent` into `outbound_progress`
   * BEFORE every physical outbound POST so a crash mid-request or a failed
   * post-send status write-back after an ambiguous 2xx response never causes
   * a duplicate POST on restart or subsequent polls.
   */
  readonly persistInFlightIntentBeforeSend?: boolean;
  /**
   * When true, the adapter invokes `beforePhysicalSend` internally after ALL
   * preflight checks (including DM channel setup and final `beforeAttempt`
   * binding authorization GET) pass, immediately before the physical POST.
   */
  readonly invokesBeforePhysicalSend?: boolean;
}

export interface InboundChannelAttachment {
  readonly filename: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array;
  /** Speech from the sender. Its words become part of the message text. */
  readonly transcribe?: boolean;
}

export interface InboundChannelMessage {
  readonly externalId: string;
  readonly senderExternalId: string;
  readonly text: string;
  readonly attachments?: readonly InboundChannelAttachment[];
  /**
   * True when the original provider message contained media/attachments (even
   * if download failed, was blocked, or exceeded size caps).
   */
  readonly hasMedia?: boolean;
  /**
   * Explicitly controls whether plain-text decision/approval parsing may run
   * on this inbound message. Defaults to true when omitted; media captions
   * MUST set this to false.
   */
  readonly allowTextDecisionReply?: boolean;
  /**
   * True when the provider message explicitly replied to or quoted another
   * message (e.g. Discord `message_reference`), even when local quote-cache
   * lookup missed and referenced message text is unavailable.
   */
  readonly hasQuoteReference?: boolean;
  /** Provider-scoped or raw external ID of the quoted/replied-to message when available. */
  readonly replyToExternalId?: string;
  readonly contextMessageIds?: readonly string[];
  readonly quotedText?: string;
  readonly receivedAtMs: number;
  /** Provider server timestamp in milliseconds when available (same clock as SendOutcome.sentAtMs). */
  readonly providerTimestampMs?: number;
  readonly adapterStatePatch?: Record<string, unknown>;
}

export type OutboundBeforeAttemptCheck = (
  signal?: AbortSignal,
) => Promise<boolean>;

export type OutboundBeforePhysicalSendHook = (
  signal?: AbortSignal,
) => Promise<boolean>;

export type OutboundDisarmPhysicalSendResult =
  | boolean
  | "disarmed"
  | "conflict"
  | "transient_failed";

export type OutboundDisarmPhysicalSendHook = (
  signal?: AbortSignal,
) => Promise<OutboundDisarmPhysicalSendResult>;

export interface OutboundChannelMessage {
  readonly text: string;
  readonly roomSeq: number;
  readonly teamHubMessageId?: string;
  readonly deliveryPart?: string;
  readonly signal?: AbortSignal;
  /**
   * Optional per-attempt authorization/liveness check enforced by adapters
   * before every physical network attempt (including post-429 retries).
   */
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  /**
   * Optional durability barrier invoked strictly AFTER all preflight checks
   * (including the final `beforeAttempt` authorization check) pass and
   * immediately before issuing the non-idempotent network POST.
   */
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  /**
   * Optional disarm hook invoked after a confirmed-not-sent short HTTP 429
   * (before sleeping for an inline retry) to clear in-flight WAL state back to
   * a clean resumable checkpoint until the next physical POST attempt.
   */
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
}

export interface OutboundChannelMedia {
  readonly filename: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array;
  readonly roomSeq: number;
  readonly teamHubMessageId?: string;
  readonly deliveryPart?: string;
  readonly signal?: AbortSignal;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  /**
   * Optional durability barrier invoked strictly AFTER all preflight checks
   * (including the final `beforeAttempt` authorization check) pass and
   * immediately before issuing the non-idempotent network POST.
   */
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  /**
   * Optional disarm hook invoked after a confirmed-not-sent short HTTP 429
   * (before sleeping for an inline retry) to clear in-flight WAL state back to
   * a clean resumable checkpoint until the next physical POST attempt.
   */
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
}

export interface OutboundChannelCard {
  readonly text: string;
  readonly state: PendingCardState;
  readonly roomSeq: number;
  readonly teamHubMessageId?: string;
  readonly signal?: AbortSignal;
  readonly beforeAttempt?: OutboundBeforeAttemptCheck;
  /**
   * Optional durability barrier invoked strictly AFTER all preflight checks
   * (including the final `beforeAttempt` authorization check) pass and
   * immediately before issuing the non-idempotent network POST.
   */
  readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook;
  /**
   * Optional disarm hook invoked after a confirmed-not-sent short HTTP 429
   * (before sleeping for an inline retry) to clear in-flight WAL state back to
   * a clean resumable checkpoint until the next physical POST attempt.
   */
  readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook;
  /**
   * When true, the adapter records the sent message reference without replacing
   * its active interactive card until the supervisor commits persistence and
   * calls `syncPendingCard(state)`.
   */
  readonly deferActivation?: boolean;
}

export interface PairingClaimInput {
  readonly senderExternalId: string;
  readonly code: string;
  readonly remoteDisplayName?: string;
  readonly adapterStatePatch?: Record<string, unknown>;
}

export interface PairingClaimOutcome {
  readonly claimed: boolean;
  readonly remoteUserId?: string;
  readonly reason?:
    | "claimed"
    | "invalid_code"
    | "expired"
    | "locked"
    | "already_paired"
    | "no_challenge"
    | "error";
}

export interface InboundCardAction {
  readonly externalId: string;
  readonly senderExternalId: string;
  readonly decisionId: string;
  readonly expectedVersion?: number;
  readonly stepIndex?: number;
  readonly answerText: string;
  readonly adapterStatePatch?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export type CardActionOutcome =
  | "submitted"
  | "next_question"
  | "stale"
  | "invalid"
  | "error"
  | "deferred";

export interface CardCallbackDeferralProbe {
  readonly tag: string;
  readonly kind: "approval" | "question";
  readonly version: number;
  readonly stepIndex?: number;
  readonly messageId?: string | number;
  readonly decisionId?: string;
}

export type SendPreflight =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /**
       * True when disarming an armed `inFlightIntent` received an authoritative
       * HTTP 409 CAS conflict from TeamHub (proving a newer intent or state
       * already replaced ours) so callers MUST stop writing immediately without
       * falling through to failure/rate-limit persistence.
       */
      readonly intentCasConflict?: boolean;
      readonly errorCode: string;
      readonly runtimeStatus?: ChannelRuntimeStatus;
      readonly cooldownSec?: number;
      readonly cooldownUntil?: string;
    };

export type SendOutcome =
  | {
      readonly ok: true;
      readonly externalMessageId?: string;
      readonly adapterStatePatch?: Record<string, unknown>;
      /** Provider server message ID when returned by the send API. */
      readonly sentMessageId?: string | number;
      /** Provider server timestamp in milliseconds when returned by the send API. */
      readonly sentAtMs?: number;
    }
  | {
      readonly ok: false;
      readonly retryable: boolean;
      /**
       * True when the remote IM provider permanently rejected this specific
       * message/card (e.g. HTTP 400/403/404) so retrying it forever would
       * deadlock subsequent messages.
       */
      readonly permanentRejection?: boolean;
      /**
       * True when the failure occurred before or with an authoritative provider
       * rejection (e.g. preflight cooldown, HTTP 429/401/403/409) proving the
       * message was NOT delivered to the recipient.
       */
      readonly confirmedNotSent?: boolean;
      /**
       * True when the provider returned an ambiguous response (e.g. 2xx missing
       * a message ID) so the delivery state is unknown and auto-resends must pause.
       */
      readonly ambiguousDelivery?: boolean;
      /**
       * True when disarming an armed `inFlightIntent` received an authoritative
       * HTTP 409 CAS conflict from TeamHub (proving a newer intent or state
       * already replaced ours) so callers MUST stop writing immediately without
       * falling through to failure/rate-limit persistence.
       */
      readonly intentCasConflict?: boolean;
      readonly errorCode: string;
      readonly runtimeStatus?: ChannelRuntimeStatus;
      readonly cooldownSec?: number;
      readonly cooldownUntil?: string;
    };

export interface AuthoritativeChannelRuntimeState {
  readonly runtimeStatus: ChannelRuntimeStatus;
  readonly errorCode?: string;
  readonly cooldownUntil?: string;
}

/**
 * Explicit allowlist of transient gateway/network/API error codes that a
 * subsequent healthy `READY` / reconnect or transient network update may clear
 * via exact-snapshot CAS. Permanent, outbound-rejection, auth, intent,
 * ambiguous-delivery, pairing, and unknown error codes (including
 * `DISCORD_SEND_REJECTED` and `DISCORD_DM_BLOCKED`) are NEVER clearable here.
 */
export const CLEARABLE_TRANSIENT_RUNTIME_ERROR_CODES: ReadonlySet<string> =
  new Set<string>([
    "DISCORD_NETWORK_ERROR",
    "DINGTALK_NETWORK_ERROR",
    "TELEGRAM_NETWORK_ERROR",
    "WECHAT_NETWORK_ERROR",
    "WECHAT_API_ERROR",
  ]);

export function isRateLimitRuntimeErrorCode(
  errorCode: string | null | undefined,
): errorCode is string {
  return (
    errorCode === "DISCORD_RATE_LIMITED" ||
    errorCode === "TELEGRAM_RATE_LIMITED" ||
    errorCode === "SLACK_RATE_LIMITED" ||
    errorCode === "FEISHU_RATE_LIMITED" ||
    errorCode === "DINGTALK_RATE_LIMITED" ||
    errorCode === "MATRIX_RATE_LIMITED" ||
    errorCode === "MATTERMOST_RATE_LIMITED" ||
    errorCode === "WECHAT_SESSION_COOLDOWN"
  );
}

/**
 * Returns true ONLY when an authoritative TeamHub runtime snapshot represents
 * clean startup/disconnect, an expired rate-limit cooldown, an allowlisted
 * transient gateway/network error, or (when transitioning to a non-connected
 * transient error) a clean connected state.
 */
export function isClearableAuthoritativeRuntimeState(
  state: AuthoritativeChannelRuntimeState,
  nowMs: number,
  targetStatus: ChannelRuntimeStatus,
): boolean {
  let hasExpiredCooldown = false;
  if (state.cooldownUntil) {
    const parsedUntil = Date.parse(state.cooldownUntil);
    if (!Number.isFinite(parsedUntil) || parsedUntil > nowMs) {
      return false;
    }
    hasExpiredCooldown = true;
  }
  if (
    state.runtimeStatus === "auth_expired" ||
    state.runtimeStatus === "conflict"
  ) {
    return false;
  }
  const errorCode = state.errorCode?.trim() ?? "";
  if (errorCode === "") {
    if (targetStatus !== "connected" && state.runtimeStatus === "connected") {
      return true;
    }
    return (
      state.runtimeStatus === "starting" ||
      state.runtimeStatus === "disconnected" ||
      (state.runtimeStatus === "cooldown" && hasExpiredCooldown)
    );
  }
  if (CLEARABLE_TRANSIENT_RUNTIME_ERROR_CODES.has(errorCode)) {
    return (
      state.runtimeStatus === "starting" ||
      state.runtimeStatus === "disconnected" ||
      state.runtimeStatus === "cooldown" ||
      state.runtimeStatus === "error" ||
      (targetStatus !== "connected" && state.runtimeStatus === "connected")
    );
  }
  if (isRateLimitRuntimeErrorCode(errorCode)) {
    return (
      state.runtimeStatus === "cooldown" ||
      state.runtimeStatus === "error" ||
      state.runtimeStatus === "starting" ||
      state.runtimeStatus === "disconnected"
    );
  }
  return false;
}

export type AdapterStatusWriteOutcome =
  | {
      readonly ok: true;
      readonly runtimeCleared?: boolean;
      readonly runtimeState?: AuthoritativeChannelRuntimeState;
    }
  | {
      readonly ok: false;
      readonly reason: "conflict" | "not_found" | "invalid" | "uncertain";
      readonly status: number;
      readonly runtimeCleared?: boolean;
      readonly runtimeState?: AuthoritativeChannelRuntimeState;
    };

export type AdapterStateReadResult =
  | { readonly status: "ok"; readonly adapterState: Record<string, unknown> }
  | { readonly status: "not_found" }
  | { readonly status: "error" };

export interface AdapterStatusUpdate {
  readonly runtimeStatus: ChannelRuntimeStatus;
  /**
   * When true, only `adapterStatePatch` is persisted to TeamHub without
   * mutating `runtime_status`, `runtime_error_code`, or `cooldown_until`.
   */
  readonly preserveRuntimeStatus?: boolean;
  readonly errorCode?: string | null;
  readonly cooldownUntil?: string | null;
  readonly conditionalRuntimeClear?: boolean;
  readonly expectedRuntimeStatus?: ChannelRuntimeStatus;
  readonly expectedRuntimeErrorCode?: string;
  readonly expectedCooldownUntil?: string;
  readonly expectedCooldownAbsent?: boolean;
  /**
   * Optional connection generation captured by the adapter when issuing a
   * guarded status write so disconnect/reconnect invalidates in-flight retries.
   */
  readonly expectedConnectionGeneration?: number;
  readonly adapterStatePatch?: Record<string, unknown>;
}

export interface AdapterRunContext {
  readonly signal: AbortSignal;
  /** Returns true when adapterStatePatch (if any) was persisted by TeamHub. */
  onInbound(message: InboundChannelMessage): Promise<boolean>;
  /** Optional hook for structured IM emoji reactions (e.g. 👍 / 👎 draft approvals). */
  onReaction?(reaction: InboundChannelReaction): Promise<boolean>;
  /** Returns false when TeamHub rejected or could not persist the status update. */
  onStatus(update: AdapterStatusUpdate): Promise<boolean | void>;
  /**
   * Optional detailed variant of `onStatus` that distinguishes definitive
   * TeamHub rejections (409 CAS conflict, 404 not_found, 400 invalid) from
   * uncertain transport/timeout/5xx failures where DB commit state is unknown.
   */
  onStatusDetailed?(
    update: AdapterStatusUpdate,
    signal?: AbortSignal,
  ): Promise<AdapterStatusWriteOutcome>;
  /**
   * Optional authoritative read-back of this binding's persisted `adapter_state`
   * from TeamHub to adjudicate uncertain state writes before mutating external UI.
   */
  readAdapterState?(signal?: AbortSignal): Promise<AdapterStateReadResult>;
  /** Redeems a one-time owner pairing code against TeamHub's write-once claim endpoint. */
  onClaimPairing?(input: PairingClaimInput): Promise<PairingClaimOutcome>;
  /** Handles a structured interactive card action (such as an inline button click) under CAS without falling through to chat. */
  onCardAction?(action: InboundCardAction): Promise<CardActionOutcome>;
  /**
   * Reports whether cold-start outbound replay is still hydrating this card
   * callback so the adapter defers it without marking stale, clearing the
   * inline keyboard, or advancing its polling offset.
   */
  shouldDeferCardCallback?(probe: CardCallbackDeferralProbe): boolean;
  /**
   * Verifies that the binding is still active and authorized before adapter-initiated
   * physical outbound sends (such as the post-pairing welcome greeting).
   */
  verifyBindingActive?(signal?: AbortSignal): Promise<boolean>;
}

/** Uniform transport contract implemented by every network IM provider adapter. */
export interface ChannelAdapter {
  readonly provider: ChannelProvider;
  readonly capabilities: ChannelCapabilities;
  start(ctx: AdapterRunContext): Promise<void>;
  /**
   * Optional pre-flight check invoked before advancing the outbound watermark.
   * When ok is false, delivery pauses without burning the Room event cursor.
   */
  canSend?(): SendPreflight;
  /** Monotonic generation incremented whenever the adapter enters a new rate-limit cooldown. */
  getRateLimitGeneration?(): number;
  /**
   * Synchronizes an authoritative rate-limit cooldown deadline (epoch ms)
   * into the adapter's local preflight gate without shortening any longer
   * local cooldown, preventing premature POSTs on wake or periodic polls.
   */
  syncRateLimitUntil?(cooldownUntilMs: number): void;
  /** Monotonic generation incremented on every disconnect, reconnect, or connection-state change. */
  getConnectionGeneration?(): number;
  formatText?(markdown: string): string;
  splitText?(markdown: string): readonly string[];
  splitPlainText?(text: string): readonly string[];
  sendText(message: OutboundChannelMessage): Promise<SendOutcome>;
  /** Optional native interactive card renderer (e.g. Telegram Inline Keyboard). */
  sendCard?(card: OutboundChannelCard): Promise<SendOutcome>;
  sendMedia?(media: OutboundChannelMedia): Promise<SendOutcome>;
  setTyping?(active: boolean, signal?: AbortSignal): Promise<void>;
  /** Synchronizes authoritative persisted card references (e.g. `active_card_ref`) before activating a reconciled card. */
  syncAdapterCardState?(
    adapterState: Record<string, unknown> | undefined,
  ): void;
  /** Synchronizes the adapter's local interactive card cache when TeamHub/supervisor updates or clears pendingCard. */
  syncPendingCard?(card: PendingCardState | undefined): void;
  /**
   * Returns the adapter-state patch (e.g. `active_card_ref`) matching the given
   * active card step so delayed backfills and reconcilers atomically write the
   * current step without overwriting newer question steps with stale refs.
   */
  getPendingCardStatePatch?(
    card: PendingCardState,
  ): Record<string, unknown> | undefined;
  /** Associates an external inbound message ID with its committed TeamHub Message ID for future quote lookups. */
  recordInboundMessageId?(
    externalId: string,
    teamHubMessageId: string,
  ): Record<string, unknown> | undefined;
}

/** Alias exported for multi-provider plugin architecture clarity. */
export type ImChannelAdapter = ChannelAdapter;

export class InvalidPairingInput extends Error {}
export interface PairingPollResult {
  readonly pairingId: string;
  readonly provider: ChannelProvider;
  readonly status: ChannelPairingStatus;
  readonly challenge?: AuthChallenge;
  readonly qrCodeUrl?: string;
  readonly errorCode?: string;
  readonly credentials?: Record<string, unknown>;
  readonly config?: Record<string, unknown>;
}

/** Interactive pairing handler for providers that use QR or device login. */
export interface ChannelPairingProvider {
  readonly provider: ChannelProvider;
  startPairing(): Promise<PairingPollResult>;
  pollPairing(pairingId: string): Promise<PairingPollResult | undefined>;
  submitVerifyCode?(
    pairingId: string,
    verifyCode: string,
  ): Promise<PairingPollResult | undefined>;
}

export function channelCapabilities(
  manifest: Pick<ChannelManifest, "capabilities" | "max_text_chars">,
): ChannelCapabilities {
  return {
    maxTextChars: manifest.max_text_chars,
    supportsTyping: manifest.capabilities.includes("typing"),
    media: manifest.capabilities.filter((c) => c === "image" || c === "file"),
  };
}
