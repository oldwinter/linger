import {
  Cancel01Icon,
  LockIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";

import {
  type AutoReviewClient,
  type AutoReviewEvaluateResponse,
  type AutoReviewOverviewResponse,
  normalizeAutoReviewOverview,
} from "./api";
import { formatAutoreviewCategoryLabel } from "./autoreview-category-label";
import { autoreviewMessages as m } from "./autoreview.messages";
import { OutboundBreakerAlertBanner } from "./outbound-breaker-alert-banner";
import {
  type AutoreviewScope,
  formatAutoReviewError,
  getAutoreviewScopeWriteSeq,
  getLatestAuthoritativeBreakerAlerts,
  useAutoreviewOverview,
  useAutoreviewScope,
  useResetOutboundBreaker,
} from "./queries";

const SURFACE_OPTIONS = [
  { id: "all", label: m.ruleSurfaceAll },
  { id: "shell", label: m.ruleSurfaceShell },
  { id: "browser", label: m.ruleSurfaceBrowser },
  { id: "connected_app", label: m.ruleSurfaceConnectedApp },
  { id: "automation", label: m.ruleSurfaceAutomation },
  { id: "subtask_dispatch", label: m.ruleSurfaceSubtask },
] as const;

function boundaryLabel(
  boundary: AutoReviewOverviewResponse["irreversible_boundaries"][number],
) {
  switch (boundary) {
    case "outbound_send":
      return m.boundaryOutboundSend;
    case "destructive_delete":
      return m.boundaryDestructiveDelete;
    case "payment_spend":
      return m.boundaryPaymentSpend;
    case "security_policy_mutation":
      return m.boundarySecurityPolicyMutation;
    default:
      return m.boundaryUnknown;
  }
}

export interface AutoreviewConsoleSectionProps {
  readonly tenantId: string;
  readonly computerId: string;
  /** Optional typed client override for unit tests. */
  readonly client?: AutoReviewClient;
  /**
   * Controls whether the inline outbound breaker alert banner renders inside
   * this console. Hosts that hoist the banner above a collapsible fold pass
   * `false` to prevent duplicate banners.
   */
  readonly showBreakerAlerts?: boolean;
}

/**
 * Full Local Auto-review Gate, Outbound Rate-Limit Circuit Breaker, Personal
 * Natural-Language Rules, and 3-Run Graduated Autonomy console rendered inside
 * Settings -> Privacy & Safety.
 */
const WRAPPABLE_STATUS_PILL_CLASSES =
  "[&>.town-badge]:h-auto! [&>.town-badge]:min-h-[22px]! [&>.town-badge]:min-w-0! [&>.town-badge]:max-w-full! [&>.town-badge]:shrink! [&>.town-badge]:py-0.5! [&>.town-badge]:whitespace-normal! [&>.town-badge]:break-words!";

export function AutoreviewConsoleSection(props: AutoreviewConsoleSectionProps) {
  const scope = useAutoreviewScope(
    props.tenantId,
    props.computerId,
    props.client,
  );
  return (
    <AutoreviewConsoleSectionBody
      computerId={props.computerId}
      key={scope.scopeKey}
      scope={scope}
      showBreakerAlerts={props.showBreakerAlerts}
      tenantId={props.tenantId}
    />
  );
}

interface BreakerConfigEdits {
  readonly consec?: string;
  readonly rph?: string;
  readonly rpm?: string;
}

interface AutoreviewConsoleSectionBodyProps {
  readonly tenantId: string;
  readonly computerId: string;
  readonly scope: AutoreviewScope;
  readonly showBreakerAlerts?: boolean;
}

function AutoreviewConsoleSectionBody({
  computerId,
  scope,
  showBreakerAlerts = true,
  tenantId,
}: AutoreviewConsoleSectionBodyProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const { client, queryKey, scopeKey, sourceId } = scope;
  const { overview, query: overviewQuery } = useAutoreviewOverview(
    client,
    tenantId,
    computerId,
    sourceId,
  );

  const serverRpm = String(
    overview?.config?.circuit_breaker?.max_requests_per_minute ?? 15,
  );
  const serverRph = String(
    overview?.config?.circuit_breaker?.max_requests_per_hour ?? 80,
  );
  const serverConsec = String(
    overview?.config?.circuit_breaker?.consecutive_error_threshold ?? 3,
  );
  const [configEdits, setConfigEdits] = useState<BreakerConfigEdits>({});
  const rpmDraft = configEdits.rpm ?? serverRpm;
  const rphDraft = configEdits.rph ?? serverRph;
  const consecDraft = configEdits.consec ?? serverConsec;

  const [ruleInstruction, setRuleInstruction] = useState("");
  const [ruleAction, setRuleAction] = useState<
    "ask_first" | "allow_automatically"
  >("ask_first");
  const [ruleSurface, setRuleSurface] = useState<string>("all");
  const [ruleDomain, setRuleDomain] = useState("");
  const [dryRunInput, setDryRunInput] = useState("");
  const [dryRunPending, setDryRunPending] = useState(false);
  const [dryRunResult, setDryRunResult] =
    useState<AutoReviewEvaluateResponse | null>(null);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const saveConfigPendingRef = useRef(false);
  const upsertRulePendingRef = useRef(false);
  const deleteRulePendingRef = useRef(false);
  const revokeAutonomyPendingRef = useRef(false);
  const dryRunPendingRef = useRef(false);

  const clearFeedbackNotice = useCallback(() => {
    setFeedbackNotice(null);
  }, []);

  const breakerReset = useResetOutboundBreaker({
    client,
    computerId,
    onResetError: clearFeedbackNotice,
    onSuccessNotice: setFeedbackNotice,
    sourceId,
    tenantId,
  });

  const saveConfigMutation = useMutation({
    mutationFn: async () => {
      const startSeq = getAutoreviewScopeWriteSeq(queryClient, scopeKey);
      const rpm = Math.max(1, Number.parseInt(rpmDraft, 10) || 15);
      const rph = Math.max(rpm, Number.parseInt(rphDraft, 10) || 80);
      const consec = Math.max(1, Number.parseInt(consecDraft, 10) || 3);
      const next = normalizeAutoReviewOverview(
        await client!.updateConfig({
          circuit_breaker: {
            consecutive_error_threshold: consec,
            enabled: true,
            max_requests_per_hour: rph,
            max_requests_per_minute: rpm,
          },
          enabled: true,
        }),
      );
      return { next, startSeq };
    },
    onError: (err) => {
      if (!mountedRef.current) return;
      setFeedbackNotice(null);
      setFeedbackError(formatAutoReviewError(err, t));
    },
    onSettled: () => {
      saveConfigPendingRef.current = false;
    },
    onSuccess: ({ next, startSeq }) => {
      const currentSeq = getAutoreviewScopeWriteSeq(queryClient, scopeKey);
      const authoritative =
        currentSeq !== startSeq
          ? getLatestAuthoritativeBreakerAlerts(queryClient, scopeKey, startSeq)
          : undefined;
      queryClient.setQueryData<AutoReviewOverviewResponse>(
        queryKey,
        (current) => {
          if (currentSeq !== startSeq) {
            const preservedAlerts =
              authoritative !== undefined
                ? [...authoritative]
                : (current?.circuit_breaker_alerts ??
                  next.circuit_breaker_alerts);
            return {
              ...next,
              circuit_breaker_alerts: preservedAlerts,
            };
          }
          return next;
        },
      );
      if (!mountedRef.current) return;
      setConfigEdits({});
      setFeedbackError(null);
      setFeedbackNotice(t(m.configSavedNotice));
    },
  });

  const upsertRuleMutation = useMutation({
    mutationFn: () =>
      client!.upsertRule({
        action: ruleAction,
        domains: ruleDomain.trim() ? [ruleDomain.trim()] : undefined,
        enabled: true,
        instruction: ruleInstruction.trim(),
        surfaces: ruleSurface !== "all" ? [ruleSurface] : undefined,
      }),
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(formatAutoReviewError(err, t));
    },
    onSettled: () => {
      upsertRulePendingRef.current = false;
    },
    onSuccess: () => {
      setRuleInstruction("");
      setRuleDomain("");
      setFeedbackError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const deleteRuleMutation = useMutation({
    mutationFn: (ruleId: string) => client!.deleteRule(ruleId),
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(formatAutoReviewError(err, t));
    },
    onSettled: () => {
      deleteRulePendingRef.current = false;
    },
    onSuccess: () => {
      setFeedbackError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const revokeAutonomyMutation = useMutation({
    mutationFn: (category: string) => client!.revokeAutonomy(category),
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(formatAutoReviewError(err, t));
    },
    onSettled: () => {
      revokeAutonomyPendingRef.current = false;
    },
    onSuccess: () => {
      setFeedbackError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  function handleRunDryRun() {
    if (
      !client ||
      !overview?.online ||
      !dryRunInput.trim() ||
      dryRunPendingRef.current ||
      dryRunPending
    ) {
      return;
    }
    const trimmed = dryRunInput.trim();
    const isUrl = /^https?:\/\//i.test(trimmed);
    dryRunPendingRef.current = true;
    setDryRunPending(true);
    setDryRunError(null);

    void (async () => {
      try {
        const res = await client.evaluateDryRun(
          isUrl
            ? {
                surface: "browser",
                target_url: trimmed,
                tool: "mcp__browser__browser_navigate",
              }
            : {
                command: trimmed,
                surface: "shell",
                tool: "Bash",
              },
        );
        if (mountedRef.current) {
          setDryRunError(null);
          setDryRunResult(res);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setDryRunResult(null);
          setDryRunError(formatAutoReviewError(err, t, "dry_run"));
        }
      } finally {
        dryRunPendingRef.current = false;
        if (mountedRef.current) {
          setDryRunPending(false);
        }
      }
    })();
  }

  if (!client) return null;

  if (overviewQuery.isError && !overview) {
    return (
      <section
        aria-label={t(m.sectionTitle)}
        className="rounded-2xl border border-border bg-app-surface p-4"
        data-testid="autoreview-console-section"
      >
        <FormFeedback tone="danger">{t(m.loadFailed)}</FormFeedback>
      </section>
    );
  }

  if (!overview) {
    return (
      <section
        aria-busy="true"
        aria-label={t(uxr.autoreviewLoadingLabel)}
        className="flex min-h-48 min-w-0 flex-col gap-3 rounded-2xl border border-border bg-app-surface p-5"
        data-testid="autoreview-console-loading"
        role="status"
      >
        <span className="sr-only">{t(uxr.autoreviewLoadingLabel)}</span>
        <Skeleton className="h-5 w-48 rounded-lg" />
        <Skeleton className="h-16 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
      </section>
    );
  }

  const entLock = overview.enterprise_lock;
  const modelStatus = overview.local_model_status;
  const personalRules = Array.isArray(overview.personal_rules)
    ? overview.personal_rules
    : [];
  const irreversibleBoundaries = Array.isArray(overview.irreversible_boundaries)
    ? overview.irreversible_boundaries
    : [];
  const autonomyCategories = Array.isArray(overview.autonomy_categories)
    ? overview.autonomy_categories
    : [];
  const circuitBreakerAlerts = Array.isArray(overview.circuit_breaker_alerts)
    ? overview.circuit_breaker_alerts
    : [];

  return (
    <section
      aria-label={t(m.sectionTitle)}
      className="flex min-w-0 flex-col gap-4 rounded-2xl border border-border bg-app-surface p-5"
      data-testid="autoreview-console-section"
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-app-ink">
            {t(m.sectionTitle)}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {t(m.sectionSubtitle)}
          </p>
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {modelStatus.ready ? (
            <span
              className={`inline-flex min-w-0 max-w-full ${WRAPPABLE_STATUS_PILL_CLASSES}`}
              data-testid="autoreview-local-model-ready-pill"
            >
              <StatusPill tone="success">
                <Icon className="shrink-0" icon={ShieldCheckIcon} size={12} />
                <span className="min-w-0 break-words">
                  {t(m.localModelReadyBadge, {
                    model: modelStatus.model_id ?? "local",
                    provider: modelStatus.provider ?? "local",
                  })}
                </span>
              </StatusPill>
            </span>
          ) : (
            <span
              className={`inline-flex min-w-0 max-w-full ${WRAPPABLE_STATUS_PILL_CLASSES}`}
              data-testid="autoreview-fallback-pill"
            >
              <StatusPill tone="neutral">
                <Icon className="shrink-0" icon={ShieldCheckIcon} size={12} />
                <span className="min-w-0 break-words">
                  {t(m.localModelFallbackBadge)}
                </span>
              </StatusPill>
            </span>
          )}
        </div>
      </div>

      {!modelStatus.ready ? (
        <p className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {t(m.localModelFallbackHint)}
        </p>
      ) : null}

      {!overview.online ? (
        <p className="rounded-xl border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {t(m.computerOfflineHint)}
        </p>
      ) : null}

      {entLock.locked ? (
        <div
          className="flex flex-col gap-2 rounded-xl border border-border bg-muted/40 p-3.5 text-xs"
          data-testid="autoreview-enterprise-lock-banner"
        >
          <div
            className={`flex min-w-0 max-w-full flex-wrap items-center gap-2 ${WRAPPABLE_STATUS_PILL_CLASSES}`}
          >
            <StatusPill tone="warning">
              <Icon className="shrink-0" icon={LockIcon} size={12} />
              <span className="min-w-0 break-words">
                {t(m.enterpriseLockTitle, {
                  version: entLock.policy_version || "v1",
                })}
              </span>
            </StatusPill>
            {entLock.disable_graduated_autonomy ? (
              <StatusPill tone="neutral">
                {t(m.enterpriseLockNoAutonomy)}
              </StatusPill>
            ) : null}
            {entLock.max_outbound_requests_per_minute ||
            entLock.max_outbound_requests_per_hour ? (
              <StatusPill tone="neutral">
                {t(m.enterpriseLockCeiling, {
                  rph: String(entLock.max_outbound_requests_per_hour ?? 80),
                  rpm: String(entLock.max_outbound_requests_per_minute ?? 15),
                })}
              </StatusPill>
            ) : null}
          </div>
          <p className="text-muted-foreground">{t(m.enterpriseLockSummary)}</p>
        </div>
      ) : null}

      {showBreakerAlerts ? (
        <OutboundBreakerAlertBanner
          alerts={circuitBreakerAlerts}
          isResetting={breakerReset.isResetting}
          onResetAll={breakerReset.resetAll}
          onResetTarget={breakerReset.resetTarget}
          resetError={breakerReset.resetError}
        />
      ) : null}

      {showBreakerAlerts && overviewQuery.isError ? (
        <FormFeedback tone="danger">{t(m.loadFailed)}</FormFeedback>
      ) : null}

      {feedbackError ? (
        <FormFeedback tone="danger">{feedbackError}</FormFeedback>
      ) : null}
      {feedbackNotice ? (
        <FormFeedback tone="success">{feedbackNotice}</FormFeedback>
      ) : null}

      {/* Outbound Rate-Limit Circuit Breaker Config */}
      <div className="flex flex-col gap-3 rounded-xl border border-border/80 p-4">
        <div>
          <h3 className="text-sm font-medium text-app-ink">
            {t(m.breakerConfigHeading)}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.breakerConfigDescription)}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>{t(m.breakerRpmLabel)}</span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm text-app-ink tabular-nums"
              max={entLock.max_outbound_requests_per_minute || 600}
              min={1}
              onChange={(event) => {
                const value = event.target.value;
                setConfigEdits((prev) => ({ ...prev, rpm: value }));
              }}
              type="number"
              value={rpmDraft}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>{t(m.breakerRphLabel)}</span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm text-app-ink tabular-nums"
              max={entLock.max_outbound_requests_per_hour || 10000}
              min={1}
              onChange={(event) => {
                const value = event.target.value;
                setConfigEdits((prev) => ({ ...prev, rph: value }));
              }}
              type="number"
              value={rphDraft}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>{t(m.breakerConsecutiveErrorsLabel)}</span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm text-app-ink tabular-nums"
              max={entLock.max_consecutive_errors || 20}
              min={1}
              onChange={(event) => {
                const value = event.target.value;
                setConfigEdits((prev) => ({ ...prev, consec: value }));
              }}
              type="number"
              value={consecDraft}
            />
          </label>
        </div>
        <div>
          <Button
            data-testid="autoreview-save-config-button"
            data-voice-risk="confirm"
            disabled={saveConfigMutation.isPending}
            onClick={() => {
              if (
                saveConfigPendingRef.current ||
                saveConfigMutation.isPending
              ) {
                return;
              }
              saveConfigPendingRef.current = true;
              saveConfigMutation.mutate();
            }}
            size="compact"
            tone="secondary"
          >
            {t(m.saveConfigAction)}
          </Button>
        </div>
      </div>

      {/* Personal Natural-Language Rules */}
      <div className="flex flex-col gap-3 rounded-xl border border-border/80 p-4">
        <div>
          <h3 className="text-sm font-medium text-app-ink">
            {t(m.rulesHeading)}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.rulesPrecedenceHint)}
          </p>
        </div>

        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              aria-pressed={ruleAction === "ask_first"}
              onClick={() => setRuleAction("ask_first")}
              size="compact"
              tone={ruleAction === "ask_first" ? "primary" : "secondary"}
            >
              {t(m.ruleActionAskFirst)}
            </Button>
            <Button
              aria-pressed={ruleAction === "allow_automatically"}
              onClick={() => setRuleAction("allow_automatically")}
              size="compact"
              tone={
                ruleAction === "allow_automatically" ? "primary" : "secondary"
              }
            >
              {t(m.ruleActionAllowAuto)}
            </Button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {SURFACE_OPTIONS.map((opt) => (
              <button
                aria-pressed={ruleSurface === opt.id}
                className={`rounded-full px-2.5 py-1 text-xs transition-colors ${
                  ruleSurface === opt.id
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-secondary-foreground hover:bg-primary/10"
                }`}
                key={opt.id}
                onClick={() => setRuleSurface(opt.id)}
                type="button"
              >
                {t(opt.label)}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_12rem_auto]">
            <input
              aria-label={t(m.ruleInstructionLabel)}
              className="h-9 rounded-lg border border-border bg-app-surface px-3 text-sm text-app-ink"
              onChange={(event) => setRuleInstruction(event.target.value)}
              placeholder={t(m.ruleInstructionPlaceholder)}
              value={ruleInstruction}
            />
            <input
              aria-label={t(m.ruleDomainLabel)}
              className="h-9 rounded-lg border border-border bg-app-surface px-3 text-sm text-app-ink"
              onChange={(event) => setRuleDomain(event.target.value)}
              placeholder={t(m.ruleDomainPlaceholder)}
              value={ruleDomain}
            />
            <Button
              data-testid="autoreview-add-rule-button"
              data-voice-risk="never"
              disabled={
                !overview.online ||
                !ruleInstruction.trim() ||
                upsertRuleMutation.isPending
              }
              onClick={() => {
                if (
                  !overview.online ||
                  !ruleInstruction.trim() ||
                  upsertRulePendingRef.current ||
                  upsertRuleMutation.isPending
                ) {
                  return;
                }
                upsertRulePendingRef.current = true;
                upsertRuleMutation.mutate();
              }}
              size="compact"
              tone="primary"
            >
              {t(m.addRuleAction)}
            </Button>
          </div>
        </div>

        {personalRules.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t(m.rulesEmptyState)}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {personalRules.map((rule) => (
              <li
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs"
                data-testid={`autoreview-rule-${rule.id}`}
                key={rule.id}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <StatusPill
                    tone={rule.action === "ask_first" ? "warning" : "success"}
                  >
                    {rule.action === "ask_first"
                      ? t(m.ruleActionAskFirst)
                      : t(m.ruleActionAllowAuto)}
                  </StatusPill>
                  <span className="min-w-0 text-app-ink [overflow-wrap:anywhere]">
                    {rule.instruction}
                  </span>
                  {Array.isArray(rule.domains) && rule.domains.length > 0 ? (
                    <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                      {rule.domains.join(", ")}
                    </span>
                  ) : null}
                  {rule.source === "enterprise" ? (
                    <StatusPill tone="neutral">
                      <Icon icon={LockIcon} size={11} />
                      <span>{t(m.ruleEnterpriseSourceBadge)}</span>
                    </StatusPill>
                  ) : null}
                </div>
                {rule.source !== "enterprise" ? (
                  <Button
                    aria-label={t(a11y.deleteAutoreviewRuleTarget, {
                      rule: rule.instruction,
                    })}
                    data-testid={`autoreview-delete-rule-${rule.id}`}
                    data-voice-risk="never"
                    disabled={!overview.online || deleteRuleMutation.isPending}
                    onClick={() => {
                      if (
                        !overview.online ||
                        deleteRulePendingRef.current ||
                        deleteRuleMutation.isPending
                      ) {
                        return;
                      }
                      deleteRulePendingRef.current = true;
                      deleteRuleMutation.mutate(rule.id);
                    }}
                    size="compact"
                    tone="ghost"
                  >
                    <Icon icon={Cancel01Icon} size={13} />
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 3-Run Graduated Autonomy & Permanent Irreversible Boundaries */}
      <div className="flex flex-col gap-3 rounded-xl border border-border/80 p-4">
        <div className="flex items-start gap-2">
          <Icon
            className="mt-0.5 shrink-0 text-app-muted"
            icon={SparklesIcon}
            size={15}
          />
          <div>
            <h3 className="text-sm font-medium text-app-ink">
              {t(m.autonomyHeading)}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.autonomyDescription)}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            {t(m.irreversibleBoundariesHeading)}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {irreversibleBoundaries.map((boundary) => (
              <span
                className="inline-flex items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground"
                data-testid={`irreversible-boundary-${boundary}`}
                key={boundary}
              >
                <Icon icon={LockIcon} size={11} />
                <span>{t(boundaryLabel(boundary))}</span>
              </span>
            ))}
          </div>
        </div>

        {autonomyCategories.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t(m.autonomyEmptyState)}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {autonomyCategories.map((cat) => (
              <li
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2 text-xs"
                data-testid={`autonomy-category-${cat.category}`}
                key={cat.category}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-medium text-app-ink [overflow-wrap:anywhere]">
                    {formatAutoreviewCategoryLabel(cat.category, t)}
                  </span>
                  {cat.auto_allowed ? (
                    <StatusPill tone="success">
                      {t(m.autonomyStatusAutoAllowed)}
                    </StatusPill>
                  ) : cat.locked_ask_first ? (
                    <StatusPill tone="danger">
                      <Icon icon={LockIcon} size={11} />
                      <span>{t(m.autonomyStatusLocked)}</span>
                    </StatusPill>
                  ) : cat.suggest_auto_allow ? (
                    <StatusPill tone="warning">
                      {t(m.autonomyStatusReadyToUpgrade, {
                        count: String(cat.clean_approval_streak),
                      })}
                    </StatusPill>
                  ) : (
                    <StatusPill tone="neutral">
                      {t(m.autonomyStatusStreak, {
                        count: String(cat.clean_approval_streak),
                        required: String(cat.required_streak),
                      })}
                    </StatusPill>
                  )}
                </div>
                {cat.auto_allowed || cat.clean_approval_streak > 0 ? (
                  <Button
                    aria-label={t(a11y.revokeAutonomyTarget, {
                      category: formatAutoreviewCategoryLabel(cat.category, t),
                    })}
                    data-testid={`autonomy-revoke-${cat.category}`}
                    data-voice-risk="confirm"
                    disabled={revokeAutonomyMutation.isPending}
                    onClick={() => {
                      if (
                        revokeAutonomyPendingRef.current ||
                        revokeAutonomyMutation.isPending
                      ) {
                        return;
                      }
                      revokeAutonomyPendingRef.current = true;
                      revokeAutonomyMutation.mutate(cat.category);
                    }}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.autonomyRevokeAction)}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Live Dry-run Evaluator */}
      <div
        className="flex flex-col gap-2.5 rounded-xl border border-border/80 p-4"
        data-testid="autoreview-dry-run-card"
      >
        <h3 className="text-sm font-medium text-app-ink">
          {t(m.dryRunHeading)}
        </h3>
        <div className="flex flex-wrap gap-2">
          <input
            aria-label={t(m.dryRunCommandLabel)}
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-app-surface px-3 font-mono text-xs text-app-ink"
            onChange={(event) => {
              setDryRunInput(event.target.value);
              if (dryRunError) setDryRunError(null);
            }}
            placeholder={t(m.dryRunCommandPlaceholder)}
            value={dryRunInput}
          />
          <Button
            data-testid="autoreview-dry-run-button"
            disabled={!overview.online || !dryRunInput.trim() || dryRunPending}
            onClick={handleRunDryRun}
            size="compact"
            tone="secondary"
          >
            {t(m.dryRunSubmitAction)}
          </Button>
        </div>
        {dryRunError ? (
          <div data-testid="autoreview-dry-run-error">
            <FormFeedback tone="danger">{dryRunError}</FormFeedback>
          </div>
        ) : null}
        {dryRunResult ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/30 px-3 py-2 text-xs"
            data-testid="autoreview-dry-run-result"
          >
            <StatusPill
              tone={
                dryRunResult.decision === "allow"
                  ? "success"
                  : dryRunResult.decision === "block"
                    ? "danger"
                    : "warning"
              }
            >
              {dryRunResult.decision === "allow"
                ? t(m.dryRunDecisionAllow)
                : dryRunResult.decision === "block"
                  ? t(m.dryRunDecisionBlock)
                  : t(m.dryRunDecisionAsk)}
            </StatusPill>
            <span className="font-medium text-muted-foreground [overflow-wrap:anywhere]">
              {formatAutoreviewCategoryLabel(dryRunResult.action_category, t)}
            </span>
            {dryRunResult.injection_detected ? (
              <StatusPill tone="danger">{t(m.dryRunInjectionFlag)}</StatusPill>
            ) : null}
            <span className="text-app-ink">{dryRunResult.rationale}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
}
