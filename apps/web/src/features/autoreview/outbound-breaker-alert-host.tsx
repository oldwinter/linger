import { RefreshIcon, ShieldAlertIcon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import type { AutoReviewClient } from "./api";
import { autoreviewMessages as m } from "./autoreview.messages";
import { OutboundBreakerAlertBanner } from "./outbound-breaker-alert-banner";
import { outboundBreakerAlertMessages as obm } from "./outbound-breaker-alert.messages";
import {
  formatAutoReviewError,
  useAutoreviewOverview,
  useAutoreviewScope,
  useResetOutboundBreaker,
} from "./queries";

export interface OutboundBreakerAlertHostProps {
  readonly tenantId: string;
  readonly computerId: string;
  /** Optional typed client override for embedded hosts or unit tests. */
  readonly client?: AutoReviewClient;
}

/**
 * Renders the hoisted outbound circuit-breaker alert banner directly from the
 * shared Auto-review query cache without reserving vertical space when healthy,
 * while surfacing localized load/refresh errors cleanly above the fold.
 */
export function OutboundBreakerAlertHost(props: OutboundBreakerAlertHostProps) {
  const scope = useAutoreviewScope(
    props.tenantId,
    props.computerId,
    props.client,
  );
  return (
    <OutboundBreakerAlertHostBody
      client={scope.client}
      computerId={props.computerId}
      key={scope.scopeKey}
      sourceId={scope.sourceId}
      tenantId={props.tenantId}
    />
  );
}

interface OutboundBreakerAlertHostBodyProps {
  readonly client: AutoReviewClient | null;
  readonly tenantId: string;
  readonly computerId: string;
  readonly sourceId: string;
}

function OutboundBreakerAlertHostBody({
  client,
  computerId,
  sourceId,
  tenantId,
}: OutboundBreakerAlertHostBodyProps) {
  const t = useT();
  const { overview, query } = useAutoreviewOverview(
    client,
    tenantId,
    computerId,
    sourceId,
  );
  const alerts = overview?.circuit_breaker_alerts ?? [];
  const breakerReset = useResetOutboundBreaker({
    alerts: overview ? alerts : undefined,
    client,
    computerId,
    sourceId,
    tenantId,
  });

  if (!client) return null;

  const loadErrorDetail = query.isError
    ? formatAutoReviewError(query.error, t, "overview")
    : null;
  const loadFailedTitle = t(m.loadFailed);

  if (alerts.length === 0) {
    if (!query.isError) return null;
    return (
      <section
        aria-label={t(obm.heading)}
        className="flex flex-col gap-2.5 rounded-2xl border border-app-danger-border bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
        data-testid="outbound-breaker-load-error"
        role="alert"
      >
        <div className="flex w-full min-w-0 items-start gap-2 text-xs text-app-danger sm:flex-1">
          <Icon className="mt-0.5 shrink-0" icon={ShieldAlertIcon} size={15} />
          <div className="min-w-0 flex-1">
            <p className="font-medium [overflow-wrap:anywhere]">
              {loadFailedTitle}
            </p>
            {loadErrorDetail && loadErrorDetail !== loadFailedTitle ? (
              <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
                {loadErrorDetail}
              </p>
            ) : null}
          </div>
        </div>
        <Button
          className="shrink-0 self-start sm:self-center"
          data-testid="outbound-breaker-retry-button"
          disabled={query.isFetching}
          loading={query.isFetching}
          onClick={() => {
            void query.refetch();
          }}
          size="compact"
          tone="secondary"
        >
          {query.isFetching ? null : <Icon icon={RefreshIcon} size={13} />}
          <span>{t(commonMessages.retry)}</span>
        </Button>
      </section>
    );
  }

  if (!query.isError) {
    return (
      <OutboundBreakerAlertBanner
        alerts={alerts}
        isResetting={breakerReset.isResetting}
        onResetAll={breakerReset.resetAll}
        onResetTarget={breakerReset.resetTarget}
        resetError={breakerReset.resetError}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <OutboundBreakerAlertBanner
        alerts={alerts}
        isResetting={breakerReset.isResetting}
        onResetAll={breakerReset.resetAll}
        onResetTarget={breakerReset.resetTarget}
        resetError={breakerReset.resetError}
      />
      <div
        className="flex flex-col gap-2.5 rounded-xl border border-app-danger-border/60 bg-app-surface px-3 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3"
        data-testid="outbound-breaker-load-error"
        role="status"
      >
        <div className="w-full min-w-0 sm:flex-1">
          <p className="font-medium text-app-danger [overflow-wrap:anywhere]">
            {loadFailedTitle}
          </p>
          {loadErrorDetail && loadErrorDetail !== loadFailedTitle ? (
            <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
              {loadErrorDetail}
            </p>
          ) : null}
        </div>
        <Button
          className="shrink-0 self-start sm:self-center"
          data-testid="outbound-breaker-retry-button"
          disabled={query.isFetching}
          loading={query.isFetching}
          onClick={() => {
            void query.refetch();
          }}
          size="compact"
          tone="secondary"
        >
          {query.isFetching ? null : <Icon icon={RefreshIcon} size={13} />}
          <span>{t(commonMessages.retry)}</span>
        </Button>
      </div>
    </div>
  );
}
