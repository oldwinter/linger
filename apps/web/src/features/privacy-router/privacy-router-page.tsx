import {
  ArrowUpRight01Icon,
  InformationCircleIcon,
  RefreshIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { systemModelsMessages } from "@/features/settings/system-models.messages";
import { useActiveComputer } from "@/features/settings/use-active-computer";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { AirlockDryRunTester } from "./airlock-dry-run-tester";
import { AutoreviewConsoleSection } from "@/features/autoreview/autoreview-console-section";
import { OutboundBreakerAlertHost } from "@/features/autoreview/outbound-breaker-alert-host";
import {
  autoreviewOverviewQueryKey,
  getAutoreviewSourceId,
} from "@/features/autoreview/queries";
import {
  createPrivacyRouterClient,
  normalizeSavingsCockpitSnapshot,
  sanitizeGlossaryEntries,
  sanitizePendingAirlockDecisions,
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
import {
  buildPrivacyRouterScopeKey,
  clearScopeFeedback,
  createPrivacyRouterScopeLocks,
  EMPTY_PRIVACY_SCOPE_UI_STATE,
  patchScopeUiState,
  type PrivacyRouterScopeLocks,
  type PrivacyRouterScopeUiState,
} from "./scope-isolation";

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
  const [scopeUiByKey, setScopeUiByKey] = useState<
    Record<string, PrivacyRouterScopeUiState>
  >({});
  const locksRef = useRef<PrivacyRouterScopeLocks | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function getLocks(): PrivacyRouterScopeLocks {
    if (locksRef.current === null) {
      locksRef.current = createPrivacyRouterScopeLocks();
    }
    return locksRef.current;
  }

  function updateScopeUi(
    targetScopeKey: string,
    updater: (prev: PrivacyRouterScopeUiState) => PrivacyRouterScopeUiState,
  ) {
    if (!mountedRef.current) return;
    setScopeUiByKey((prev) => patchScopeUiState(prev, targetScopeKey, updater));
  }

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
  const scopeKey = buildPrivacyRouterScopeKey(tenantId, queryComputerScope);
  const activeScopeUi = scopeUiByKey[scopeKey] ?? EMPTY_PRIVACY_SCOPE_UI_STATE;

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
  const pendingDecisions = sanitizePendingAirlockDecisions(
    overview?.pending_decisions,
  );
  const pendingDecisionCount = pendingDecisions.length;
  const policyMode = overview?.policy?.mode;
  const totalMasked =
    typeof overview?.session_audit?.total_masked === "number" &&
    Number.isFinite(overview.session_audit.total_masked)
      ? overview.session_audit.total_masked
      : 0;
  const pricingModels = Array.isArray(overview?.pricing_models)
    ? overview.pricing_models
    : [];
  const savingsSnapshot = normalizeSavingsCockpitSnapshot(overview?.savings);
  const glossaryEntries = sanitizeGlossaryEntries(overview?.glossary);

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

  function reportScopedMutationError(targetScopeKey: string, error: unknown) {
    const safeMessage = formatSafeUiError(error, t(m.loadErrorTitle));
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      mutationError: safeMessage,
    }));
  }

  function handlePolicyModeChange(mode: PrivacyPolicyMode) {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    if (locks.policy.has(targetScopeKey)) return;
    if (
      enterpriseLock?.active &&
      (enterpriseLock.privacyAirlockLocked ||
        !isPrivacyModeAllowedByOrgFloor(mode, enterpriseLock.minMode))
    ) {
      updateScopeUi(targetScopeKey, (prev) => ({
        ...prev,
        mutationError: t(enterpriseMessages.privacyLockDowngradeBlocked, {
          floor: enterpriseLock.minMode,
        }),
      }));
      return;
    }
    locks.policy.add(targetScopeKey);
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      mutationError: null,
      policyInFlight: true,
    }));
    void (async () => {
      try {
        await updatePolicy.mutateAsync({ mode });
      } catch (error) {
        reportScopedMutationError(targetScopeKey, error);
      } finally {
        locks.policy.delete(targetScopeKey);
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          policyInFlight: false,
        }));
      }
    })();
  }

  function handleLocalClassifierChange(enabled: boolean) {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    if (locks.policy.has(targetScopeKey)) return;
    locks.policy.add(targetScopeKey);
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      mutationError: null,
      policyInFlight: true,
    }));
    void (async () => {
      try {
        await updatePolicy.mutateAsync({
          local_classifier_enabled: enabled,
          classifier_engine: enabled ? "hot_llm" : "l1_only",
        });
      } catch (error) {
        reportScopedMutationError(targetScopeKey, error);
      } finally {
        locks.policy.delete(targetScopeKey);
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          policyInFlight: false,
        }));
      }
    })();
  }

  function handlePurgeSession(sessionId: string) {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    if (locks.purge.has(targetScopeKey)) return;
    locks.purge.add(targetScopeKey);
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      mutationError: null,
      purgeInFlight: true,
    }));
    void (async () => {
      try {
        await purgeSession.mutateAsync(sessionId);
      } catch (error) {
        reportScopedMutationError(targetScopeKey, error);
      } finally {
        locks.purge.delete(targetScopeKey);
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          purgeInFlight: false,
        }));
      }
    })();
  }

  function handleSubmitDecision(decisionId: string, choice: DecisionChoice) {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    let decisionSet = locks.decisionsByScope.get(targetScopeKey);
    if (decisionSet?.has(decisionId)) return;
    if (!decisionSet) {
      decisionSet = new Set<string>();
      locks.decisionsByScope.set(targetScopeKey, decisionSet);
    }
    decisionSet.add(decisionId);
    const nextSubmittingCount = decisionSet.size;
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      decisionNotice: null,
      mutationError: null,
      submittingDecisionCount: nextSubmittingCount,
    }));
    void (async () => {
      try {
        await submitDecision.mutateAsync({ decisionId, choice });
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          decisionNotice: t(m.decisionRecordedNotice),
        }));
      } catch (error) {
        reportScopedMutationError(targetScopeKey, error);
      } finally {
        const currentSet = locks.decisionsByScope.get(targetScopeKey);
        currentSet?.delete(decisionId);
        const remaining = currentSet?.size ?? 0;
        if (remaining === 0) {
          locks.decisionsByScope.delete(targetScopeKey);
        }
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          submittingDecisionCount: remaining,
        }));
      }
    })();
  }

  async function handleUpdateGlossary(
    entries: readonly GlossaryEntry[],
  ): Promise<boolean> {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    if (locks.glossary.has(targetScopeKey)) return false;
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      mutationError: null,
    }));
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
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          mutationError: t(enterpriseMessages.privacyLockGlossaryLockedHint),
        }));
        return false;
      }
    }
    locks.glossary.add(targetScopeKey);
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      glossaryInFlight: true,
    }));
    try {
      await updateGlossary.mutateAsync(entries);
      return true;
    } catch (error) {
      reportScopedMutationError(targetScopeKey, error);
      return false;
    } finally {
      locks.glossary.delete(targetScopeKey);
      updateScopeUi(targetScopeKey, (prev) => ({
        ...prev,
        glossaryInFlight: false,
      }));
    }
  }

  function handleSelectReferenceModel(modelId: string) {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    if (locks.referenceModel.has(targetScopeKey)) return;
    locks.referenceModel.add(targetScopeKey);
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      mutationError: null,
      referenceModelInFlight: true,
    }));
    void (async () => {
      try {
        await setReferenceModel.mutateAsync(modelId);
      } catch (error) {
        reportScopedMutationError(targetScopeKey, error);
      } finally {
        locks.referenceModel.delete(targetScopeKey);
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          referenceModelInFlight: false,
        }));
      }
    })();
  }

  function handleRunDryRun(text: string) {
    const targetScopeKey = scopeKey;
    const locks = getLocks();
    if (locks.compare.has(targetScopeKey)) return;
    locks.compare.add(targetScopeKey);
    updateScopeUi(targetScopeKey, (prev) => ({
      ...prev,
      compareError: null,
      compareInFlight: true,
    }));
    void (async () => {
      try {
        const result = await compareClassifiers.mutateAsync(text);
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          compareError: null,
          compareResult: result,
        }));
      } catch (error) {
        const safeMessage = formatSafeUiError(error, t(m.loadErrorTitle));
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          compareError: safeMessage,
          compareResult: null,
        }));
      } finally {
        locks.compare.delete(targetScopeKey);
        updateScopeUi(targetScopeKey, (prev) => ({
          ...prev,
          compareInFlight: false,
        }));
      }
    })();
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
                const nextScopeKey = buildPrivacyRouterScopeKey(
                  tenantId,
                  nextId,
                );
                setScopeUiByKey((prev) =>
                  clearScopeFeedback(prev, nextScopeKey),
                );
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
              const targetScopeKey = scopeKey;
              setScopeUiByKey((prev) =>
                clearScopeFeedback(prev, targetScopeKey),
              );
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
              loading={activeScopeUi.policyInFlight}
              onClick={() => handlePolicyModeChange("standard")}
              size="compact"
              tone="secondary"
            >
              {t(m.restoreStandardProtection)}
            </Button>
          </span>
        </FormFeedback>
      ) : null}

      {activeScopeUi.mutationError ? (
        <FormFeedback tone="danger">{activeScopeUi.mutationError}</FormFeedback>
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
            {formatSafeUiError(activeComputer.error, t(m.computersLoadError))}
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
            {formatSafeUiError(overviewQuery.error, t(m.loadErrorTitle))}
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
            decisionNotice={activeScopeUi.decisionNotice}
            enterpriseLock={enterpriseLock}
            glossary={glossaryEntries}
            isPurging={activeScopeUi.purgeInFlight}
            isSubmittingDecision={activeScopeUi.submittingDecisionCount > 0}
            isUpdatingGlossary={activeScopeUi.glossaryInFlight}
            isUpdatingPolicy={
              activeScopeUi.policyInFlight ||
              Boolean(enterpriseLock?.privacyAirlockLocked)
            }
            key={`airlock-panel:${scopeKey}`}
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
                    compareError={activeScopeUi.compareError}
                    compareResult={activeScopeUi.compareResult}
                    isComparing={activeScopeUi.compareInFlight}
                    key={`dry-run:${scopeKey}`}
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
                {savingsSnapshot ? (
                  <SavingsCockpitCard
                    isUpdatingReferenceModel={
                      activeScopeUi.referenceModelInFlight
                    }
                    key={`savings:${scopeKey}`}
                    onSelectReferenceModel={handleSelectReferenceModel}
                    pricingModels={pricingModels}
                    snapshot={savingsSnapshot}
                  />
                ) : (
                  <div className="rounded-2xl bg-muted/30 px-4 py-3 text-xs text-muted-foreground shadow-outline">
                    {t(systemModelsMessages.savingsUnavailableHint)}
                  </div>
                )}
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
