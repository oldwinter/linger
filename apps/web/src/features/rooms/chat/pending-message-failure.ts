import type { Translate } from "@/i18n/language";

import { composerMessages } from "./composer.messages";
import type {
  PendingMessageFailure,
  PendingRoomMessage,
} from "./pending-room-message";

export type {
  PendingMessageFailure,
  PendingMessageFailureReason,
} from "./pending-room-message";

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
