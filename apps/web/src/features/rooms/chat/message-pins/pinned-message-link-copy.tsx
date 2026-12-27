import { Link01Icon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";

import { chatMessages } from "../chat.messages";
import { RoomCopyStatus, useRoomClipboardCopy } from "../../room-copy-feedback";
import { roomMessageUrl } from "../../room-routes";

/**
 * Copies one pin's absolute link, origin included, so it opens from a document
 * or another app. It leaves the panel and the Room where they are, so the
 * person can copy several rows in a turn.
 */
export function PinnedMessageLinkCopy({
  message,
  tenantId,
}: {
  message: Pick<TeamHubMessage, "id" | "room_id"> &
    Partial<Pick<TeamHubMessage, "raw_message" | "author">>;
  tenantId: string;
}) {
  const t = useT();
  const { copy, state } = useRoomClipboardCopy(() =>
    roomMessageUrl(window.location.origin, tenantId, message),
  );
  const rawPreview =
    typeof message.raw_message === "string"
      ? markdownPlainText(message.raw_message)
      : "";
  const safeTarget = compactAriaTarget(
    rawPreview || message.author?.display_name,
  );
  const label = safeTarget
    ? t(uxa.copyPinnedMessageLinkTarget, { target: safeTarget })
    : t(chatMessages.copyLinkToThisMessage);
  return (
    <span className="ml-auto flex items-center gap-1">
      <RoomCopyStatus state={state} />
      <Button
        aria-label={label}
        className="!rounded-lg border-0 text-app-muted"
        onClick={copy}
        size="compactIcon"
        title={t(chatMessages.copyLinkToThisMessage)}
        tone="ghost"
      >
        <Icon icon={Link01Icon} size={14} />
      </Button>
    </span>
  );
}
