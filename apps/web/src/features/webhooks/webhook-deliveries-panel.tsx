import { RefreshIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { commonMessages } from "@/i18n/common.messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { formatUpdatedAt } from "@/lib/date-format";

import {
  deliveryErrorHint,
  deliveryStatusPresentation,
  webhookDeliveriesQueryOptions,
  type WebhookDelivery,
} from "./webhook-queries";
import { webhooksMessages as m } from "./webhooks.messages";

interface WebhookDeliveriesPanelProps {
  readonly api: TeamHubApi;
  readonly tenantId: string;
  readonly hookId: string;
}

export function WebhookDeliveriesPanel({
  api,
  tenantId,
  hookId,
}: WebhookDeliveriesPanelProps) {
  const t = useT();
  const [expandedPayloadId, setExpandedPayloadId] = useState<string | null>(
    null,
  );
  const deliveriesQuery = useQuery(
    webhookDeliveriesQueryOptions(api, tenantId, hookId),
  );
  const items = Array.isArray(deliveriesQuery.data?.items)
    ? deliveriesQuery.data.items
    : [];

  return (
    <div
      className="mt-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid={`webhook-deliveries-${hookId}`}
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="text-xs font-semibold text-foreground">
            {t(m.deliveriesHeading)}
          </h4>
          <span className="text-[11px] text-muted-foreground">
            {t(m.deliveriesRetentionHint)}
          </span>
        </div>
        <Button
          aria-label={t(m.deliveriesRefresh)}
          loading={deliveriesQuery.isFetching}
          onClick={() => void deliveriesQuery.refetch()}
          size="compact"
          tone="secondary"
          type="button"
        >
          <Icon icon={RefreshIcon} size={12} />
          <span>{t(m.refresh)}</span>
        </Button>
      </div>

      {deliveriesQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(m.deliveriesLoading)}
          className="flex flex-col gap-2"
          role="status"
        >
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
        </div>
      ) : deliveriesQuery.error ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-3 py-2 text-xs text-[var(--app-status-danger-text)]"
          role="alert"
        >
          <span className="min-w-0 flex-1 break-words">
            {deliveriesQuery.error instanceof Error
              ? deliveriesQuery.error.message
              : t(m.deliveriesError)}
          </span>
          <Button
            onClick={() => void deliveriesQuery.refetch()}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <p className="py-4 text-center text-xs text-muted-foreground">
          {t(m.deliveriesEmpty)}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((delivery) => (
            <DeliveryRow
              delivery={delivery}
              expanded={expandedPayloadId === delivery.id}
              key={delivery.id}
              onTogglePayload={() =>
                setExpandedPayloadId((current) =>
                  current === delivery.id ? null : delivery.id,
                )
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function DeliveryRow({
  delivery,
  expanded,
  onTogglePayload,
}: {
  readonly delivery: WebhookDelivery;
  readonly expanded: boolean;
  readonly onTogglePayload: () => void;
}) {
  const translation = useTranslation();
  const { t } = translation;
  const statusInfo = deliveryStatusPresentation(delivery.status);
  const errorHintMessage = deliveryErrorHint(delivery.error_code);
  const hasPayloadSummary =
    Object.keys(delivery.payload_summary ?? {}).length > 0;
  const eventLabel = delivery.event_type || t(m.deliveryEventFallback);
  const deliveryTarget = compactAriaTarget(
    delivery.subject_key
      ? `${eventLabel} (${delivery.subject_key})`
      : eventLabel,
  );
  const payloadToggleLabel = expanded
    ? t(m.deliveryHidePayload)
    : t(m.deliveryShowPayload);

  return (
    <li className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <StatusPill tone={statusInfo.tone}>
            {statusInfo.rawLabel ?? t(statusInfo.label)}
          </StatusPill>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground tabular-nums">
            HTTP {delivery.http_status}
          </span>
          <span className="truncate font-mono text-[11px] font-medium text-foreground">
            {delivery.event_type || t(m.deliveryEventFallback)}
          </span>
          {delivery.subject_key ? (
            <span className="truncate text-[11px] text-muted-foreground">
              {t(m.deliverySubject, { subject: delivery.subject_key })}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <time
            className="text-[11px] text-muted-foreground tabular-nums"
            dateTime={delivery.received_at}
          >
            {formatUpdatedAt(delivery.received_at, undefined, translation)}
          </time>
          {hasPayloadSummary ? (
            <Button
              aria-expanded={expanded}
              aria-label={
                deliveryTarget
                  ? t(uxa.actionOnTarget, {
                      action: payloadToggleLabel,
                      target: deliveryTarget,
                    })
                  : undefined
              }
              data-voice-readonly=""
              onClick={onTogglePayload}
              size="compact"
              tone="ghost"
              type="button"
            >
              {payloadToggleLabel}
            </Button>
          ) : null}
        </div>
      </div>

      {delivery.error_code ? (
        <div className="mt-1.5 flex flex-col gap-0.5 rounded-md border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2 py-1 text-[11px] text-[var(--app-status-danger-text)]">
          <span className="font-mono font-medium">
            {t(m.deliveryErrorCode, { code: delivery.error_code })}
          </span>
          {errorHintMessage ? <span>{t(errorHintMessage)}</span> : null}
        </div>
      ) : null}

      {expanded && hasPayloadSummary ? (
        <pre className="workspace-scrollbar mt-2 max-h-48 overflow-auto rounded-md border border-border bg-muted/40 p-2 font-mono text-[11px] text-foreground">
          {JSON.stringify(delivery.payload_summary, null, 2)}
        </pre>
      ) : null}
    </li>
  );
}
