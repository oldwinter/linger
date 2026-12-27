import { lazy, memo, Suspense, useCallback } from "react";

import type {
  TeamHubActorRef,
  TeamHubLocalComputer,
  TeamHubMessageDocumentSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";

import { resolveLayoutPolicyFromContext } from "../interface-mode/layout-policy";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import { MessageMarkdown } from "./message-markdown";

const LazyConciseReplyCard = lazy(async () => ({
  default: (await import("./concise-reply-card")).ConciseReplyCard,
}));

const LazyFollowupChipsStrip = lazy(
  () => import("./followup-lingerx/followup-chips-strip"),
);

const LazyLongReplyFold = lazy(
  () => import("./long-reply-lingerx/long-reply-fold"),
);

function shouldFoldLongReply(body: string, isRecentMessage: boolean): boolean {
  if (body.length < 3_000) return false;
  const charLimit = isRecentMessage ? 16_000 : 6_000;
  if (body.length >= charLimit) return true;
  const lineLimit = isRecentMessage ? 260 : 120;
  let lines = 1;
  let index = body.indexOf("\n");
  while (index !== -1) {
    lines += 1;
    if (lines >= lineLimit) return true;
    index = body.indexOf("\n", index + 1);
  }
  return false;
}

/**
 * Compact O(n) pre-check so ordinary prose replies never load the lazy
 * follow-up extractor chunk. Skips fenced code blocks and bounds tail scans.
 */
function hasPotentialFollowupListMarker(body: string): boolean {
  const n = body.length;
  let fence = "";
  let ordered = 0;
  const tail =
    n > 24_000 ? body.slice(body.indexOf("\n", n - 16_000) + 1 || n) : body;
  for (const line of tail.split("\n")) {
    const raw = line.trimStart();
    if (
      (raw.startsWith("```") &&
        (fence === "`" || !raw.slice(3).includes("`"))) ||
      raw.startsWith("~~~")
    ) {
      fence = fence === raw[0] ? "" : fence || raw[0]!;
      ordered = 0;
    } else if (!fence && line.length - raw.length < 4) {
      if (/^[-*+]\s+\[[ \t]\]\s/.test(raw)) return true;
      ordered = /^[1-9]\d?[.)]\s/.test(raw) ? ordered + 1 : raw ? 0 : ordered;
      if (ordered > 1) return true;
    }
  }
  return false;
}

/**
 * Renders either the Simple Mode concise rhythm card (loaded lazily only when
 * active) or standard MessageMarkdown (with optional lazy follow-up chips on
 * structured completed Agent replies) depending on workspace interface mode.
 */
export const AdaptiveMessageBody = memo(function AdaptiveMessageBody({
  authorizationComputer,
  authorKind,
  body,
  documentTitles,
  focused = false,
  focusNonce = null,
  hasCard,
  isRecentMessage = false,
  mentionEveryone = false,
  mentions,
  messageId,
  onOpenActor,
  onOpenMessageFile,
  onOpenUrl,
  onQuickFollowUp,
  segments,
  streaming = false,
}: {
  readonly authorizationComputer?: TeamHubLocalComputer;
  readonly authorKind: "agent" | "human";
  readonly body: string;
  readonly documentTitles: Readonly<Record<string, string>>;
  readonly focused?: boolean;
  readonly focusNonce?: number | null;
  readonly hasCard: boolean;
  readonly isRecentMessage?: boolean;
  readonly mentionEveryone?: boolean;
  readonly mentions?: readonly TeamHubActorRef[];
  readonly messageId?: string;
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenMessageFile: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly onQuickFollowUp?: (prompt: string) => void;
  readonly segments?: readonly TeamHubMessageSegment[];
  readonly streaming?: boolean;
}) {
  const interfaceMode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(interfaceMode);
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
      authorizationComputer={authorizationComputer}
      streaming={streaming}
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

  const agentPlain = authorKind === "agent" && !hasCard;
  const effectiveRhythm =
    interfaceMode?.replyRhythm ??
    (layoutPolicy.defaultNaturalReading ? "detailed" : "concise");

  if (interfaceMode?.simple && effectiveRhythm === "concise" && agentPlain) {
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
          streaming={streaming}
        />
      </Suspense>
    );
  }

  const renderedBody =
    !streaming &&
    !hasCard &&
    !focused &&
    shouldFoldLongReply(body, isRecentMessage) ? (
      <Suspense fallback={markdownFallback}>
        <LazyLongReplyFold
          authorKind={authorKind}
          body={body}
          documentTitles={documentTitles}
          focused={focused}
          focusNonce={focusNonce}
          isRecentMessage={isRecentMessage}
          mentionEveryone={mentionEveryone}
          mentions={mentions}
          messageId={messageId}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          segments={segments}
          streaming={streaming}
        />
      </Suspense>
    ) : (
      markdownFallback
    );

  if (
    agentPlain &&
    !streaming &&
    onQuickFollowUp &&
    hasPotentialFollowupListMarker(body)
  ) {
    return (
      <>
        {renderedBody}
        <Suspense fallback={null}>
          <LazyFollowupChipsStrip
            body={body}
            onQuickFollowUp={onQuickFollowUp}
          />
        </Suspense>
      </>
    );
  }

  return renderedBody;
});
