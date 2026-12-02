import { RefreshIcon } from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { useT } from "@/i18n/use-translation";

import {
  createPrivacyRouterClient,
  type HybridTaskKind,
  type PrivacyRouterClient,
} from "./api";
import { HybridRoutingMatrix } from "./hybrid-routing-matrix";
import { privacyRouterStrings as m } from "./privacy-router.messages";
import {
  PrivacyAirlockSettingsPanel,
  PrivacyShieldPopover,
} from "./privacy-shield-popover";
import {
  usePrivacyRouterOverview,
  usePurgePrivacySessionMutation,
  useSetReferenceModelMutation,
  useSubmitAirlockDecisionMutation,
  useUpdateGlossaryMutation,
  useUpdatePrivacyPolicyMutation,
  useUpdateRoutingPolicyMutation,
} from "./queries";
import { SavingsCockpitCard } from "./savings-cockpit-card";

type PrivacyRouterTab = "routing" | "privacy";

export interface PrivacyRouterPageProps {
  readonly tenantId?: string;
  readonly computerId?: string;
  readonly baseUrl?: string;
  /** Optional typed client override for Wave-2 wiring or unit tests. */
  readonly client?: PrivacyRouterClient;
}

/**
 * Lazy-loadable Settings page uniting the Local Model Savings cockpit,
 * interactive Privacy Shield audit popover, 3-tier Airlock controls, and
 * task-granularity Local/Cloud Hybrid Routing matrix.
 */
export function PrivacyRouterPage({
  baseUrl,
  client: clientOverride,
  computerId: computerIdProp,
  tenantId: tenantIdProp,
}: PrivacyRouterPageProps = {}) {
  const t = useT();
  const params = useParams();
  const [searchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState<PrivacyRouterTab>("routing");
  const [pendingTaskKind, setPendingTaskKind] = useState<HybridTaskKind | null>(
    null,
  );

  const tenantId = tenantIdProp ?? params.tenantId ?? "default";
  const computerId = computerIdProp ?? searchParams.get("computer") ?? "local";

  const client = useMemo(
    () =>
      clientOverride ??
      createPrivacyRouterClient({
        tenantId,
        computerId,
        baseUrl,
      }),
    [baseUrl, clientOverride, computerId, tenantId],
  );

  const overviewQuery = usePrivacyRouterOverview(client, tenantId, computerId);
  const updatePolicy = useUpdatePrivacyPolicyMutation(
    client,
    tenantId,
    computerId,
  );
  const updateGlossary = useUpdateGlossaryMutation(
    client,
    tenantId,
    computerId,
  );
  const purgeSession = usePurgePrivacySessionMutation(
    client,
    tenantId,
    computerId,
  );
  const submitDecision = useSubmitAirlockDecisionMutation(
    client,
    tenantId,
    computerId,
  );
  const updateRouting = useUpdateRoutingPolicyMutation(
    client,
    tenantId,
    computerId,
  );
  const setReferenceModel = useSetReferenceModelMutation(
    client,
    tenantId,
    computerId,
  );

  const tabs: readonly SegmentedTab<PrivacyRouterTab>[] = [
    { id: "routing", label: t(m.tabRouting) },
    { id: "privacy", label: t(m.tabPrivacy) },
  ];

  const overview = overviewQuery.data;

  return (
    <div
      className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6"
      data-privacy-router-page="true"
    >
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold text-app-ink">
            {t(m.pageTitle)}
          </h1>
          <p className="mt-1 text-sm text-app-muted">{t(m.pageDescription)}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {overview ? (
            <PrivacyShieldPopover
              glossary={overview.glossary}
              isPurging={purgeSession.isPending}
              isSubmittingDecision={submitDecision.isPending}
              isUpdatingGlossary={updateGlossary.isPending}
              isUpdatingPolicy={updatePolicy.isPending}
              onPolicyModeChange={(mode) => updatePolicy.mutate({ mode })}
              onPurgeSession={(sessionId) => purgeSession.mutate(sessionId)}
              onSubmitDecision={(decisionId, choice) =>
                submitDecision.mutate({ decisionId, choice })
              }
              onUpdateGlossary={(entries) => updateGlossary.mutate(entries)}
              pendingDecisions={overview.pending_decisions}
              policy={overview.policy}
              sessionAudit={overview.session_audit}
            />
          ) : null}

          <Button
            loading={overviewQuery.isFetching}
            onClick={() => void overviewQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={14} />
            {t(m.refreshAction)}
          </Button>
        </div>
      </header>

      {overviewQuery.isLoading ? (
        <div className="flex flex-col gap-4" data-privacy-router-loading="true">
          <Skeleton className="h-52 w-full rounded-2xl" />
          <Skeleton className="h-72 w-full rounded-2xl" />
        </div>
      ) : overviewQuery.isError || !overview ? (
        <div className="flex flex-col gap-3">
          <FormFeedback tone="danger">
            {overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : t(m.loadErrorTitle)}
          </FormFeedback>
          <div>
            <Button
              onClick={() => void overviewQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              {t(m.retryAction)}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <SavingsCockpitCard
            isUpdatingReferenceModel={setReferenceModel.isPending}
            onSelectReferenceModel={(modelId) =>
              setReferenceModel.mutate(modelId)
            }
            pricingModels={overview.pricing_models}
            snapshot={overview.savings}
          />

          <div className="flex flex-col gap-4">
            <SegmentedTabs
              items={tabs}
              label={t(m.pageTitle)}
              onChange={setActiveTab}
              value={activeTab}
            />

            {activeTab === "routing" ? (
              <HybridRoutingMatrix
                onUpdatePolicy={(taskKind, patch) => {
                  setPendingTaskKind(taskKind);
                  updateRouting.mutate(
                    { taskKind, patch },
                    { onSettled: () => setPendingTaskKind(null) },
                  );
                }}
                pendingTaskKind={pendingTaskKind}
                policies={overview.routing_policies}
              />
            ) : (
              <PrivacyAirlockSettingsPanel
                glossary={overview.glossary}
                isPurging={purgeSession.isPending}
                isSubmittingDecision={submitDecision.isPending}
                isUpdatingGlossary={updateGlossary.isPending}
                isUpdatingPolicy={updatePolicy.isPending}
                onPolicyModeChange={(mode) => updatePolicy.mutate({ mode })}
                onPurgeSession={(sessionId) => purgeSession.mutate(sessionId)}
                onSubmitDecision={(decisionId, choice) =>
                  submitDecision.mutate({ decisionId, choice })
                }
                onUpdateGlossary={(entries) => updateGlossary.mutate(entries)}
                pendingDecisions={overview.pending_decisions}
                policy={overview.policy}
                sessionAudit={overview.session_audit}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
