import {
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useT } from "@/i18n/use-translation";

import {
  createPrivacyRouterClient,
  type DecisionChoice,
  type GlossaryEntry,
  type HybridTaskKind,
  type PrivacyClassifierEngine,
  type PrivacyHybridEscalationPolicy,
  type PrivacyPolicyMode,
  type PrivacyRouterClient,
  type TaskRoutingPolicyPatch,
} from "./api";
import { HybridRoutingMatrix } from "./hybrid-routing-matrix";
import { PrivacyClassifierCompareLab } from "./privacy-classifier-compare-lab";
import { privacyRouterStrings as m } from "./privacy-router.messages";
import { PrivacyAirlockSettingsPanel } from "./privacy-shield-popover";
import {
  useComparePrivacyClassifiersMutation,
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
  /** Optional typed client override for embedded hosts or unit tests. */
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
  const [searchParams, setSearchParams] = useSearchParams();
  const [activeTab, setActiveTab] = useState<PrivacyRouterTab>("routing");
  const [focusAirlockTick, setFocusAirlockTick] = useState(0);
  const airlockPanelRef = useRef<HTMLDivElement>(null);
  const [pendingTaskKind, setPendingTaskKind] = useState<HybridTaskKind | null>(
    null,
  );
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [decisionNotice, setDecisionNotice] = useState<string | null>(null);

  useEffect(() => {
    if (focusAirlockTick === 0 || activeTab !== "privacy") return;
    airlockPanelRef.current?.focus();
  }, [activeTab, focusAirlockTick]);

  function handleOpenAirlockTab() {
    setActiveTab("privacy");
    setFocusAirlockTick((tick) => tick + 1);
  }

  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  const activeComputer = useActiveComputer({
    tenantIdOverride: tenantIdProp,
    computerIdOverride: computerIdProp,
    queryComputerId,
    onSelectQueryComputer: (nextId) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set("computer", nextId);
          return next;
        },
        { replace: true },
      );
    },
  });

  const tenantId = activeComputer.tenantId ?? "default";
  // Never fall back to a fabricated `"local"` computer ID against TeamHub.
  // An injected test client without an explicit computer ID still uses a
  // synthetic cache scope so standalone tests can exercise the page.
  const computerId =
    activeComputer.computerId ?? (clientOverride ? "injected" : undefined);
  const queryComputerScope = computerId ?? "";

  const client = useMemo(
    () =>
      clientOverride ??
      createPrivacyRouterClient({
        tenantId,
        computerId: queryComputerScope,
        baseUrl,
      }),
    [baseUrl, clientOverride, queryComputerScope, tenantId],
  );

  const overviewQuery = usePrivacyRouterOverview(
    client,
    tenantId,
    queryComputerScope,
    Boolean(computerId),
  );
  const updatePolicy = useUpdatePrivacyPolicyMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const updateGlossary = useUpdateGlossaryMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const purgeSession = usePurgePrivacySessionMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const submitDecision = useSubmitAirlockDecisionMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const updateRouting = useUpdateRoutingPolicyMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const setReferenceModel = useSetReferenceModelMutation(
    client,
    tenantId,
    queryComputerScope,
  );
  const compareClassifiers = useComparePrivacyClassifiersMutation(
    client,
    tenantId,
    queryComputerScope,
  );

  const overview = overviewQuery.data;
  const pendingDecisions = Array.isArray(overview?.pending_decisions)
    ? overview.pending_decisions
    : [];
  const pendingDecisionCount = pendingDecisions.length;
  const policyMode = overview?.policy?.mode;
  const totalMasked = overview?.session_audit?.total_masked ?? 0;
  const pricingModels = Array.isArray(overview?.pricing_models)
    ? overview.pricing_models
    : [];
  const glossaryEntries = Array.isArray(overview?.glossary)
    ? overview.glossary
    : [];
  const tabs: readonly SegmentedTab<PrivacyRouterTab>[] = [
    { id: "routing", label: t(m.tabRouting) },
    {
      id: "privacy",
      label:
        pendingDecisionCount > 0
          ? t(m.tabPrivacyPending, { count: pendingDecisionCount })
          : t(m.tabPrivacy),
    },
  ];

  const routeTenantId = useParams().tenantId;
  const resolvedTenantId = activeComputer.tenantId || routeTenantId;
  const computersHref = resolvedTenantId
    ? `/t/${encodeURIComponent(resolvedTenantId)}/settings/computers`
    : "/";

  function reportMutationError(error: unknown) {
    setMutationError(errorMessage(error));
  }

  function handlePolicyModeChange(mode: PrivacyPolicyMode) {
    setMutationError(null);
    updatePolicy.mutate({ mode }, { onError: reportMutationError });
  }

  function handlePurgeSession(sessionId: string) {
    setMutationError(null);
    purgeSession.mutate(sessionId, { onError: reportMutationError });
  }

  function handleSubmitDecision(decisionId: string, choice: DecisionChoice) {
    setMutationError(null);
    setDecisionNotice(null);
    submitDecision.mutate(
      { decisionId, choice },
      {
        onError: reportMutationError,
        onSuccess: () => setDecisionNotice(t(m.decisionRecordedNotice)),
      },
    );
  }

  function handleUpdateGlossary(entries: readonly GlossaryEntry[]) {
    setMutationError(null);
    updateGlossary.mutate(entries, { onError: reportMutationError });
  }

  function handleUpdateRouting(
    taskKind: HybridTaskKind,
    patch: TaskRoutingPolicyPatch,
  ) {
    setMutationError(null);
    setPendingTaskKind(taskKind);
    updateRouting.mutate(
      { taskKind, patch },
      {
        onError: reportMutationError,
        onSettled: () => setPendingTaskKind(null),
      },
    );
  }

  function handleSelectReferenceModel(modelId: string) {
    setMutationError(null);
    setReferenceModel.mutate(modelId, { onError: reportMutationError });
  }

  function handleSelectClassifierEngine(engine: PrivacyClassifierEngine) {
    setMutationError(null);
    updatePolicy.mutate(
      {
        classifier_engine: engine,
        local_classifier_enabled: engine !== "l1_only",
      },
      { onError: reportMutationError },
    );
  }

  function handleRunCompare(text: string) {
    compareClassifiers.mutate(text);
  }

  function handleUpdateHybridEscalation(next: PrivacyHybridEscalationPolicy) {
    setMutationError(null);
    updatePolicy.mutate(
      { hybrid_escalation: next },
      { onError: reportMutationError },
    );
  }

  return (
    <div
      className="mx-auto flex min-h-0 w-full max-w-5xl flex-col gap-6 pb-6"
      data-privacy-router-page="true"
    >
      <header className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl text-foreground">{t(m.pageTitle)}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {t(m.pageDescription)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeComputer.pickerOptions.length > 0 && computerId ? (
            <ComputerPicker
              onSelect={(nextId) => {
                setMutationError(null);
                setDecisionNotice(null);
                activeComputer.selectComputer(nextId);
              }}
              options={activeComputer.pickerOptions}
              value={computerId}
            />
          ) : null}

          {overview ? (
            <button
              aria-label={t(m.openAirlockTabAria)}
              className="inline-flex min-h-11 cursor-pointer items-center rounded-full transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 [&>.town-badge]:h-9 [&>.town-badge]:rounded-full [&>.town-badge]:px-3 sm:[&>.town-badge]:h-7"
              data-privacy-status-shortcut="true"
              onClick={handleOpenAirlockTab}
              type="button"
            >
              <StatusPill
                tone={
                  pendingDecisionCount > 0 || policyMode === "off"
                    ? "danger"
                    : policyMode === "permissive"
                      ? "warning"
                      : "success"
                }
              >
                <Icon
                  icon={
                    pendingDecisionCount > 0 || policyMode === "off"
                      ? ShieldAlertIcon
                      : ShieldCheckIcon
                  }
                  size={13}
                />
                <span>{t(m.shieldBadgeLabel)}</span>
                <span className="font-mono tabular-nums">
                  {pendingDecisionCount > 0
                    ? t(m.shieldPendingCount, {
                        count: pendingDecisionCount,
                      })
                    : totalMasked > 0
                      ? t(m.shieldActiveCount, {
                          count: totalMasked,
                        })
                      : t(m.shieldClean)}
                </span>
              </StatusPill>
            </button>
          ) : null}

          <Button
            disabled={!computerId}
            loading={overviewQuery.isFetching}
            onClick={() => {
              setMutationError(null);
              setDecisionNotice(null);
              void overviewQuery.refetch();
            }}
            size="compact"
            tone="secondary"
          >
            {overviewQuery.isFetching ? null : (
              <Icon icon={RefreshIcon} size={14} />
            )}
            {t(m.refreshAction)}
          </Button>
        </div>
      </header>

      {policyMode === "off" ? (
        <FormFeedback tone="danger">
          <span
            className="flex flex-wrap items-center gap-x-3 gap-y-2"
            data-privacy-off-banner="true"
          >
            <span>{t(m.policyOffBanner)}</span>
            <Button
              loading={updatePolicy.isPending}
              onClick={() => handlePolicyModeChange("standard")}
              size="compact"
              tone="secondary"
            >
              {t(m.restoreStandardProtection)}
            </Button>
          </span>
        </FormFeedback>
      ) : null}

      {mutationError ? (
        <FormFeedback tone="danger">{mutationError}</FormFeedback>
      ) : null}

      {activeComputer.isLoading || (computerId && overviewQuery.isLoading) ? (
        <div
          aria-busy="true"
          aria-label={t(m.loading)}
          className="flex flex-col gap-4"
          data-privacy-router-loading="true"
          role="status"
        >
          <span className="sr-only">{t(m.loading)}…</span>
          <Skeleton className="h-52 w-full rounded-2xl" />
          <Skeleton className="h-72 w-full rounded-2xl" />
        </div>
      ) : activeComputer.isError && !computerId ? (
        <div className="flex flex-col gap-3">
          <FormFeedback tone="danger">
            {errorMessage(activeComputer.error) || t(m.computersLoadError)}
          </FormFeedback>
          <div>
            <Button
              onClick={activeComputer.refetch}
              size="compact"
              tone="secondary"
            >
              {t(m.retryAction)}
            </Button>
          </div>
        </div>
      ) : !computerId ? (
        <section
          className="rounded-xl border border-border bg-card p-6 text-center"
          data-privacy-router-no-computer="true"
        >
          <h2 className="text-base font-medium text-foreground">
            {t(m.noComputerTitle)}
          </h2>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-muted-foreground">
            {t(m.noComputerDescription)}
          </p>
          <div className="mt-4">
            <Link
              className={buttonClassName({
                size: "compact",
                tone: "secondary",
              })}
              to={computersHref}
            >
              {t(m.openComputersAction)}
            </Link>
          </div>
        </section>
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
            onSelectReferenceModel={handleSelectReferenceModel}
            pricingModels={pricingModels}
            snapshot={overview.savings}
          />

          <div className="flex flex-col gap-4">
            <SegmentedTabs
              className="flex-wrap"
              items={tabs}
              label={t(m.pageTitle)}
              onChange={setActiveTab}
              value={activeTab}
            />

            <div role="tabpanel">
              {activeTab === "routing" ? (
                <HybridRoutingMatrix
                  onUpdatePolicy={handleUpdateRouting}
                  pendingTaskKind={pendingTaskKind}
                  policies={overview.routing_policies}
                />
              ) : (
                <div
                  className="flex flex-col gap-5 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  ref={airlockPanelRef}
                  tabIndex={-1}
                >
                  <PrivacyAirlockSettingsPanel
                    decisionNotice={decisionNotice}
                    glossary={glossaryEntries}
                    isPurging={purgeSession.isPending}
                    isSubmittingDecision={submitDecision.isPending}
                    isUpdatingGlossary={updateGlossary.isPending}
                    isUpdatingPolicy={updatePolicy.isPending}
                    onPolicyModeChange={handlePolicyModeChange}
                    onPurgeSession={handlePurgeSession}
                    onSubmitDecision={handleSubmitDecision}
                    onUpdateGlossary={handleUpdateGlossary}
                    pendingDecisions={pendingDecisions}
                    policy={overview.policy}
                    sessionAudit={overview.session_audit}
                  />
                  <PrivacyClassifierCompareLab
                    classifierStatus={overview.classifier_status}
                    compareError={
                      compareClassifiers.isError
                        ? errorMessage(compareClassifiers.error)
                        : null
                    }
                    compareResult={compareClassifiers.data ?? null}
                    isComparing={compareClassifiers.isPending}
                    isUpdatingPolicy={updatePolicy.isPending}
                    onRunCompare={handleRunCompare}
                    onSelectEngine={handleSelectClassifierEngine}
                    onUpdateHybridEscalation={handleUpdateHybridEscalation}
                    policy={overview.policy}
                  />
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
