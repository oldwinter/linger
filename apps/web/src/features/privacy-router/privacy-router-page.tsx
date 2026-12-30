import {
  ArrowUpRight01Icon,
  InformationCircleIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import {
  enterpriseSecurityPolicyQueryOptions,
  extractEffectivePrivacyPolicyLock,
  isPrivacyModeAllowedByOrgFloor,
} from "@/features/enterprise/enterprise-discovery";
import { enterpriseMessages } from "@/features/enterprise/enterprise.messages";
import { EnterprisePolicyLockCard } from "@/features/enterprise/enterprise-policy-lock-card";
import { LocalCredentialVaultSection } from "@/features/credential-vault/local-credential-vault-section";
import { ComputerPicker } from "@/features/local-models/computer-picker";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";

import { AirlockDryRunTester } from "./airlock-dry-run-tester";
import { AutoreviewConsoleSection } from "@/features/autoreview/autoreview-console-section";
import { OutboundBreakerAlertHost } from "@/features/autoreview/outbound-breaker-alert-host";
import {
  autoreviewOverviewQueryKey,
  getAutoreviewSourceId,
} from "@/features/autoreview/queries";
import {
  createPrivacyRouterClient,
  type DecisionChoice,
  type GlossaryEntry,
  type PrivacyPolicyMode,
  type PrivacyRouterClient,
} from "./api";
import {
  privacyPausedBadgeStrings,
  privacyRouterStrings as m,
} from "./privacy-router.messages";
import { PrivacyAirlockSettingsPanel } from "./privacy-shield-popover";
import {
  useComparePrivacyClassifiersMutation,
  usePrivacyRouterOverview,
  usePurgePrivacySessionMutation,
  useSetReferenceModelMutation,
  useSubmitAirlockDecisionMutation,
  useUpdateGlossaryMutation,
  useUpdatePrivacyPolicyMutation,
} from "./queries";
import { SavingsCockpitCard } from "./savings-cockpit-card";

export interface PrivacyRouterPageProps {
  readonly tenantId?: string;
  readonly computerId?: string;
  readonly baseUrl?: string;
  /** Optional typed client override for embedded hosts or unit tests. */
  readonly client?: PrivacyRouterClient;
}

/**
 * Lazy-loadable Settings page for Privacy Airlock (reversibly masking secrets
 * and PII in volatile local RAM for proxied cloud runtimes), 1-click live
 * dry-run redaction testing, and Local Model Savings tracking.
 */
export function PrivacyRouterPage({
  baseUrl,
  client: clientOverride,
  computerId: computerIdProp,
  tenantId: tenantIdProp,
}: PrivacyRouterPageProps = {}) {
  const t = useT();
  const queryClient = useQueryClient();
  const interfaceMode = useInterfaceMode();
  const isEveryday = Boolean(interfaceMode?.simple);
  const [searchParams, setSearchParams] = useSearchParams();
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [decisionNotice, setDecisionNotice] = useState<string | null>(null);
  const submittingDecisionIdsRef = useRef<Set<string>>(new Set());
  const dryRunPendingRef = useRef(false);
  const policyInFlightRef = useRef(false);
  const glossaryInFlightRef = useRef(false);
  const purgeInFlightRef = useRef(false);

  const queryComputerId = searchParams.get("computer")?.trim() || undefined;
  const highlightVault = searchParams.get("section") === "vault";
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
  const realComputerId = activeComputer.computerId;
  const computerId =
    realComputerId ?? (clientOverride ? "injected" : undefined);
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
    ? overview.pending_decisions.filter((decision) =>
        Boolean(decision && typeof decision.decision_id === "string"),
      )
    : [];
  const pendingDecisionCount = pendingDecisions.length;
  const policyMode = overview?.policy?.mode;
  const totalMasked = overview?.session_audit?.total_masked ?? 0;
  const pricingModels = Array.isArray(overview?.pricing_models)
    ? overview.pricing_models
    : [];
  const glossaryEntries = Array.isArray(overview?.glossary)
    ? overview.glossary.filter((entry) =>
        Boolean(entry && typeof entry.term === "string"),
      )
    : [];

  const routeTenantId = useParams().tenantId;
  const resolvedTenantId = activeComputer.tenantId || routeTenantId;
  const teamHubRuntime = useOptionalTeamHubRuntime();
  const enterprisePolicyQuery = useQuery({
    ...(teamHubRuntime && resolvedTenantId
      ? enterpriseSecurityPolicyQueryOptions(
          teamHubRuntime.client,
          resolvedTenantId,
        )
      : {
          queryKey: ["enterprise", "disabled", "security-policy"] as const,
          queryFn: async () => null,
        }),
    enabled: Boolean(teamHubRuntime && resolvedTenantId),
    retry: false,
  });
  const enterpriseLock = useMemo(
    () => extractEffectivePrivacyPolicyLock(enterprisePolicyQuery.data),
    [enterprisePolicyQuery.data],
  );
  const computersHref = resolvedTenantId
    ? `/t/${encodeURIComponent(resolvedTenantId)}/settings/computers`
    : "/";
  const presetHref = resolvedTenantId
    ? `/t/${encodeURIComponent(resolvedTenantId)}/settings/system-models#token-saving-preset`
    : undefined;

  function reportMutationError(error: unknown) {
    setMutationError(errorMessage(error));
  }

  function handlePolicyModeChange(mode: PrivacyPolicyMode) {
    if (policyInFlightRef.current || updatePolicy.isPending) return;
    setMutationError(null);
    if (
      enterpriseLock?.active &&
      (enterpriseLock.privacyAirlockLocked ||
        !isPrivacyModeAllowedByOrgFloor(mode, enterpriseLock.minMode))
    ) {
      setMutationError(
        t(enterpriseMessages.privacyLockDowngradeBlocked, {
          floor: enterpriseLock.minMode,
        }),
      );
      return;
    }
    policyInFlightRef.current = true;
    updatePolicy.mutate(
      { mode },
      {
        onError: reportMutationError,
        onSettled: () => {
          policyInFlightRef.current = false;
        },
      },
    );
  }

  function handleLocalClassifierChange(enabled: boolean) {
    if (policyInFlightRef.current || updatePolicy.isPending) return;
    policyInFlightRef.current = true;
    setMutationError(null);
    updatePolicy.mutate(
      {
        local_classifier_enabled: enabled,
        classifier_engine: enabled ? "hot_llm" : "l1_only",
      },
      {
        onError: reportMutationError,
        onSettled: () => {
          policyInFlightRef.current = false;
        },
      },
    );
  }

  function handlePurgeSession(sessionId: string) {
    if (purgeInFlightRef.current || purgeSession.isPending) return;
    purgeInFlightRef.current = true;
    setMutationError(null);
    purgeSession.mutate(sessionId, {
      onError: reportMutationError,
      onSettled: () => {
        purgeInFlightRef.current = false;
      },
    });
  }

  function handleSubmitDecision(decisionId: string, choice: DecisionChoice) {
    if (submittingDecisionIdsRef.current.has(decisionId)) return;
    submittingDecisionIdsRef.current.add(decisionId);
    setMutationError(null);
    setDecisionNotice(null);
    submitDecision.mutate(
      { decisionId, choice },
      {
        onError: reportMutationError,
        onSettled: () => {
          submittingDecisionIdsRef.current.delete(decisionId);
        },
        onSuccess: () => setDecisionNotice(t(m.decisionRecordedNotice)),
      },
    );
  }

  async function handleUpdateGlossary(
    entries: readonly GlossaryEntry[],
  ): Promise<boolean> {
    if (glossaryInFlightRef.current || updateGlossary.isPending) return false;
    setMutationError(null);
    if (enterpriseLock?.active && enterpriseLock.orgGlossary.length > 0) {
      const lockedTerms = new Set(
        enterpriseLock.orgGlossary.map((entry) => entry.term.toLowerCase()),
      );
      const nextTerms = new Set(
        entries.map((entry) => entry.term.toLowerCase()),
      );
      const droppedLockedTerm = [...lockedTerms].some(
        (term) => !nextTerms.has(term),
      );
      if (droppedLockedTerm) {
        setMutationError(t(enterpriseMessages.privacyLockGlossaryLockedHint));
        return false;
      }
    }
    glossaryInFlightRef.current = true;
    try {
      await updateGlossary.mutateAsync(entries);
      return true;
    } catch (error) {
      reportMutationError(error);
      return false;
    } finally {
      glossaryInFlightRef.current = false;
    }
  }

  function handleSelectReferenceModel(modelId: string) {
    setMutationError(null);
    setReferenceModel.mutate(modelId, { onError: reportMutationError });
  }

  function handleRunDryRun(text: string) {
    if (dryRunPendingRef.current || compareClassifiers.isPending) return;
    dryRunPendingRef.current = true;
    compareClassifiers.mutate(text, {
      onSettled: () => {
        dryRunPendingRef.current = false;
      },
    });
  }

  return (
    <div
      className="mx-auto flex min-h-0 w-full max-w-5xl flex-col gap-4 pb-6 sm:gap-6"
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
                  : policyMode === "off"
                    ? t(privacyPausedBadgeStrings.shieldPaused)
                    : totalMasked > 0
                      ? t(m.shieldActiveCount, {
                          count: totalMasked,
                        })
                      : t(m.shieldClean)}
              </span>
            </StatusPill>
          ) : null}

          <Button
            disabled={!computerId}
            loading={overviewQuery.isFetching}
            onClick={() => {
              setMutationError(null);
              setDecisionNotice(null);
              void overviewQuery.refetch();
              if (teamHubRuntime && resolvedTenantId && realComputerId) {
                void queryClient.invalidateQueries({
                  exact: true,
                  queryKey: autoreviewOverviewQueryKey(
                    resolvedTenantId,
                    realComputerId,
                    getAutoreviewSourceId(teamHubRuntime.client),
                  ),
                });
              }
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

      {teamHubRuntime && resolvedTenantId && realComputerId ? (
        <OutboundBreakerAlertHost
          computerId={realComputerId}
          tenantId={resolvedTenantId}
        />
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
        <div className="flex flex-col gap-4 sm:gap-5">
          {isEveryday ? (
            <details
              className="rounded-2xl border border-border/80 bg-muted/30 px-4 py-3 text-xs text-app-muted"
              data-privacy-coverage-notice="true"
            >
              <summary className="flex cursor-pointer select-none items-center gap-2 font-medium text-app-ink">
                <Icon
                  className="shrink-0 text-app-ink"
                  icon={InformationCircleIcon}
                  size={15}
                />
                <span>{t(dm.privacyCoverageSummary)}</span>
              </summary>
              <div className="mt-2.5 flex min-w-0 flex-col gap-1 pl-6">
                <p className="leading-relaxed">
                  {t(m.coverageProtectedRuntimes)}
                </p>
                <p className="leading-relaxed text-muted-foreground">
                  {t(m.coverageDirectNote)}
                </p>
              </div>
            </details>
          ) : (
            <section
              aria-label={t(m.coverageHeading)}
              className="flex items-start gap-3 rounded-2xl border border-border/80 bg-muted/30 px-4 py-3.5 text-xs text-app-muted"
              data-privacy-coverage-notice="true"
            >
              <Icon
                className="mt-0.5 shrink-0 text-app-ink"
                icon={InformationCircleIcon}
                size={15}
              />
              <div className="flex min-w-0 flex-col gap-1">
                <p className="font-medium text-app-ink">
                  {t(m.coverageHeading)}
                </p>
                <p className="leading-relaxed">
                  {t(m.coverageProtectedRuntimes)}
                </p>
                <p className="leading-relaxed text-muted-foreground">
                  {t(m.coverageDirectNote)}
                </p>
              </div>
            </section>
          )}

          {enterpriseLock?.active ? (
            <EnterprisePolicyLockCard
              key={`enterprise-lock:${tenantId}:${computerId ?? ""}`}
              lock={enterpriseLock}
            />
          ) : null}

          <PrivacyAirlockSettingsPanel
            classifierStatus={
              isEveryday ? undefined : overview.classifier_status
            }
            decisionNotice={decisionNotice}
            enterpriseLock={enterpriseLock}
            glossary={glossaryEntries}
            isPurging={purgeSession.isPending}
            isSubmittingDecision={submitDecision.isPending}
            isUpdatingGlossary={updateGlossary.isPending}
            isUpdatingPolicy={
              updatePolicy.isPending ||
              Boolean(enterpriseLock?.privacyAirlockLocked)
            }
            key={`airlock-panel:${tenantId}:${computerId ?? ""}`}
            onLocalClassifierChange={
              isEveryday ? undefined : handleLocalClassifierChange
            }
            onPolicyModeChange={handlePolicyModeChange}
            onPurgeSession={handlePurgeSession}
            onSubmitDecision={handleSubmitDecision}
            onUpdateGlossary={handleUpdateGlossary}
            pendingDecisions={pendingDecisions}
            policy={overview.policy}
            sessionAudit={overview.session_audit}
          />

          {!isEveryday ? (
            <>
              <details
                className="rounded-2xl border border-border/75 bg-card/60 px-4 py-3 shadow-outline"
                data-testid="privacy-advanced-tools"
              >
                <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                  {t(dm.privacyAdvancedToolsSummary)}
                </summary>
                <div className="mt-4 flex flex-col gap-4">
                  <AirlockDryRunTester
                    classifierStatus={overview.classifier_status}
                    compareError={
                      compareClassifiers.isError
                        ? errorMessage(compareClassifiers.error)
                        : null
                    }
                    compareResult={compareClassifiers.data ?? null}
                    isComparing={compareClassifiers.isPending}
                    key={`dry-run:${tenantId}:${computerId ?? ""}`}
                    onRunTest={handleRunDryRun}
                    policy={overview.policy}
                  />

                  {teamHubRuntime && resolvedTenantId && realComputerId ? (
                    <AutoreviewConsoleSection
                      computerId={realComputerId}
                      showBreakerAlerts={false}
                      tenantId={resolvedTenantId}
                    />
                  ) : null}
                </div>
              </details>

              <div className="flex flex-col gap-2">
                {presetHref ? (
                  <div className="flex justify-end px-1">
                    <Link
                      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      to={presetHref}
                    >
                      <span>{t(m.savingsPresetLink)}</span>
                      <Icon icon={ArrowUpRight01Icon} size={12} />
                    </Link>
                  </div>
                ) : null}
                <SavingsCockpitCard
                  isUpdatingReferenceModel={setReferenceModel.isPending}
                  key={`savings:${tenantId}:${computerId ?? ""}`}
                  onSelectReferenceModel={handleSelectReferenceModel}
                  pricingModels={pricingModels}
                  snapshot={overview.savings}
                />
              </div>
            </>
          ) : null}
        </div>
      )}

      {!isEveryday ? (
        <LocalCredentialVaultSection
          highlight={highlightVault}
          key={`vault:${tenantId}`}
        />
      ) : null}
    </div>
  );
}
