import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  createInvalidPrivacyResponseError,
  isPlainObject,
  mergeUpdatedSavingsSnapshot,
  type ModelPricingRate,
  type PrivacyRouterOverview,
  type SavingsCockpitSnapshot,
} from "@/features/privacy-router/api";
import { privacyRouterOverviewQueryKey } from "@/features/privacy-router/queries";
import { SavingsCockpitCard } from "@/features/privacy-router/savings-cockpit-card";
import { buildPrivacyRouterScopeKey } from "@/features/privacy-router/scope-isolation";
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
  const scopeKey = buildPrivacyRouterScopeKey(tenantId, activeComputerId);
  const referenceModelInFlightScopesRef = useRef<Set<string> | null>(null);
  const mountedRef = useRef(true);
  const [inFlightByScope, setInFlightByScope] = useState<
    Record<string, boolean>
  >({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function getInFlightScopes(): Set<string> {
    if (referenceModelInFlightScopesRef.current === null) {
      referenceModelInFlightScopesRef.current = new Set<string>();
    }
    return referenceModelInFlightScopesRef.current;
  }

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
    mutationFn: async (input: {
      readonly computerId: string;
      readonly modelId: string;
      readonly tenantId: string;
    }) => {
      const updatedSavings = await teamHubData(
        client.api.PUT(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/savings/reference-model",
          {
            body: { model_id: input.modelId },
            params: {
              path: {
                computerId: input.computerId,
                tenantId: input.tenantId,
              },
            },
          },
        ),
      );
      if (!isPlainObject(updatedSavings)) {
        throw createInvalidPrivacyResponseError(502);
      }
      const key = privacyRouterOverviewQueryKey(
        input.tenantId,
        input.computerId,
      );
      const nextSavings = updatedSavings as unknown as SavingsCockpitSnapshot;
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current ? mergeUpdatedSavingsSnapshot(current, nextSavings) : current,
      );
      void queryClient.invalidateQueries({ queryKey: key });
      return nextSavings;
    },
  });

  function handleSelectReferenceModel(modelId: string) {
    if (!tenantId || !activeComputerId) return;
    const targetScopeKey = scopeKey;
    const targetTenantId = tenantId;
    const targetComputerId = activeComputerId;
    const inFlightScopes = getInFlightScopes();
    if (inFlightScopes.has(targetScopeKey)) return;
    inFlightScopes.add(targetScopeKey);
    if (mountedRef.current) {
      setInFlightByScope((prev) => ({ ...prev, [targetScopeKey]: true }));
    }
    void (async () => {
      try {
        await setReferenceModel.mutateAsync({
          computerId: targetComputerId,
          modelId,
          tenantId: targetTenantId,
        });
      } catch {
        // Error is surfaced through React Query state without uncaught rejections.
      } finally {
        inFlightScopes.delete(targetScopeKey);
        if (mountedRef.current) {
          setInFlightByScope((prev) => {
            if (!(targetScopeKey in prev)) return prev;
            const { [targetScopeKey]: _cleared, ...rest } = prev;
            return rest;
          });
        }
      }
    })();
  }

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
  const isUpdatingReferenceModel = Boolean(inFlightByScope[scopeKey]);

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
          isUpdatingReferenceModel={isUpdatingReferenceModel}
          onSelectReferenceModel={handleSelectReferenceModel}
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
