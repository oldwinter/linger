import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { Translate } from "@/i18n/language";

import { composerMessages } from "./composer.messages";
import {
  describePendingMessageFailure,
  type PendingMessageFailure,
} from "./pending-message-failure";
import type { PersistedRoomMessageIntent } from "./room-message-intent";

type OutgoingMessage = PersistedRoomMessageIntent;

/** Why saved Messages could not be read back or brought up to date. */
export interface OutboxFailure {
  reason: "normalization_failed" | "restore_failed";
  detail: string;
}

/** What the browser said about a storage failure, when it said anything. */
export function storageFailureDetail(error: unknown) {
  return error instanceof Error && !(error instanceof DOMException)
    ? error.message.trim()
    : "";
}

export function describeOutboxFailure(
  { detail, reason }: OutboxFailure,
  t: Translate,
) {
  if (reason === "restore_failed")
    return detail
      ? t(composerMessages.outboxRestoreFailedDetail, { detail })
      : t(composerMessages.outboxRestoreFailed);
  return detail
    ? t(composerMessages.outboxNormalizationFailedDetail, { detail })
    : t(composerMessages.outboxNormalizationFailed);
}

/** The intent as a row shows it: its failure worded in the language on screen. */
export function withFailureText(intent: OutgoingMessage, t: Translate) {
  if (!intent.failure) return intent;
  const error = describePendingMessageFailure(intent.failure, t);
  return error ? { ...intent, error } : intent;
}

/** A failure this client words itself; any earlier sentence is dropped. */
export function clientFailure(
  reason: PendingMessageFailure["reason"],
  detail?: string,
): Pick<OutgoingMessage, "error" | "failure"> {
  return {
    error: undefined,
    failure: detail ? { detail, reason } : { reason },
  };
}

export function canceledAfterNetworkStartedIntent(
  intent: OutgoingMessage,
): OutgoingMessage {
  return {
    ...intent,
    ...clientFailure("delivery_may_have_reached"),
    heldByPerson: true,
    status: "unknown",
  };
}

export function outboxCancelFailedIntent(
  intent: OutgoingMessage,
): OutgoingMessage {
  return {
    ...intent,
    ...clientFailure("outbox_cancel_failed"),
    heldByPerson: true,
    status: intent.status === "unknown" ? "unknown" : "failed",
  };
}

export function sendingIntent(intent: OutgoingMessage): OutgoingMessage {
  return {
    ...intent,
    deliveryLease: undefined,
    // Only a manual retry of an explicitly unavailable upload can restage it.
    uploadAttempts:
      intent.failure?.reason === "attachment_unavailable"
        ? intent.attachmentInputs.map(
            (_, i) => (intent.uploadAttempts?.[i] ?? 0) + 1,
          )
        : intent.uploadAttempts,
    attachments: intent.attachments.map((attachment) => ({
      ...attachment,
      error: undefined,
      progress: 0,
      status: "staging",
    })),
    error: undefined,
    failure: undefined,
    status: "sending",
  };
}

export function failedIntent(
  intent: OutgoingMessage,
  error: unknown,
  uncertain: boolean,
): OutgoingMessage {
  // A gateway timeout can follow a commit. A later rejection only describes
  // that retry, not what happened to the earlier request.
  const refused =
    !uncertain &&
    error instanceof TeamHubError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.code !== "IDEMPOTENCY_KEY_REUSED";
  const unavailable =
    error instanceof TeamHubError &&
    error.code === "ATTACHMENT_UPLOAD_UNAVAILABLE" &&
    intent.attachmentInputs.length > 0;
  const message = refused ? error.message : undefined;
  return {
    ...intent,
    attachments: intent.attachments.map((attachment) => ({
      ...attachment,
      error: message,
      status: "failed",
    })),
    ...(unavailable
      ? {
          ...clientFailure("attachment_unavailable"),
          heldByPerson: true as const,
        }
      : refused
        ? { error: message, failure: undefined }
        : clientFailure("delivery_unconfirmed")),
    ...(error instanceof TeamHubError && error.code === "ROOM_MEMBERS_CHANGED"
      ? { heldByPerson: true as const, reviewRequired: true }
      : {}),
    status: refused ? "failed" : "unknown",
  };
}

export function outboxPersistenceFailedIntent(
  intent: OutgoingMessage,
  error: unknown,
): OutgoingMessage {
  return {
    ...intent,
    attachments: intent.attachments.map((attachment) => ({
      ...attachment,
      error: undefined,
      status: "failed",
    })),
    ...(isStorageFull(error)
      ? clientFailure("local_storage_full")
      : clientFailure("local_save_failed")),
    status: intent.status === "unknown" ? "unknown" : "failed",
  };
}

export function isStorageFull(error: unknown) {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

// Only browsers without Web Locks need a renewable claim. Expiration makes
// recovery manual and never shifts the seven-day retention window.
export const leaseDuration = 15_000;

export function activeLease(intent: OutgoingMessage) {
  if (
    intent.status === "sending" &&
    intent.deliveryLease &&
    intent.deliveryLease.until > Date.now()
  )
    return intent.deliveryLease.until;
}

export function withDeliveryLock<T>(
  intent: OutgoingMessage,
  run: () => Promise<T>,
): Promise<T> {
  if (!globalThis.navigator?.locks) return run();
  // Legacy rows share a lock rather than exposing account, Room or command IDs.
  return navigator.locks.request(
    `linger-outbox-${intent.deliveryLock ?? "legacy"}`,
    run,
  );
}

export function normalizeRestoredIntent(intent: PersistedRoomMessageIntent) {
  if (intent.status !== "sending") return intent;
  return {
    ...intent,
    deliveryLease: undefined,
    heldByPerson: intent.deliveryLease ? (true as const) : intent.heldByPerson,
    ...clientFailure("delivery_interrupted"),
    status: "unknown" as const,
  };
}

export function createLocalMessageId() {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) {
    return randomUuid;
  }

  localMessageSequence =
    localMessageSequence >= Number.MAX_SAFE_INTEGER
      ? 1
      : localMessageSequence + 1;
  return `local:${Date.now()}:${localMessageSequence}:${Math.random()
    .toString(36)
    .slice(2)}`;
}

export function sameIntentIdentity(
  left: Pick<PersistedRoomMessageIntent, "clientId" | "idempotencyKey">,
  right: Pick<PersistedRoomMessageIntent, "clientId" | "idempotencyKey">,
) {
  return (
    left.clientId === right.clientId &&
    left.idempotencyKey === right.idempotencyKey
  );
}

let localMessageSequence = 0;
