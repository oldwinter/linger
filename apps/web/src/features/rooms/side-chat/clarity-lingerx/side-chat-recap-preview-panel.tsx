import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import type {
  TeamHubMessagePage,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { useInterfaceMode } from "../../interface-mode/workspace-context";
import { roomMessagesQueryKey } from "../../room-queries";
import { sideChatClarityMessages as scm } from "./side-chat-clarity.messages";
import {
  buildSideChatRecapPreview,
  flattenCachedMessagesChronological,
  type SideChatRecapPreviewSourceKind,
} from "./side-chat-recap-preview-model";

export interface SideChatRecapPreviewPanelProps {
  readonly draftSummary: string;
  readonly isPending: boolean;
  readonly latestMessage?: TeamHubSideChatSummary["latest_message"] | null;
  readonly mainChatLabel: string;
  readonly onPrefillDraft: (draft: string) => void;
  readonly sideChatId: string;
  readonly tenantId: string;
}

function resolveSourceMessage(sourceKind: SideChatRecapPreviewSourceKind) {
  switch (sourceKind) {
    case "agent_reply":
      return scm.recapSourceAgentReply;
    case "recent_turns":
      return scm.recapSourceRecentTurns;
    case "latest_message":
      return scm.recapSourceLatestSummary;
    case "none":
      return null;
  }
}

export function SideChatRecapPreviewPanel({
  draftSummary,
  isPending,
  latestMessage,
  mainChatLabel,
  onPrefillDraft,
  sideChatId,
  tenantId,
}: SideChatRecapPreviewPanelProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isSimple = interfaceMode?.simple === true;
  const redactedPlaceholder = t(scm.autoTitleRedactedPlaceholder);

  const cachedData = queryClient.getQueryData<InfiniteData<TeamHubMessagePage>>(
    roomMessagesQueryKey(tenantId, sideChatId),
  );

  const preview = useMemo(() => {
    const cachedMessages = flattenCachedMessagesChronological(cachedData);
    return buildSideChatRecapPreview({
      cachedMessages,
      draftSummary,
      latestMessage,
      redactedPlaceholder,
    });
  }, [cachedData, draftSummary, latestMessage, redactedPlaceholder]);

  const sourceMessage =
    preview.mode === "auto" ? resolveSourceMessage(preview.sourceKind) : null;
  const heading =
    preview.mode === "custom"
      ? t(scm.recapPreviewHeadingCustom, { target: mainChatLabel })
      : t(scm.recapPreviewHeadingAuto, { target: mainChatLabel });

  return (
    <section
      aria-label={t(scm.recapPreviewRegionAria)}
      className="rounded-xl border border-app-border/70 bg-app-surface-soft/55 px-3 py-2.5"
      data-preview-mode={preview.mode}
      data-testid="side-chat-recap-preview"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-app-muted">
          <span className="truncate">{heading}</span>
          {!isSimple && sourceMessage ? (
            <span
              className="shrink-0 text-app-muted/80"
              data-testid="side-chat-recap-preview-source"
            >
              {`\u00b7 ${t(sourceMessage)}`}
            </span>
          ) : null}
        </div>
        {preview.mode === "auto" && preview.prefillDraft ? (
          <button
            aria-label={t(scm.recapPrefillAria)}
            className="inline-flex min-h-7 shrink-0 items-center rounded-md px-2 text-[11px] font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 sm:min-h-6"
            data-testid="side-chat-recap-prefill"
            disabled={isPending}
            onClick={() => onPrefillDraft(preview.prefillDraft)}
            type="button"
          >
            {t(scm.recapPrefillAction)}
          </button>
        ) : null}
      </div>

      {preview.mode === "empty" ? (
        <p
          className="mt-1.5 text-xs leading-relaxed text-app-muted"
          data-testid="side-chat-recap-preview-empty"
        >
          {t(scm.recapPreviewEmptyHint)}
        </p>
      ) : (
        <p
          className="mt-1.5 line-clamp-4 whitespace-pre-wrap break-words text-xs leading-relaxed text-app-body"
          data-testid="side-chat-recap-preview-text"
        >
          {preview.previewText}
        </p>
      )}
    </section>
  );
}
