import { NoteEditIcon } from "@hugeicons/core-free-icons";
import { type ComponentProps, lazy, Suspense } from "react";

import type { ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { helperChatMsg } from "./chat.messages";
import type { MessageReferenceCitations } from "./helper-citations-strip";

const WEB_URL_HINT_PATTERN = /https?:\/\//i;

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
 * inline document citations (excluding standalone document/file/attachment
 * cards already rendered by MessageRow) or web links, and lazy-loads the
 * unified citations strip and provenance popover.
 */
export function MessageReferenceCitationsSlot({
  message,
  onOpenMessageFile,
  onOpenUrl,
}: {
  readonly message: TeamHubMessage;
  readonly onOpenMessageFile?: ComponentProps<
    typeof MessageReferenceCitations
  >["onOpenMessageFile"];
  readonly onOpenUrl?: ComponentProps<
    typeof MessageReferenceCitations
  >["onOpenUrl"];
}) {
  const hasRef =
    message.segments?.some(
      (segment) =>
        segment.type === "document" && segment.presentation !== "card",
    ) ||
    (typeof message.raw_message === "string" &&
      WEB_URL_HINT_PATTERN.test(message.raw_message));
  if (!hasRef) return null;
  return (
    <Suspense fallback={null}>
      <LazyMessageReferenceCitations
        message={message}
        onOpenMessageFile={onOpenMessageFile}
        onOpenUrl={onOpenUrl}
      />
    </Suspense>
  );
}
