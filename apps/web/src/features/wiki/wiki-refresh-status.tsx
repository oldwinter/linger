import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useId, useState, useSyncExternalStore } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { HeaderAlertNotice } from "@/components/ui/header-alert-notice";
import { Icon } from "@/components/ui/icon";
import { SegmentedBar } from "@/components/ui/telemetry-viz";
import {
  formatSystemModelTarget,
  useSystemModelRoutes,
} from "@/features/settings/system-model-routes-queries";
import type {
  TeamHubPersonalWikiDispatchFailureReason,
  TeamHubPersonalWikiSourceRejectionReason,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";

import {
  useRequestWikiRefresh,
  type WikiRefreshFailureReason,
  type WikiRefreshStatus,
} from "./wiki-refresh";
import { resolveWikiRefreshOutcomeMessage } from "./wiki-refresh-button";
import {
  dismissWikiRefreshFailure,
  readDismissedWikiRefreshFailure,
  subscribeWikiRefreshDismissals,
} from "./wiki-refresh-dismissal";
import { WikiWorkingLine } from "./wiki-working-card";
import { wikiMessages as m } from "./wiki.messages";

const actionableFailureMessages: Record<
  WikiRefreshFailureReason,
  Message<string>
> = {
  computer_offline: m.updatePausedComputerOffline,
  runtime_auth_required: m.updatePausedSignIn,
  runtime_incompatible: m.updatePausedIncompatible,
  runtime_rate_limited: m.updatePausedRateLimited,
  runtime_unavailable: m.updatePausedRuntimeUnavailable,
};

const diagnosticErrorMessages: Record<
  TeamHubPersonalWikiDispatchFailureReason,
  Message<string>
> = {
  candidate_invalid: m.diagErrorCandidateInvalid,
  candidate_unavailable: m.diagErrorCandidateUnavailable,
  computer_offline: m.updatePausedComputerOffline,
  object_mismatch: m.diagErrorObjectMismatch,
  object_unavailable: m.diagErrorObjectUnavailable,
  runtime_auth_required: m.updatePausedSignIn,
  runtime_incompatible: m.updatePausedIncompatible,
  runtime_rate_limited: m.updatePausedRateLimited,
  runtime_unavailable: m.updatePausedRuntimeUnavailable,
  settlement_unavailable: m.diagErrorSettlementUnavailable,
};

const rejectionReasonMessages: Record<
  TeamHubPersonalWikiSourceRejectionReason,
  Message<string>
> = {
  import_pending: m.diagRejectImportPending,
  no_text: m.diagRejectNoText,
  scanned: m.diagRejectScanned,
  text_pending: m.diagRejectTextPending,
  too_large: m.diagRejectTooLarge,
  unreadable: m.diagRejectUnreadable,
  unsupported_type: m.diagRejectUnsupportedType,
};

function isActionableReason(
  reason: string | undefined,
): reason is WikiRefreshFailureReason {
  return Boolean(reason && Object.hasOwn(actionableFailureMessages, reason));
}

function formatDiagnosticTime(
  value: string | undefined,
  locale: string,
): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf())) return null;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(parsed);
}

interface WikiRefreshBannerProps extends Pick<WikiRefreshStatus, "refreshing"> {
  agentActorId?: string;
}

/** One quiet working line shown above Wiki content while a refresh writes pages. */
export function WikiRefreshBanner({
  agentActorId,
  refreshing,
}: WikiRefreshBannerProps) {
  const t = useT();
  if (!refreshing) return null;
  return (
    <WikiWorkingLine
      actorId={agentActorId}
      className="mb-6"
      text={t(m.writingWiki)}
    />
  );
}

interface WikiRefreshFailureNoticeProps extends Pick<
  WikiRefreshStatus,
  | "failed"
  | "failureReason"
  | "hasPublishedWiki"
  | "latestRefreshId"
  | "refreshing"
> {
  className?: string;
  tenantId: string;
}

/**
 * Collapsed header indicator for a failed Wiki refresh, sharing the same alert
 * icon, popover card, and dismissal behavior as the Another Me Chat indicator.
 * Transient or unknown failures stay silent when a published Wiki already
 * exists.
 */
export function WikiRefreshFailureNotice({
  className,
  failed,
  failureReason,
  hasPublishedWiki,
  latestRefreshId,
  refreshing,
  tenantId,
}: WikiRefreshFailureNoticeProps) {
  const t = useT();
  const dismissedSignature = useSyncExternalStore(
    subscribeWikiRefreshDismissals,
    () => readDismissedWikiRefreshFailure(tenantId),
    () => undefined,
  );

  if (refreshing || !failed) return null;
  const actionable = isActionableReason(failureReason);
  if (!actionable && hasPublishedWiki) return null;

  const signature = `${latestRefreshId ?? ""}:${actionable ? failureReason : "generic"}`;
  if (dismissedSignature === signature) return null;

  const text = t(
    actionable ? actionableFailureMessages[failureReason] : m.updatePaused,
  );

  const actionTarget =
    actionable && failureReason === "runtime_rate_limited"
      ? {
          label: t(m.openSystemModelsSettings),
          to: `/t/${encodeURIComponent(tenantId)}/settings/system-models`,
        }
      : actionable
        ? {
            label: t(m.openComputerSettings),
            to: `/t/${encodeURIComponent(tenantId)}/settings/computers`,
          }
        : undefined;

  return (
    <HeaderAlertNotice
      action={actionTarget}
      className={className}
      dismissLabel={t(m.dismissUpdateNotice)}
      key={`${tenantId}:${signature}`}
      onDismiss={() => dismissWikiRefreshFailure(tenantId, signature)}
      text={text}
    />
  );
}

interface WikiRefreshDiagnosticsBarProps extends Pick<
  WikiRefreshStatus,
  "diagnostics" | "failed" | "failureReason" | "refreshing"
> {
  tenantId: string;
}

/**
 * Compact refresh observability bar and expandable diagnostics drawer on the
 * Wiki tab. Unlike the header failure popover, it surfaces every failure code
 * (including generation/candidate errors) even when an older Wiki is already
 * published, along with pending, deferred, and excluded source details.
 */
export function WikiRefreshDiagnosticsBar({
  diagnostics,
  failed,
  failureReason,
  refreshing,
  tenantId,
}: WikiRefreshDiagnosticsBarProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const [expanded, setExpanded] = useState(false);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const drawerId = useId();
  const request = useRequestWikiRefresh(tenantId);
  const systemRoutes = useSystemModelRoutes(tenantId);

  if (!diagnostics && !failed) return null;

  const routeItems = Array.isArray(systemRoutes.data?.items)
    ? systemRoutes.data.items
    : [];
  const wikiRoute = routeItems.find((item) => item?.workload_kind === "wiki");
  const wikiModelSummary = formatSystemModelTarget(
    wikiRoute?.effective,
    t(m.diagModelDefault),
  );
  const wikiModelSourceLabel =
    wikiRoute?.effective?.source === "custom"
      ? t(m.diagModelSourceCustom)
      : wikiRoute?.effective?.source === "another_me_fallback"
        ? t(m.diagModelSourceFallback)
        : wikiRoute?.effective
          ? t(m.diagModelSourceAnotherMe)
          : null;

  const latest = diagnostics?.latest_refresh;
  const sources = diagnostics?.sources;
  const sourcePipelineTotal = sources
    ? sources.published_count +
      sources.pending_count +
      sources.deferred_count +
      sources.excluded_count
    : 0;
  const collections = diagnostics?.collections;
  const errorCode = latest?.error_code ?? failureReason;
  const isConflicted = latest?.status === "conflicted";
  const hasFailure =
    !refreshing && (failed || latest?.status === "failed" || isConflicted);
  const hasAttention =
    hasFailure ||
    Boolean(
      sources &&
      (sources.pending_count > 0 ||
        sources.deferred_count > 0 ||
        sources.excluded_count > 0),
    );

  const lastSucceededLabel = formatDiagnosticTime(
    diagnostics?.last_succeeded_at,
    locale,
  );
  const lastFailedLabel = formatDiagnosticTime(
    diagnostics?.last_failed_at ??
      (hasFailure ? latest?.updated_at : undefined),
    locale,
  );

  const errorMessage = isConflicted
    ? t(m.diagErrorConflicted)
    : errorCode && Object.hasOwn(diagnosticErrorMessages, errorCode)
      ? t(diagnosticErrorMessages[errorCode])
      : t(m.updatePaused);

  const summaryText = refreshing
    ? t(m.diagStatusRefreshing)
    : hasFailure
      ? errorMessage
      : lastSucceededLabel
        ? t(m.diagLastUpdated, { time: lastSucceededLabel })
        : t(m.diagNeverPublished);

  const toneClasses = hasFailure
    ? "border-destructive/30 bg-destructive/5"
    : hasAttention
      ? "border-app-border-strong bg-muted/40"
      : "border-app-border bg-muted/25";

  const statusIcon = hasFailure
    ? AlertCircleIcon
    : hasAttention || refreshing
      ? InformationCircleIcon
      : CheckmarkCircle02Icon;

  const statusIconClass = hasFailure
    ? "shrink-0 text-destructive"
    : "shrink-0 text-muted-foreground";

  const triggerFullRetry = () => {
    setActiveDocId(null);
    request.mutate(undefined);
  };

  const triggerDocumentRefresh = (documentId: string) => {
    setActiveDocId(documentId);
    request.mutate({ documentIds: [documentId] });
  };

  const actionFeedback = request.error
    ? request.error.message || t(m.refreshCouldNotStart)
    : request.isPending
      ? null
      : request.data
        ? t(
            resolveWikiRefreshOutcomeMessage(
              request.data.outcome,
              Boolean(activeDocId),
            ),
          )
        : null;

  return (
    <section
      aria-label={t(m.diagRegionLabel)}
      className={`mb-5 rounded-xl border px-3.5 py-2.5 text-xs ${toneClasses}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div
          className="flex min-w-[min(100%,14rem)] flex-1 items-center gap-2 text-foreground"
          data-status={refreshing ? "refreshing" : hasFailure ? "failed" : "ok"}
        >
          <Icon className={statusIconClass} icon={statusIcon} size={15} />
          <span className="min-w-0 font-medium leading-snug">
            {summaryText}
          </span>
        </div>

        {sources ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
            <span className="rounded-full bg-background/80 px-2 py-0.5 border border-border/60">
              {t(m.diagSyncedBadge, { count: sources.published_count })}
            </span>
            {sources.pending_count > 0 ? (
              <span className="rounded-full bg-background px-2 py-0.5 font-medium text-foreground border border-border">
                {t(m.diagPendingBadge, { count: sources.pending_count })}
              </span>
            ) : null}
            {sources.deferred_count > 0 ? (
              <span className="rounded-full bg-background px-2 py-0.5 font-medium text-foreground border border-border">
                {t(m.diagDeferredBadge, { count: sources.deferred_count })}
              </span>
            ) : null}
            {sources.excluded_count > 0 ? (
              <span className="rounded-full bg-background/80 px-2 py-0.5 border border-border/60">
                {t(m.diagExcludedBadge, { count: sources.excluded_count })}
              </span>
            ) : null}
          </div>
        ) : null}

        <div className="flex shrink-0 items-center gap-1.5">
          {hasFailure && !refreshing ? (
            <Button
              disabled={refreshing}
              loading={request.isPending && activeDocId === null}
              onClick={triggerFullRetry}
              size="compact"
              tone="secondary"
            >
              <Icon className="shrink-0" icon={RefreshIcon} size={12} />
              {t(m.diagRetryRefresh)}
            </Button>
          ) : null}
          <button
            aria-controls={drawerId}
            aria-expanded={expanded}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setExpanded((previous) => !previous)}
            type="button"
          >
            <Icon
              className="shrink-0"
              icon={expanded ? ArrowDown01Icon : ArrowRight01Icon}
              size={13}
            />
            {expanded ? t(m.diagHideDetails) : t(m.diagShowDetails)}
          </button>
        </div>
      </div>

      {sources && sourcePipelineTotal > 0 ? (
        <div className="mt-2.5" data-testid="wiki-source-pipeline-bar">
          <SegmentedBar
            ariaLabel={t(m.diagSourcePipelineAria)}
            height="xs"
            segments={[
              {
                id: "published",
                label: t(m.diagMetricPublished),
                value: sources.published_count,
                color: "var(--telemetry-ok)",
                formattedValue: String(sources.published_count),
              },
              {
                id: "pending",
                label: t(m.diagMetricPending),
                value: sources.pending_count,
                color: "hsl(var(--town-info))",
                formattedValue: String(sources.pending_count),
              },
              {
                id: "deferred",
                label: t(m.diagMetricDeferred),
                value: sources.deferred_count,
                color: "var(--telemetry-warn)",
                formattedValue: String(sources.deferred_count),
              },
              {
                id: "excluded",
                label: t(m.diagMetricExcluded),
                value: sources.excluded_count,
                color: "hsl(var(--town-muted-foreground) / 0.35)",
                formattedValue: String(sources.excluded_count),
              },
            ]}
            total={sourcePipelineTotal}
          />
        </div>
      ) : null}

      {actionFeedback ? (
        <p
          className="mt-2 text-xs text-muted-foreground"
          role={request.error ? "alert" : "status"}
        >
          {actionFeedback}
        </p>
      ) : null}

      {expanded ? (
        <div
          className="mt-3 space-y-3 border-t border-border/70 pt-3 text-xs text-muted-foreground"
          id={drawerId}
        >
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 tabular-nums">
            <span>
              <strong className="font-medium text-foreground">
                {t(m.diagLastSucceededLabel)}
              </strong>{" "}
              {lastSucceededLabel ?? t(m.diagNone)}
            </span>
            {lastFailedLabel ? (
              <span>
                <strong className="font-medium text-foreground">
                  {t(m.diagLastFailedLabel)}
                </strong>{" "}
                {lastFailedLabel}
              </span>
            ) : null}
            {errorCode ? (
              <span>
                <strong className="font-medium text-foreground">
                  {t(m.diagErrorCodeLabel)}
                </strong>{" "}
                <code className="rounded bg-background/90 px-1.5 py-0.5 text-[11px] text-foreground">
                  {errorCode}
                </code>
              </span>
            ) : null}
            {latest?.sources_deferred ? (
              <span>{t(m.diagBatchDeferredHint)}</span>
            ) : null}
            {latest?.followup_requested ? (
              <span>{t(m.diagFollowupQueuedHint)}</span>
            ) : null}
            {isActionableReason(errorCode) ? (
              <Link
                className="font-medium text-foreground underline underline-offset-2 hover:opacity-80"
                to={
                  errorCode === "runtime_rate_limited"
                    ? `/t/${encodeURIComponent(tenantId)}/settings/system-models`
                    : `/t/${encodeURIComponent(tenantId)}/settings/computers`
                }
              >
                {t(
                  errorCode === "runtime_rate_limited"
                    ? m.openSystemModelsSettings
                    : m.openComputerSettings,
                )}
              </Link>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/70 px-2.5 py-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <strong className="font-medium text-foreground">
                {t(m.diagModelEngineLabel)}
              </strong>
              <span className="text-foreground">
                {wikiModelSummary ?? t(m.diagNone)}
              </span>
              {wikiModelSourceLabel ? (
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {wikiModelSourceLabel}
                </span>
              ) : null}
            </div>
            <Link
              className="font-medium text-foreground underline underline-offset-2 hover:opacity-80"
              to={`/t/${encodeURIComponent(tenantId)}/settings/system-models`}
            >
              {t(m.diagConfigureModel)}
            </Link>
          </div>

          {sources ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {(
                [
                  [m.diagMetricUsable, sources.usable_count],
                  [m.diagMetricPublished, sources.published_count],
                  [m.diagMetricPending, sources.pending_count],
                  [m.diagMetricDeferred, sources.deferred_count],
                  [m.diagMetricExcluded, sources.excluded_count],
                ] as const
              ).map(([labelMsg, value]) => (
                <div
                  className="rounded-lg border border-border/60 bg-background/70 px-2.5 py-1.5"
                  key={labelMsg.id}
                >
                  <div className="text-[11px] text-muted-foreground">
                    {t(labelMsg)}
                  </div>
                  <div className="text-sm font-semibold text-foreground tabular-nums">
                    {value}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {collections ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums">
              <span className="font-medium text-foreground">
                {t(m.diagCollectionsLabel)}
              </span>
              <span>
                {t(m.projects)}: {collections.projects}
              </span>
              <span>
                {t(m.topics)}: {collections.topics}
              </span>
              <span>
                {t(m.people)}: {collections.contacts}
              </span>
              <span>
                {t(m.companies)}: {collections.clients}
              </span>
              <span>
                {t(m.adrs)}: {collections.adrs ?? 0}
              </span>
              <span>
                {t(m.runbooks)}: {collections.runbooks ?? 0}
              </span>
              <span>
                {t(m.ideas)}: {collections.ideas ?? 0}
              </span>
              <span>
                {t(m.diagSessionsLabel)}: {collections.sessions}
              </span>
            </div>
          ) : null}

          {sources && sources.deferred_samples.length > 0 ? (
            <div className="space-y-1.5">
              <h3 className="text-xs font-medium text-foreground">
                {t(m.diagPendingListTitle, {
                  shown: sources.deferred_samples.length,
                  total: Math.max(
                    sources.pending_count,
                    sources.deferred_count,
                    sources.deferred_samples.length,
                  ),
                })}
              </h3>
              <ul className="space-y-1">
                {sources.deferred_samples.map((sample) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/70 px-2.5 py-1.5"
                    key={`${sample.source_kind}:${sample.source_id}`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="truncate font-medium text-foreground">
                        {sample.title}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {sample.source_kind === "session"
                          ? t(m.diagSourceKindSession)
                          : t(m.diagSourceKindDocument)}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {sample.status === "unsettled"
                          ? t(m.diagSourceStatusUnsettled, {
                              tries: sample.tries,
                            })
                          : t(m.diagSourceStatusPending)}
                      </span>
                    </div>
                    {sample.source_kind === "document" ? (
                      <button
                        aria-label={t(m.diagRefreshSourceAria, {
                          title: sample.title,
                        })}
                        className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-app-hover disabled:cursor-not-allowed disabled:opacity-50"
                        disabled={refreshing || request.isPending}
                        onClick={() => triggerDocumentRefresh(sample.source_id)}
                        type="button"
                      >
                        <Icon icon={RefreshIcon} size={11} />
                        {t(m.diagRefreshSource)}
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {sources && sources.excluded_samples.length > 0 ? (
            <div className="space-y-1.5">
              <h3 className="text-xs font-medium text-foreground">
                {t(m.diagExcludedListTitle, {
                  shown: sources.excluded_samples.length,
                  total: Math.max(
                    sources.excluded_count,
                    sources.excluded_samples.length,
                  ),
                })}
              </h3>
              <ul className="space-y-1">
                {sources.excluded_samples.map((sample) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/70 px-2.5 py-1.5"
                    key={sample.document_id}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="truncate font-medium text-foreground">
                        {sample.title}
                      </span>
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {sample.source === "my_pages"
                          ? t(m.diagOriginMyPages)
                          : sample.source}
                      </span>
                    </div>
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {Object.hasOwn(rejectionReasonMessages, sample.reason)
                        ? t(rejectionReasonMessages[sample.reason])
                        : sample.reason}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {sources &&
          sources.deferred_samples.length === 0 &&
          sources.excluded_samples.length === 0 &&
          !hasFailure ? (
            <p className="text-xs text-muted-foreground">
              {t(m.diagAllSourcesClean)}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
