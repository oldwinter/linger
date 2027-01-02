import type { ComponentType, ReactNode } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  createDeferredComponentLoader,
  RoomLazyErrorBoundary,
  useDeferredComponent,
} from "../room-lazy-boundary";
import { chatDividersMessages } from "./chat-dividers.messages";
import type { ChatTimelineDividerNoticeData } from "./chat-timeline-divider-notice";

export interface DeferredTimelineDividerNoticeProps {
  readonly entering?: boolean;
  readonly message: TeamHubMessage;
  readonly notice: ChatTimelineDividerNoticeData;
}

const dividerNoticeLoader =
  createDeferredComponentLoader<DeferredTimelineDividerNoticeProps>(
    async () =>
      (await import("./chat-timeline-divider-notice"))
        .ChatTimelineDividerNotice,
  );

export function setDividerNoticeLoaderForTest(
  loader:
    | (() => Promise<ComponentType<DeferredTimelineDividerNoticeProps>>)
    | null,
): void {
  dividerNoticeLoader.setLoaderForTest(loader);
}

function fallbackRuntimeScopeMessage(scope: string | undefined) {
  switch (scope) {
    case "chat":
      return chatDividersMessages.noticeRuntimeScopeChat;
    case "computer":
      return chatDividersMessages.noticeRuntimeScopeComputer;
    case "deferred":
      return chatDividersMessages.noticeRuntimeScopeDeferred;
    default:
      return chatDividersMessages.noticeRuntimeScopeAgent;
  }
}

/**
 * Lazy boundary for `context_compacted` and `runtime_switched` hairline
 * dividers so runtime brand logos and model-label formatters stay out of the
 * Room Chat static JS closure.
 */
export function DeferredTimelineDividerNotice({
  entering = false,
  message,
  notice,
}: DeferredTimelineDividerNoticeProps) {
  const t = useT();
  const { Component: DividerNotice, failed } = useDeferredComponent(
    dividerNoticeLoader,
    { retryOnOnline: true },
  );

  const renderHairlineShell = (
    content: ReactNode,
    stateAttr: "fallback" | "loading",
  ) => (
    <div
      aria-hidden={stateAttr === "loading" ? true : undefined}
      className="room-notice-row flex w-full items-center gap-3 py-2 [text-autospace:normal]"
      data-divider-state={stateAttr}
      data-entering={entering}
      data-message-kind="room_notice"
      data-notice-type={notice.type}
      role={stateAttr === "fallback" ? "note" : undefined}
    >
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border/80" />
      <div className="flex min-h-4 min-w-0 max-w-full flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-center text-[11px] leading-4 text-muted-foreground">
        {content}
      </div>
      <span aria-hidden="true" className="h-px min-w-3 flex-1 bg-border/80" />
    </div>
  );

  const fallbackText =
    notice.type === "context_compacted"
      ? t(chatDividersMessages.noticeContextCompacted)
      : (() => {
          const scopeLabel = t(fallbackRuntimeScopeMessage(notice.scope));
          const fromLabel = notice.from_model_label?.trim();
          const toLabel = notice.to_model_label?.trim();
          if (fromLabel && toLabel) {
            return `${fromLabel} \u2192 ${toLabel} \u00b7 ${scopeLabel}`;
          }
          if (toLabel) {
            return `${toLabel} \u00b7 ${scopeLabel}`;
          }
          return scopeLabel;
        })();

  const fallback = renderHairlineShell(<span>{fallbackText}</span>, "fallback");

  if (failed) return fallback;
  if (!DividerNotice) {
    return renderHairlineShell(
      <span aria-hidden="true" className="inline-block h-4 w-24" />,
      "loading",
    );
  }

  return (
    <RoomLazyErrorBoundary fallback={fallback} key={message.id}>
      <DividerNotice entering={entering} message={message} notice={notice} />
    </RoomLazyErrorBoundary>
  );
}
