import { NoteEditIcon } from "@hugeicons/core-free-icons";
import { type ComponentProps, lazy, Suspense } from "react";

import type { ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { helperChatMsg } from "./chat.messages";
import type { MessageReferenceCitations } from "./helper-citations-strip";

export function saveToHelperMenuItem(
  t: Translate,
  onSelect: () => void,
): ActionMenuItem {
  return {
    icon: <Icon icon={NoteEditIcon} size={14} />,
    label: t(helperChatMsg.saveSnippetAction),
    onSelect,
  };
}

const LazyMessageReferenceCitations = lazy(async () => ({
  default: (await import("./helper-citations-strip")).MessageReferenceCitations,
}));

/**
 * Lightweight Room Chat slot that checks whether an Agent message carries
 * non-image file/document references and lazy-loads the citations strip only on demand.
 */
export function MessageReferenceCitationsSlot({
  message,
  onOpenMessageFile,
}: {
  readonly message: TeamHubMessage;
  readonly onOpenMessageFile?: ComponentProps<
    typeof MessageReferenceCitations
  >["onOpenMessageFile"];
}) {
  const isNonImage = (mediaType: unknown) =>
    typeof mediaType !== "string" ||
    !mediaType.trim().toLowerCase().startsWith("image/");
  const hasRef =
    message.attachments?.some(
      (attachment) =>
        attachment?.available &&
        Boolean(attachment.filename) &&
        isNonImage(attachment.media_type),
    ) ||
    message.segments?.some(
      (segment) =>
        segment.type === "document" ||
        (segment.type === "file" && isNonImage(segment.media_type)),
    );
  if (!hasRef) return null;
  return (
    <Suspense fallback={null}>
      <LazyMessageReferenceCitations
        message={message}
        onOpenMessageFile={onOpenMessageFile}
      />
    </Suspense>
  );
}
