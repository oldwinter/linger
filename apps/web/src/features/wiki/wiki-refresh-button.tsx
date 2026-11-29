import { RefreshIcon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubPersonalWikiRefreshOutcome } from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { useRequestWikiRefresh } from "./wiki-refresh";
import { wikiMessages as m } from "./wiki.messages";

const outcomeMessage: Record<
  TeamHubPersonalWikiRefreshOutcome,
  Message<string>
> = {
  accepted: m.refreshStarted,
  already_latest: m.alreadyUpToDate,
  in_progress: m.refreshAlreadyRunning,
  no_sources: m.addSourceBeforeRefresh,
};

/**
 * The Wiki tab's own refresh action. Its outcome is shown in plain words, and
 * the polling hook reloads the pages while the server runs the refresh.
 */
export function WikiRefreshButton({
  refreshing,
  tenantId,
}: {
  refreshing: boolean;
  tenantId: string;
}) {
  const t = useT();
  const request = useRequestWikiRefresh(tenantId);
  const message = request.error
    ? request.error.message || t(m.refreshCouldNotStart)
    : request.isPending || refreshing
      ? null
      : request.data
        ? t(outcomeMessage[request.data.outcome])
        : null;
  return (
    <div className="ml-auto flex items-center gap-3">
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
        onClick={() => request.mutate()}
        size="compact"
        title={
          refreshing ? t(m.refreshAlreadyRunningTitle) : t(m.refreshFromSources)
        }
        tone="ghost"
      >
        <Icon icon={RefreshIcon} size={14} className="shrink-0" />
        {refreshing ? t(m.refreshing) : t(m.refreshWiki)}
      </Button>
    </div>
  );
}
