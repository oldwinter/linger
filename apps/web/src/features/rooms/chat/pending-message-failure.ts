import type { Translate } from "@/i18n/language";

import { composerMessages } from "./composer.messages";
import type { PendingRoomMessage } from "./message-row";

/**
 * Why this client could not finish a send. The Outbox stores the reason, never
 * the sentence, so a pending row reads in the language on screen after a
 * switch or a reload. A stored name keeps its meaning forever.
 */
export type PendingMessageFailureReason =
  | "attachment_unavailable"
  | "draft_restore_failed"
  | "delivery_interrupted"
  | "delivery_may_have_reached"
  | "delivery_unconfirmed"
  | "local_save_failed"
  | "local_storage_full"
  | "outbox_cancel_failed"
  | "outbox_cleanup_failed";

export interface PendingMessageFailure {
  reason: PendingMessageFailureReason;
  storageFull?: boolean;
  /** What the browser said about a storage failure; shown as it came. */
  detail?: string;
}

/** Draft restoration cannot reconstruct document or skill references. */
export function canRestoreFailedDraft(message: PendingRoomMessage) {
  return (
    message.status === "failed" &&
    !message.contextDocumentVersionIds?.length &&
    !message.documentReferences?.length &&
    !message.skillReferences?.length
  );
}

/** The sentence for a failure; nothing for a reason this client does not know. */
export function describePendingMessageFailure(
  { detail, reason, storageFull }: PendingMessageFailure,
  t: Translate,
): string | undefined {
  switch (reason) {
    case "attachment_unavailable":
      return t(composerMessages.uploadFailed);
    case "draft_restore_failed":
      return t(composerMessages.outboxNormalizationFailed);
    case "delivery_interrupted":
      return t(composerMessages.deliveryInterrupted);
    case "delivery_may_have_reached":
    case "delivery_unconfirmed":
      return t(composerMessages.deliveryUnconfirmed);
    case "local_save_failed":
      return detail
        ? t(composerMessages.saveLocallyFailedDetail, { detail })
        : t(composerMessages.saveLocallyFailed);
    case "local_storage_full":
      return t(composerMessages.saveLocallyStorageFull);
    case "outbox_cancel_failed":
      return detail
        ? t(composerMessages.outboxCancelFailedDetail, { detail })
        : t(composerMessages.outboxCancelFailed);
    case "outbox_cleanup_failed":
      return storageFull
        ? t(composerMessages.saveLocallyStorageFull)
        : t(composerMessages.outboxCleanupFailed);
    default:
      return undefined;
  }
}
