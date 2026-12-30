import {
  Cancel01Icon,
  LockIcon,
  ShieldCheckIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";

import {
  type AutoReviewClient,
  type AutoReviewEvaluateResponse,
  type AutoReviewOverviewResponse,
  createAutoReviewClient,
  normalizeAutoReviewOverview,
} from "./api";
import { formatAutoreviewCategoryLabel } from "./autoreview-category-label";
import { autoreviewMessages as m } from "./autoreview.messages";
import { OutboundBreakerAlertBanner } from "./outbound-breaker-alert-banner";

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

function formatAutoReviewError(err: unknown, t: Translate): string {
  if (err instanceof TeamHubTransportError) {
    return t(m.errorNetworkUnreachable);
  }
  if (err instanceof TeamHubError) {
    switch (err.code) {
      case "AUTOREVIEW_EVALUATE_FAILED":
        return t(m.errorEvaluateFailed);
      case "AUTOREVIEW_DAEMON_SYNC_FAILED":
        return t(m.errorConfigSyncFailed);
      case "AUTOREVIEW_RULE_SAVE_FAILED":
        return t(m.errorRuleSaveFailed);
      case "AUTOREVIEW_RULE_DELETE_FAILED":
        return t(m.errorRuleDeleteFailed);
      case "AUTOREVIEW_NON_LOOPBACK_ENDPOINT":
        return t(m.errorNonLoopbackEndpoint);
      case "AUTOREVIEW_INVALID":
      case "INVALID_REQUEST":
        return t(m.errorInvalidRequest);
      case "POLICY_LOCKED":
      case "AUTOREVIEW_POLICY_LOCKED":
      case "ENTERPRISE_POLICY_LOCKED":
        return t(m.errorPolicyLocked);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(m.errorComputerOffline);
      case "LOCAL_AI_CONTROL_UNSUPPORTED":
        return t(m.errorUnsupported);
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
        return t(m.errorTimeout);
      case "FORBIDDEN":
        return t(m.errorForbidden);
      case "SERVICE_UNAVAILABLE":
      case "BAD_GATEWAY":
        return t(m.errorEvaluateFailed);
      default:
        return err.message || t(m.errorGeneric);
    }
  }
  return errorMessage(err) || t(m.errorGeneric);
}

export interface AutoreviewConsoleSectionProps {
  readonly tenantId: string;
  readonly computerId: string;
  /** Optional typed client override for unit tests. */
  readonly client?: AutoReviewClient;
}

/**
 * Full Local Auto-review Gate, Outbound Rate-Limit Circuit Breaker, Personal
 * Natural-Language Rules, and 3-Run Graduated Autonomy console rendered inside
 * Settings -> Privacy & Safety.
 */
const WRAPPABLE_STATUS_PILL_CLASSES =
  "[&>.town-badge]:h-auto! [&>.town-badge]:min-h-[22px]! [&>.town-badge]:min-w-0! [&>.town-badge]:max-w-full! [&>.town-badge]:shrink! [&>.town-badge]:py-0.5! [&>.town-badge]:whitespace-normal! [&>.town-badge]:break-words!";

export function AutoreviewConsoleSection(props: AutoreviewConsoleSectionProps) {
  return (
    <AutoreviewConsoleSectionBody
      key={`${props.tenantId}:${props.computerId}`}
      {...props}
    />
  );
}

function AutoreviewConsoleSectionBody({
  client: clientOverride,
  computerId,
  tenantId,
}: AutoreviewConsoleSectionProps) {
  const t = useT();
  const queryClient = useQueryClient();
  const teamHubRuntime = useOptionalTeamHubRuntime();

  const client = useMemo(() => {
    if (clientOverride) return clientOverride;
    if (!teamHubRuntime || !tenantId || !computerId) return null;
    return createAutoReviewClient(teamHubRuntime.client, tenantId, computerId);
  }, [clientOverride, computerId, teamHubRuntime, tenantId]);

  const queryKey = useMemo(
    () => ["autoreview", "overview", tenantId, computerId] as const,
    [computerId, tenantId],
  );

  const overviewQuery = useQuery({
    enabled: Boolean(client),
    queryFn: () => client!.getOverview(),
    queryKey,
    retry: false,
  });

  const overview = useMemo(
    () =>
      overviewQuery.data
        ? normalizeAutoReviewOverview(overviewQuery.data)
        : undefined,
    [overviewQuery.data],
  );

  const [rpmDraft, setRpmDraft] = useState("15");
  const [rphDraft, setRphDraft] = useState("80");
  const [consecDraft, setConsecDraft] = useState("3");
  const [ruleInstruction, setRuleInstruction] = useState("");
  const [ruleAction, setRuleAction] = useState<
    "ask_first" | "allow_automatically"
  >("ask_first");
  const [ruleSurface, setRuleSurface] = useState<string>("all");
  const [ruleDomain, setRuleDomain] = useState("");
  const [dryRunInput, setDryRunInput] = useState("");
  const [dryRunResult, setDryRunResult] =
    useState<AutoReviewEvaluateResponse | null>(null);
  const [dryRunError, setDryRunError] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [resetBreakerError, setResetBreakerError] = useState<string | null>(
    null,
  );
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!overview) return;
    const breaker = overview.config?.circuit_breaker;
    setRpmDraft(String(breaker?.max_requests_per_minute ?? 15));
    setRphDraft(String(breaker?.max_requests_per_hour ?? 80));
    setConsecDraft(String(breaker?.consecutive_error_threshold ?? 3));
  }, [overview]);

  const saveConfigPendingRef = useRef(false);
  const upsertRulePendingRef = useRef(false);
  const deleteRulePendingRef = useRef(false);
  const resetBreakerPendingRef = useRef(false);
  const resetBreakerRemainingRef = useRef(0);
  const revokeAutonomyPendingRef = useRef(false);
  const dryRunPendingRef = useRef(false);

  const saveConfigMutation = useMutation({
    mutationFn: () => {
      const rpm = Math.max(1, Number.parseInt(rpmDraft, 10) || 15);
      const rph = Math.max(rpm, Number.parseInt(rphDraft, 10) || 80);
      const consec = Math.max(1, Number.parseInt(consecDraft, 10) || 3);
      return client!.updateConfig({
        circuit_breaker: {
          consecutive_error_threshold: consec,
          enabled: true,
          max_requests_per_hour: rph,
          max_requests_per_minute: rpm,
        },
        enabled: true,
      });
    },
    onError: (err) => {
      setFeedbackNotice(null);
      setFeedbackError(formatAutoReviewError(err, t));
    },
    onSettled: () => {
      saveConfigPendingRef.current = false;
    },
    onSuccess: (next) => {
      queryClient.setQueryData(queryKey, next);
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

  const resetBreakerMutation = useMutation({
    mutationFn: (target?: string) => client!.resetBreaker(target),
    onMutate: () => {
      setResetBreakerError(null);
    },
    onError: (err) => {
      setFeedbackNotice(null);
      setResetBreakerError(formatAutoReviewError(err, t));
    },
    onSettled: () => {
      resetBreakerRemainingRef.current = Math.max(
        0,
        resetBreakerRemainingRef.current - 1,
      );
      if (resetBreakerRemainingRef.current === 0) {
        resetBreakerPendingRef.current = false;
      }
    },
    onSuccess: (_res, target) => {
      setResetBreakerError(null);
      setFeedbackNotice(t(m.breakerResetNotice, { target: target || "*" }));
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

  const dryRunMutation = useMutation({
    mutationFn: () => {
      const trimmed = dryRunInput.trim();
      const isUrl = /^https?:\/\//i.test(trimmed);
      return client!.evaluateDryRun(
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
    },
    onError: (err) => {
      setDryRunResult(null);
      setDryRunError(formatAutoReviewError(err, t));
    },
    onMutate: () => {
      setDryRunError(null);
    },
    onSettled: () => {
      dryRunPendingRef.current = false;
    },
    onSuccess: (res) => {
      setDryRunError(null);
      setDryRunResult(res);
    },
  });

  if (!client) return null;

  if (overviewQuery.isError) {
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

      <OutboundBreakerAlertBanner
        alerts={circuitBreakerAlerts}
        isResetting={resetBreakerMutation.isPending}
        resetError={resetBreakerError}
        onResetAll={(targets) => {
          if (
            targets.length === 0 ||
            resetBreakerPendingRef.current ||
            resetBreakerMutation.isPending
          ) {
            return;
          }
          resetBreakerPendingRef.current = true;
          resetBreakerRemainingRef.current = targets.length;
          void (async () => {
            try {
              for (const target of targets) {
                await resetBreakerMutation.mutateAsync(target);
              }
            } catch {
              // The mutation renders the localized failure inline.
            } finally {
              resetBreakerRemainingRef.current = 0;
              resetBreakerPendingRef.current = false;
            }
          })();
        }}
        onResetTarget={(target) => {
          if (
            resetBreakerPendingRef.current ||
            resetBreakerMutation.isPending
          ) {
            return;
          }
          resetBreakerPendingRef.current = true;
          resetBreakerRemainingRef.current = 1;
          resetBreakerMutation.mutate(target);
        }}
      />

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
              onChange={(event) => setRpmDraft(event.target.value)}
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
              onChange={(event) => setRphDraft(event.target.value)}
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
              onChange={(event) => setConsecDraft(event.target.value)}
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
            disabled={
              !overview.online ||
              !dryRunInput.trim() ||
              dryRunMutation.isPending
            }
            onClick={() => {
              if (
                !overview.online ||
                !dryRunInput.trim() ||
                dryRunPendingRef.current ||
                dryRunMutation.isPending
              ) {
                return;
              }
              dryRunPendingRef.current = true;
              dryRunMutation.mutate();
            }}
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
