import { RefreshIcon } from "@hugeicons/core-free-icons";
import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubPersonalWikiRefreshOutcome } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { useRequestWikiRefresh } from "./wiki-refresh";
import { wikiMessages as m } from "./wiki.messages";

export const wikiRefreshOutcomeMessage: Record<
  TeamHubPersonalWikiRefreshOutcome,
  Message<string>
> = {
  accepted: m.refreshStarted,
  already_latest: m.alreadyUpToDate,
  in_progress: m.refreshAlreadyRunning,
  no_sources: m.addSourceBeforeRefresh,
};

/**
 * Resolves a TeamHub refresh outcome to a localized status message, falling
 * back safely when a newer server sends an unknown or null outcome enum.
 */
export function resolveWikiRefreshOutcomeMessage(
  outcome: string | null | undefined,
  targeted = false,
): Message<string> {
  if (targeted && outcome === "no_sources") {
    return m.targetedRefreshNoSources;
  }
  if (
    typeof outcome === "string" &&
    Object.hasOwn(wikiRefreshOutcomeMessage, outcome)
  ) {
    return wikiRefreshOutcomeMessage[
      outcome as TeamHubPersonalWikiRefreshOutcome
    ];
  }
  return m.refreshStarted;
}

export interface WikiRefreshButtonProps {
  className?: string;
  documentIds?: string[];
  label?: string;
  pageKeys?: string[];
  refreshing: boolean;
  showOutcome?: boolean;
  tenantId: string;
  title?: string;
  tone?: "ghost" | "secondary";
}

/**
 * The Wiki tab's own refresh action (full or targeted by pageKeys/documentIds).
 * Its outcome is shown in plain words, and the polling hook reloads the pages
 * while the server runs the refresh.
 */
export function WikiRefreshButton({
  className = "ml-auto flex items-center gap-3",
  documentIds,
  label,
  pageKeys,
  refreshing,
  showOutcome = true,
  tenantId,
  title,
  tone = "ghost",
}: WikiRefreshButtonProps) {
  const t = useT();
  const request = useRequestWikiRefresh(tenantId);
  const refreshPendingRef = useRef(false);
  const targeted = Boolean(pageKeys?.length || documentIds?.length);
  const message = !showOutcome
    ? null
    : request.error
      ? request.error.message || t(m.refreshCouldNotStart)
      : request.isPending || refreshing
        ? null
        : request.data
          ? t(resolveWikiRefreshOutcomeMessage(request.data.outcome, targeted))
          : null;
  const triggerRefresh = () => {
    if (refreshing || refreshPendingRef.current || request.isPending) {
      return;
    }
    refreshPendingRef.current = true;
    const onSettled = () => {
      refreshPendingRef.current = false;
    };
    if (targeted) {
      request.mutate(
        {
          ...(pageKeys?.length ? { pageKeys } : {}),
          ...(documentIds?.length ? { documentIds } : {}),
        },
        { onSettled },
      );
      return;
    }
    request.mutate(undefined, { onSettled });
  };
  return (
    <div className={className}>
      {message ? (
        <span
          className="text-xs text-app-muted"
          role={request.error ? "alert" : "status"}
        >
          {message}
        </span>
      ) : null}
      <Button
        disabled={refreshing}
        loading={request.isPending}
        onClick={triggerRefresh}
        size="compact"
        title={
          refreshing
            ? t(m.refreshAlreadyRunningTitle)
            : (title ?? t(m.refreshFromSources))
        }
        tone={tone}
      >
        <Icon icon={RefreshIcon} size={14} className="shrink-0" />
        {refreshing ? t(m.refreshing) : (label ?? t(m.refreshWiki))}
      </Button>
    </div>
  );
}
