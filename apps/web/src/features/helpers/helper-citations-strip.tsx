import { BookOpen01Icon } from "@hugeicons/core-free-icons";
import { useMemo } from "react";

import { Icon } from "@/components/ui/icon";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { extractMessageCitations } from "./helper-citations";
import { helpersMessages as m } from "./helpers.messages";

/** Displays real document/file citations referenced by an assistant message. */
export function MessageReferenceCitations({
  message,
  onOpenMessageFile,
}: {
  readonly message: TeamHubMessage;
  readonly onOpenMessageFile?: (segment: {
    readonly content: string;
    readonly document_id: string;
    readonly type: "document";
  }) => void;
}) {
  const t = useT();
  const citations = useMemo(() => extractMessageCitations(message), [message]);
  if (citations.length === 0) return null;
  return (
    <div
      aria-label={t(m.workspaceCitationsLabel)}
      className="mt-1.5 flex flex-wrap items-center gap-1.5"
      data-testid="message-reference-citations"
    >
      <span className="inline-flex items-center gap-1 text-2xs text-app-muted">
        <Icon icon={BookOpen01Icon} size={12} />
        {t(m.workspaceCitationsLabel)}
      </span>
      {citations.map((citation) =>
        citation.documentId && onOpenMessageFile ? (
          <button
            className="inline-flex max-w-[220px] items-center rounded-md border border-border/80 bg-muted/50 px-2 py-0.5 text-2xs font-medium text-app-body transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            key={citation.id}
            onClick={() =>
              onOpenMessageFile({
                content: citation.title,
                document_id: citation.documentId!,
                type: "document",
              })
            }
            type="button"
          >
            <span className="truncate">{citation.title}</span>
          </button>
        ) : (
          <span
            className="inline-flex max-w-[220px] items-center rounded-md border border-border/80 bg-muted/50 px-2 py-0.5 text-2xs text-app-muted"
            key={citation.id}
          >
            <span className="truncate">{citation.title}</span>
          </span>
        ),
      )}
    </div>
  );
}
