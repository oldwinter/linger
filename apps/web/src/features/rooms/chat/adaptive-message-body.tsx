import {
  Component,
  lazy,
  memo,
  Suspense,
  useCallback,
  useState,
  type ReactNode,
} from "react";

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

function nthNewline(body: string, count: number, maxEnd: number): number {
  let idx = -1;
  for (let n = 0; n < count; n += 1) {
    idx = body.indexOf("\n", idx + 1);
    if (idx === -1 || idx >= maxEnd) return -1;
  }
  return idx;
}

function shouldFoldLongReply(body: string, isRecentMessage: boolean): boolean {
  if (body.length < 3_000) return false;
  return (
    body.length >= (isRecentMessage ? 16_000 : 6_000) ||
    nthNewline(body, isRecentMessage ? 259 : 119, body.length) !== -1
  );
}

function BoundedPlainTextPreview({
  body,
  kind,
}: {
  readonly body: string;
  readonly kind: "loading" | "error";
}) {
  const cap = Math.min(body.length, 1_800);
  const cut = nthNewline(body, 36, cap);
  const end = cut === -1 ? cap : cut;
  const text =
    end > 0 && end < body.length
      ? `${body.slice(0, body.charCodeAt(end - 1) >= 0xd800 && body.charCodeAt(end - 1) <= 0xdbff ? end - 1 : end).trimEnd()}\n…`
      : body;
  return (
    <div
      className="whitespace-pre-wrap break-words text-sm leading-relaxed"
      data-long-reply-fallback={kind}
      data-testid={`long-reply-${kind}-fallback`}
    >
      {text}
    </div>
  );
}

class LongReplyErrorBoundary extends Component<
  {
    readonly children: ReactNode;
    readonly fallback: ReactNode;
    readonly k: string;
  },
  { readonly e: boolean; readonly k: string }
> {
  override state = { e: false, k: this.props.k };

  static getDerivedStateFromError() {
    return { e: true };
  }

  static getDerivedStateFromProps(
    p: { readonly k: string },
    s: { readonly e: boolean; readonly k: string },
  ) {
    return p.k !== s.k ? { e: false, k: p.k } : null;
  }

  override render() {
    return this.state.e ? this.props.fallback : this.props.children;
  }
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
  const id = messageId ?? "";

  const [fold, setFold] = useState(() => ({
    e: Boolean(focused),
    f: Boolean(focused),
    i: id,
    n: focusNonce,
  }));

  let foldExpanded = fold.e;
  if (fold.i !== id || Boolean(focused) !== fold.f || focusNonce !== fold.n) {
    foldExpanded = fold.i !== id ? Boolean(focused) : focused ? true : fold.e;
    setFold({
      e: foldExpanded,
      f: Boolean(focused),
      i: id,
      n: focusNonce,
    });
  }

  const handleFoldExpandedChange = useCallback(
    (e: boolean) => setFold((prev) => ({ ...prev, e, i: id })),
    [id],
  );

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

  const mdProps = {
    authorizationComputer,
    authorKind,
    body,
    documentTitles,
    mentionEveryone,
    mentions,
    onOpenActor,
    onOpenDocument,
    onOpenUrl,
    segments,
    streaming,
  };

  const agentPlain = authorKind === "agent" && !hasCard;
  const effectiveRhythm =
    interfaceMode?.replyRhythm ??
    (layoutPolicy.defaultNaturalReading ? "detailed" : "concise");

  if (interfaceMode?.simple && effectiveRhythm === "concise" && agentPlain) {
    return (
      <Suspense fallback={<MessageMarkdown {...mdProps} />}>
        <LazyConciseReplyCard
          {...mdProps}
          onQuickFollowUp={onQuickFollowUp}
          onSwitchToDetailed={onSwitchToDetailed}
        />
      </Suspense>
    );
  }

  const renderedBody =
    !hasCard && shouldFoldLongReply(body, isRecentMessage) ? (
      <LongReplyErrorBoundary
        fallback={<BoundedPlainTextPreview body={body} kind="error" />}
        k={id}
      >
        <Suspense
          fallback={<BoundedPlainTextPreview body={body} kind="loading" />}
        >
          <LazyLongReplyFold
            {...mdProps}
            expanded={foldExpanded}
            focused={focused}
            focusNonce={focusNonce}
            isRecentMessage={isRecentMessage}
            messageId={messageId}
            onExpandedChange={handleFoldExpandedChange}
          />
        </Suspense>
      </LongReplyErrorBoundary>
    ) : (
      <MessageMarkdown {...mdProps} />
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
