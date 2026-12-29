import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  isPulseAuthValidForEpoch,
  useDreamCurationStatus,
  usePulseAuthStatus,
} from "@/features/personal-pulse/queries";
import { personalPulseV2Messages as v2m } from "@/features/personal-pulse/v2-lingerx/personal-pulse-v2.messages";
import { formatMorningHour } from "@/features/personal-pulse/v2-lingerx/personal-pulse-v2-model";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { deriveDreamCurationSummary } from "./dream-curation-model";
import { knowledgeDreamClarityMessages as m } from "./knowledge-dream-clarity.messages";

export interface DreamCurationCardProps {
  readonly tenantId: string;
}

function formatSnapshotTimestamp(iso: string | null, locale: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return "";
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

/**
 * Calm, read-only transparency card surfacing nightly memory curation rules,
 * queued clues, nightly synthesis schedule, and automated `nightly_dreaming`
 * recovery snapshots on the Wiki Home Page via `/dream-curation-status`.
 * Never calls `/personal-pulse/moments` and never uses `role="status"` so it
 * stays isolated from Wiki refresh live announcements.
 */
export function DreamCurationCard({ tenantId }: DreamCurationCardProps) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const simple = interfaceMode?.simple ?? false;
  const { language, t } = useTranslation();
  const locale = formatLocale(language);

  const authStatus = usePulseAuthStatus();
  const resolvedAccountId = authStatus.resolvedAccountId;
  const hasLivePrincipal =
    typeof resolvedAccountId === "string" &&
    resolvedAccountId.length > 0 &&
    !authStatus.isMismatched &&
    !authStatus.isSignedOut &&
    !authStatus.awaitingPostClearPrincipal;
  const enabled = Boolean(runtime && tenantId) && hasLivePrincipal;
  const statusQuery = useDreamCurationStatus(tenantId, { enabled });

  const snapshotsQuery = useQuery({
    enabled,
    placeholderData: undefined,
    queryFn: async ({ signal }) => {
      if (!runtime || !resolvedAccountId) {
        throw new Error("TeamHub runtime unavailable");
      }
      if (
        !isPulseAuthValidForEpoch(
          queryClient,
          runtime,
          authStatus.authEpoch,
          undefined,
          resolvedAccountId,
        )
      ) {
        throw new Error("Session changed");
      }
      const data = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/recovery/snapshots", {
          params: {
            path: { tenantId },
            query: {
              limit: 3,
              trigger: "nightly_dreaming",
            },
          },
          signal,
        }),
      );
      if (
        signal.aborted ||
        !isPulseAuthValidForEpoch(
          queryClient,
          runtime,
          authStatus.authEpoch,
          undefined,
          resolvedAccountId,
        )
      ) {
        throw new Error("Session changed");
      }
      return data;
    },
    queryKey: [
      "wiki-dream-clarity",
      "nightly-snapshots",
      tenantId,
      authStatus.authEpoch,
      resolvedAccountId ?? "",
    ],
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });

  const summary = deriveDreamCurationSummary({
    curationStatus: statusQuery.data,
    curationStatusError: statusQuery.error,
    curationStatusPending: statusQuery.isPending,
    runtimeAvailable: Boolean(runtime),
    snapshots: snapshotsQuery.data,
    snapshotsError: snapshotsQuery.error,
    snapshotsPending: snapshotsQuery.isPending,
  });

  if (summary.kind === "loading" || summary.kind === "unavailable") {
    return null;
  }

  const encodedTenant = encodeURIComponent(tenantId);
  const snapshotsHref = `/t/${encodedTenant}/settings/recovery?tab=snapshots&trigger=nightly_dreaming`;
  const rulesHref = `/t/${encodedTenant}/settings/my-rules`;
  const formattedSnapshotTime = formatSnapshotTimestamp(
    summary.latestSnapshotAt,
    locale,
  );
  const scheduleLabel =
    summary.autoNightlyEnabled === true && summary.localMorningHour !== null
      ? t(v2m.wikiDreamAutoNightlySchedule, {
          time: formatMorningHour(summary.localMorningHour),
        })
      : summary.autoNightlyEnabled === false
        ? t(v2m.wikiDreamAutoNightlyPaused)
        : "";
  const statusTone = summary.kind === "active" ? "online" : "idle";

  if (simple) {
    return (
      <section
        aria-label={t(m.cardAriaLabel)}
        className="mb-5 flex flex-col gap-2 rounded-2xl border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
        data-dream-state={summary.kind}
        data-testid="wiki-dream-curation-card"
      >
        <div className="flex min-w-0 items-start gap-2.5 sm:items-center">
          <CalmStatusDot
            className="mt-1.5 sm:mt-0"
            halo={summary.kind === "active"}
            size="xs"
            tone={statusTone}
          />
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium leading-5 text-foreground [overflow-wrap:anywhere]">
              {t(
                summary.kind === "active"
                  ? m.simpleRunningTitle
                  : m.simpleIdleTitle,
              )}
            </p>
            {scheduleLabel || formattedSnapshotTime ? (
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                {scheduleLabel ? <span>{scheduleLabel}</span> : null}
                {scheduleLabel && formattedSnapshotTime ? (
                  <span aria-hidden="true">·</span>
                ) : null}
                {formattedSnapshotTime ? (
                  <span>
                    {t(m.simpleLastSnapshot, { time: formattedSnapshotTime })}
                  </span>
                ) : null}
              </p>
            ) : null}
          </div>
        </div>
        <Link
          className="inline-flex shrink-0 items-center gap-1 self-start rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:self-center"
          to={snapshotsHref}
        >
          <span>{t(m.viewSnapshotsLink)}</span>
          <Icon className="shrink-0" icon={ArrowUpRight01Icon} size={12} />
        </Link>
      </section>
    );
  }

  return (
    <section
      aria-label={t(m.cardAriaLabel)}
      className="mb-5 flex flex-col gap-2 rounded-2xl border border-border bg-card px-4 py-3"
      data-dream-state={summary.kind}
      data-testid="wiki-dream-curation-card"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <CalmStatusDot
            halo={summary.kind === "active"}
            size="xs"
            tone={statusTone}
          />
          <h2 className="min-w-0 truncate text-xs font-semibold text-foreground">
            {t(m.expertHeading)}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <Link
            className="inline-flex shrink-0 items-center gap-1 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={snapshotsHref}
          >
            <span>{t(m.viewSnapshotsLink)}</span>
            <Icon className="shrink-0" icon={ArrowUpRight01Icon} size={12} />
          </Link>
          <Link
            className="inline-flex shrink-0 items-center gap-1 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            to={rulesHref}
          >
            <span>{t(m.manageRulesLink)}</span>
            <Icon className="shrink-0" icon={ArrowUpRight01Icon} size={12} />
          </Link>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
        {summary.editionAvailable ? (
          <>
            <span>
              {t(m.expertActiveRules, { count: summary.activeRuleCount })}
            </span>
            {summary.shadowRuleCount > 0 ? (
              <span>
                {t(m.expertShadowRules, { count: summary.shadowRuleCount })}
              </span>
            ) : null}
            <span>{t(m.expertCluesCount, { count: summary.cluesCount })}</span>
            {scheduleLabel ? <span>{scheduleLabel}</span> : null}
          </>
        ) : null}
        {summary.snapshotsUnavailable ? (
          <span>{t(m.expertSnapshotUnavailable)}</span>
        ) : summary.snapshotsAvailable ? (
          formattedSnapshotTime ? (
            <span>
              {t(m.expertLastSnapshot, {
                assets: summary.latestSnapshotAssetCount ?? 0,
                time: formattedSnapshotTime,
              })}
            </span>
          ) : (
            <span>{t(m.expertNoSnapshotYet)}</span>
          )
        ) : null}
      </div>

      {summary.latestSnapshotNote ? (
        <p className="min-w-0 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {summary.latestSnapshotNote}
        </p>
      ) : null}
    </section>
  );
}
