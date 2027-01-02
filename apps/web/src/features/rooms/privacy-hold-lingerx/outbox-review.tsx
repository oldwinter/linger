import type { RefObject } from "react";
import type { MessageComposerHandle } from "../chat/message-composer";
import { canRestoreFailedDraft } from "../chat/pending-message-failure";
import type { useRoomMessageDelivery } from "../chat/use-room-message-delivery";
import { PrivacyBanner } from "./privacy-banner";
import type { usePrivacyHold } from "./use-privacy-hold";
import {
  readRoomComposerDraft,
  type RoomDraftScope,
  writeRoomComposerDraft,
} from "../room-drafts";

/**
 * Shared predicate identifying an unconfirmed outbox item that requires
 * explicit membership review (e.g. after `ROOM_MEMBERS_CHANGED` clears the
 * composer draft while marking the queued outbox message `reviewRequired`).
 */
interface OutboxReviewItem {
  readonly confirmedMessageId?: string;
  readonly expectedMembership?: readonly unknown[];
  readonly reviewRequired?: boolean;
}

export function findPendingOutboxReview<T extends OutboxReviewItem>(
  outgoing: readonly T[] | undefined,
  audience: readonly unknown[] | undefined,
): T | undefined {
  if (!audience) return undefined;
  return outgoing?.find(
    (item) =>
      !item.confirmedMessageId &&
      (item.reviewRequired ||
        (item.expectedMembership &&
          JSON.stringify(item.expectedMembership) !==
            JSON.stringify(audience))),
  );
}

export function OutboxReview({
  privacy,
  delivery,
  composer,
  draftScope,
  embedded = false,
}: {
  privacy: ReturnType<typeof usePrivacyHold>;
  delivery: ReturnType<typeof useRoomMessageDelivery>;
  composer: RefObject<MessageComposerHandle | null>;
  draftScope: RoomDraftScope;
  embedded?: boolean;
}) {
  const { audience } = privacy;
  const pending = findPendingOutboxReview(delivery.outgoing, audience);
  if (!audience || !pending) return null;
  const busy = pending.status === "sending";
  // This editor can restore text, mentions and files, but no reply target.
  const canEdit =
    canRestoreFailedDraft(pending) && !pending.contextMessages?.length;
  return (
    <PrivacyBanner
      name={privacy.name}
      preview={pending.body}
      disabled={busy || privacy.waiting}
      editDisabled={privacy.waiting || !canEdit}
      embedded={embedded}
      onContinue={() => {
        if (privacy.ready()) delivery.retryReviewed(pending, audience);
      }}
      onEdit={() => {
        if (canEdit && privacy.ready() && composer.current)
          void delivery.cancelMessage(pending.clientId, () => {
            if (!privacy.ready() || !composer.current) return false;
            const currentDraft = readRoomComposerDraft(draftScope);
            writeRoomComposerDraft(draftScope, {
              ...currentDraft,
              targetComputerId: pending.targetComputerId,
            });
            composer.current.restoreDraft({
              body: pending.body,
              mentions: pending.mentions,
              mentionTokens: pending.mentionTokens,
            });
            if (pending.attachmentInputs.length)
              composer.current?.addFiles(
                pending.attachmentInputs.map((input) => input.file),
              );
            composer.current?.focus();
            return true;
          });
      }}
      onCancel={() => {
        void delivery.cancelMessage(pending.clientId);
      }}
    />
  );
}
