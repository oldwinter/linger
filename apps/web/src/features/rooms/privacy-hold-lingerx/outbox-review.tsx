import type { RefObject } from "react";
import type { MessageComposerHandle } from "../chat/message-composer";
import type { useRoomMessageDelivery } from "../chat/use-room-message-delivery";
import { PrivacyBanner } from "./privacy-banner";
import type { usePrivacyHold } from "./use-privacy-hold";

export function OutboxReview({
  privacy,
  delivery,
  composer,
}: {
  privacy: ReturnType<typeof usePrivacyHold>;
  delivery: ReturnType<typeof useRoomMessageDelivery>;
  composer: RefObject<MessageComposerHandle | null>;
}) {
  const { audience } = privacy;
  if (!audience) return null;
  const pending = delivery.outgoing?.find(
    (item) =>
      !item.confirmedMessageId &&
      (item.reviewRequired ||
        (item.expectedMembership &&
          JSON.stringify(item.expectedMembership) !==
            JSON.stringify(audience))),
  );
  if (!pending) return null;
  const busy = pending.status === "sending";
  return (
    <PrivacyBanner
      name={privacy.name}
      preview={pending.body}
      disabled={busy || privacy.waiting}
      editDisabled={privacy.waiting || pending.status !== "failed"}
      onContinue={() => {
        if (privacy.ready()) delivery.retryReviewed(pending, audience);
      }}
      onEdit={() => {
        if (privacy.ready())
          void delivery.cancelMessage(pending.clientId, () => {
            if (!privacy.ready()) return;
            composer.current?.restoreDraft({
              body: pending.body,
              mentions: pending.mentions,
              mentionTokens: pending.mentionTokens,
            });
            if (pending.attachmentInputs.length)
              composer.current?.addFiles(
                pending.attachmentInputs.map((input) => input.file),
              );
            composer.current?.focus();
          });
      }}
      onCancel={() => {
        void delivery.cancelMessage(pending.clientId);
      }}
    />
  );
}
