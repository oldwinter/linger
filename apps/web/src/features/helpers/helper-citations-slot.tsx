import { type ComponentProps, lazy, Suspense } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import type { MessageReferenceCitations } from "./helper-citations-strip";

const LazyMessageReferenceCitations = lazy(async () => ({
  default: (await import("./helper-citations-strip")).MessageReferenceCitations,
}));

/**
 * Lightweight Room Chat slot that checks whether an Agent message carries
 * file/document references and lazy-loads the citations strip only on demand.
 */
export function MessageReferenceCitationsSlot({
  hasCard,
  isAgent,
  message,
  onOpenMessageFile,
}: {
  readonly hasCard: boolean;
  readonly isAgent: boolean;
  readonly message: TeamHubMessage;
  readonly onOpenMessageFile?: ComponentProps<
    typeof MessageReferenceCitations
  >["onOpenMessageFile"];
}) {
  if (!isAgent || hasCard) return null;
  const hasRef =
    (message.attachments?.length ?? 0) > 0 ||
    message.segments?.some(
      (segment) => segment.type === "document" || segment.type === "file",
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
