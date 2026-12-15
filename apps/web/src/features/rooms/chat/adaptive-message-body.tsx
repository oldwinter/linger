import { lazy, Suspense } from "react";

import type {
  TeamHubActorRef,
  TeamHubMessageDocumentSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";

import { useInterfaceMode } from "../interface-mode/workspace-context";
import { MessageMarkdown } from "./message-markdown";

const LazyConciseReplyCard = lazy(async () => ({
  default: (await import("./concise-reply-card")).ConciseReplyCard,
}));

/**
 * Renders either the Simple Mode concise rhythm card (loaded lazily only when
 * active) or standard MessageMarkdown depending on workspace interface mode.
 */
export function AdaptiveMessageBody({
  authorKind,
  body,
  documentTitles,
  hasCard,
  mentions,
  onOpenActor,
  onOpenMessageFile,
  onOpenUrl,
  onQuickFollowUp,
  segments,
}: {
  readonly authorKind: "agent" | "human";
  readonly body: string;
  readonly documentTitles: Readonly<Record<string, string>>;
  readonly hasCard: boolean;
  readonly mentions?: TeamHubActorRef[];
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenMessageFile: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly onQuickFollowUp?: (prompt: string) => void;
  readonly segments?: TeamHubMessageSegment[];
}) {
  const interfaceMode = useInterfaceMode();
  const onOpenDocument = (document: TeamHubMessageDocumentSegment) =>
    onOpenMessageFile({
      ...document,
      content:
        documentTitles[document.document_id] ??
        (typeof document.content === "string" ? document.content.slice(1) : ""),
    });

  const markdownFallback = (
    <MessageMarkdown
      authorKind={authorKind}
      body={body}
      documentTitles={documentTitles}
      mentions={mentions}
      onOpenActor={onOpenActor}
      onOpenDocument={onOpenDocument}
      onOpenUrl={onOpenUrl}
      segments={segments}
    />
  );

  if (
    interfaceMode?.simple &&
    (interfaceMode.replyRhythm ?? "concise") === "concise" &&
    authorKind === "agent" &&
    !hasCard
  ) {
    return (
      <Suspense fallback={markdownFallback}>
        <LazyConciseReplyCard
          body={body}
          documentTitles={documentTitles}
          mentions={mentions}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          onQuickFollowUp={onQuickFollowUp}
          onSwitchToDetailed={
            interfaceMode.setReplyRhythm
              ? () => interfaceMode.setReplyRhythm?.("detailed")
              : undefined
          }
          segments={segments}
        />
      </Suspense>
    );
  }

  return markdownFallback;
}
