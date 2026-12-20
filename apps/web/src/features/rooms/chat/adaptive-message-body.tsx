import { lazy, memo, Suspense, useCallback } from "react";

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
export const AdaptiveMessageBody = memo(function AdaptiveMessageBody({
  authorKind,
  body,
  documentTitles,
  hasCard,
  mentionEveryone = false,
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
  readonly mentionEveryone?: boolean;
  readonly mentions?: readonly TeamHubActorRef[];
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenMessageFile: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly onQuickFollowUp?: (prompt: string) => void;
  readonly segments?: readonly TeamHubMessageSegment[];
}) {
  const interfaceMode = useInterfaceMode();
  const setReplyRhythm = interfaceMode?.setReplyRhythm;
  const onOpenDocument = useCallback(
    (document: TeamHubMessageDocumentSegment) =>
      onOpenMessageFile({
        ...document,
        content:
          documentTitles[document.document_id] ??
          (typeof document.content === "string"
            ? document.content.slice(1)
            : ""),
      }),
    [documentTitles, onOpenMessageFile],
  );
  const handleSwitchToDetailed = useCallback(() => {
    setReplyRhythm?.("detailed");
  }, [setReplyRhythm]);
  const onSwitchToDetailed = setReplyRhythm
    ? handleSwitchToDetailed
    : undefined;

  const markdownFallback = (
    <MessageMarkdown
      authorKind={authorKind}
      body={body}
      documentTitles={documentTitles}
      mentionEveryone={mentionEveryone}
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
          onSwitchToDetailed={onSwitchToDetailed}
          segments={segments}
        />
      </Suspense>
    );
  }

  return markdownFallback;
});
