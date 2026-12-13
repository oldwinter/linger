import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  ModelPricingRate,
  PrivacyRouterOverview,
  SavingsCockpitSnapshot,
} from "@/features/privacy-router/api";
import { privacyRouterOverviewQueryKey } from "@/features/privacy-router/queries";
import { SavingsCockpitCard } from "@/features/privacy-router/savings-cockpit-card";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { systemModelsMessages as m } from "./system-models.messages";

export interface BackgroundSavingsSectionProps {
  readonly computerId: string | undefined;
  readonly online: boolean;
  readonly tenantId: string;
}

/**
 * Surfaces live SavingsLedger impact telemetry on Background Models using the
 * shared privacy-router overview query and reference-model selector.
 */
export function BackgroundSavingsSection({
  computerId,
  online,
  tenantId,
}: BackgroundSavingsSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const activeComputerId = computerId ?? "";
  const queryEnabled = Boolean(tenantId && activeComputerId && online);

  const overviewQuery = useQuery({
    enabled: queryEnabled,
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
          {
            params: { path: { computerId: activeComputerId, tenantId } },
            signal,
          },
        ),
      ),
    queryKey: privacyRouterOverviewQueryKey(tenantId, activeComputerId),
    refetchOnWindowFocus: false,
    retry: false,
  });

  const setReferenceModel = useMutation({
    mutationFn: (modelId: string) =>
      teamHubData(
        client.api.PUT(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/savings/reference-model",
          {
            body: { model_id: modelId },
            params: { path: { computerId: activeComputerId, tenantId } },
          },
        ),
      ),
    onSuccess: (updatedSavings) => {
      const key = privacyRouterOverviewQueryKey(tenantId, activeComputerId);
      const nextSavings = updatedSavings as unknown as SavingsCockpitSnapshot;
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) => {
        if (!current) return current;
        const incomingEmpty =
          nextSavings.total_local_calls === 0 &&
          nextSavings.total_cloud_calls === 0 &&
          nextSavings.total_saved_tokens === 0 &&
          nextSavings.month_saved_usd === 0;
        const existingHasData =
          current.savings.total_local_calls > 0 ||
          current.savings.total_cloud_calls > 0 ||
          current.savings.total_saved_tokens > 0 ||
          current.savings.month_saved_usd > 0;
        if (incomingEmpty && existingHasData) {
          return {
            ...current,
            savings: {
              ...current.savings,
              referenceModelId: nextSavings.referenceModelId,
            },
          };
        }
        return { ...current, savings: nextSavings };
      });
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });

  const privacyRouterUrl = activeComputerId
    ? `/t/${encodeURIComponent(tenantId)}/settings/privacy-router?computer=${encodeURIComponent(activeComputerId)}`
    : `/t/${encodeURIComponent(tenantId)}/settings/privacy-router`;
  const overview = overviewQuery.data as unknown as
    | PrivacyRouterOverview
    | undefined;
  const pricingModels: readonly ModelPricingRate[] = Array.isArray(
    overview?.pricing_models,
  )
    ? overview.pricing_models
    : [];

  return (
    <section
      aria-labelledby="system-models-savings-heading"
      className="flex flex-col gap-2"
      data-system-models-savings=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <h2
          className="text-xs font-medium text-muted-foreground"
          id="system-models-savings-heading"
        >
          {t(m.savingsHeading)}
        </h2>
        <Link
          className="inline-flex items-center gap-1 rounded px-1 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          to={privacyRouterUrl}
        >
          <span>{t(m.savingsOpenPrivacyAirlock)}</span>
          <Icon icon={ArrowUpRight01Icon} size={12} />
        </Link>
      </div>

      {!online || !activeComputerId ? (
        <div className="rounded-2xl bg-muted/30 px-4 py-3 text-xs text-muted-foreground shadow-outline">
          {t(m.savingsOfflineHint)}
        </div>
      ) : overviewQuery.isLoading ? (
        <Skeleton className="h-44 w-full rounded-2xl" />
      ) : overview?.savings ? (
        <SavingsCockpitCard
          isUpdatingReferenceModel={setReferenceModel.isPending}
          onSelectReferenceModel={(modelId) =>
            setReferenceModel.mutate(modelId)
          }
          pricingModels={pricingModels}
          snapshot={overview.savings}
        />
      ) : (
        <div className="rounded-2xl bg-muted/30 px-4 py-3 text-xs text-muted-foreground shadow-outline">
          {t(m.savingsUnavailableHint)}
        </div>
      )}
    </section>
  );
}
