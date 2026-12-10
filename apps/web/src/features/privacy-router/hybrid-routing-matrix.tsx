import {
  CloudCheckIcon,
  CpuIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowText,
} from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  HYBRID_TASK_KINDS,
  ROUTING_TIERS,
  type HybridTaskKind,
  type RoutingTier,
  type TaskRoutingPolicy,
  type TaskRoutingPolicyPatch,
} from "./api";
import { privacyRouterStrings as m } from "./privacy-router.messages";

export interface HybridRoutingMatrixProps {
  readonly policies: Readonly<Record<HybridTaskKind, TaskRoutingPolicy>>;
  readonly onUpdatePolicy: (
    taskKind: HybridTaskKind,
    patch: TaskRoutingPolicyPatch,
  ) => void;
  readonly pendingTaskKind?: HybridTaskKind | null;
}

function workloadLabelMessageOrUndefined(kind: string) {
  switch (kind) {
    case "background_memory":
      return m.workloadBackgroundMemory;
    case "wiki_refresh":
      return m.workloadWikiRefresh;
    case "proactive_shadow":
      return m.workloadProactiveShadow;
    case "meeting_notes":
      return m.workloadMeetingNotes;
    case "title_generation":
      return m.workloadTitleGeneration;
    case "tool_review":
      return m.workloadToolReview;
    case "interactive_chat":
      return m.workloadInteractiveChat;
    case "deep_coding":
      return m.workloadDeepCoding;
    case "task_delegation":
      return m.workloadTaskDelegation;
    default:
      return undefined;
  }
}

export function workloadLabelMessage(kind: HybridTaskKind) {
  return workloadLabelMessageOrUndefined(kind) ?? m.workloadInteractiveChat;
}

export function formatWorkloadLabel(
  kind: string | null | undefined,
  t: ReturnType<typeof useT>,
): string {
  if (typeof kind !== "string" || !kind.trim()) return "";
  const message = workloadLabelMessageOrUndefined(kind);
  return message ? t(message) : kind.replaceAll("_", " ");
}

function workloadDescMessage(kind: HybridTaskKind) {
  switch (kind) {
    case "background_memory":
      return m.workloadBackgroundMemoryDesc;
    case "wiki_refresh":
      return m.workloadWikiRefreshDesc;
    case "proactive_shadow":
      return m.workloadProactiveShadowDesc;
    case "meeting_notes":
      return m.workloadMeetingNotesDesc;
    case "title_generation":
      return m.workloadTitleGenerationDesc;
    case "tool_review":
      return m.workloadToolReviewDesc;
    case "interactive_chat":
      return m.workloadInteractiveChatDesc;
    case "deep_coding":
      return m.workloadDeepCodingDesc;
    case "task_delegation":
      return m.workloadTaskDelegationDesc;
    default:
      return undefined;
  }
}

function tierLabelMessage(tier: RoutingTier) {
  switch (tier) {
    case "local_only":
      return m.tierLocalOnly;
    case "local_first_escalate":
      return m.tierLocalFirstEscalate;
    case "cloud_with_airlock":
      return m.tierCloudWithAirlock;
    case "cloud_direct":
      return m.tierCloudDirect;
    default:
      return undefined;
  }
}

function isRoutingTier(value: string): value is RoutingTier {
  return (ROUTING_TIERS as readonly string[]).includes(value);
}

interface ThresholdDraft {
  readonly latencyBudgetMs: string;
  readonly minConfidencePct: string;
  readonly maxConsecutiveToolErrors: string;
}

interface ThresholdErrors {
  readonly latencyBudgetMs?: string;
  readonly minConfidencePct?: string;
  readonly maxConsecutiveToolErrors?: string;
}

function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

function parseStrictDecimal(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function draftFromPolicy(policy: TaskRoutingPolicy): ThresholdDraft {
  const latency = Number.isFinite(policy.latencyBudgetMs)
    ? policy.latencyBudgetMs
    : 15_000;
  const confidence = Number.isFinite(policy.minConfidence)
    ? policy.minConfidence
    : 0.7;
  const maxErrors = Number.isFinite(policy.maxConsecutiveToolErrors)
    ? policy.maxConsecutiveToolErrors
    : 2;
  return {
    latencyBudgetMs: String(latency),
    minConfidencePct: String(Math.round(confidence * 100)),
    maxConsecutiveToolErrors: String(maxErrors),
  };
}

/**
 * Task-granularity local/cloud hybrid routing matrix with per-workload tier
 * selectors and editable escalation thresholds for local-first workloads.
 */
export function HybridRoutingMatrix({
  onUpdatePolicy,
  pendingTaskKind = null,
  policies,
}: HybridRoutingMatrixProps) {
  const t = useT();
  const [expandedKind, setExpandedKind] = useState<HybridTaskKind | null>(null);
  const [drafts, setDrafts] = useState<
    Partial<Record<HybridTaskKind, ThresholdDraft>>
  >({});
  const [errorsByKind, setErrorsByKind] = useState<
    Partial<Record<HybridTaskKind, ThresholdErrors>>
  >({});

  function clearKindErrors(kind: HybridTaskKind) {
    setErrorsByKind((current) => {
      if (!current[kind]) return current;
      const next = { ...current };
      delete next[kind];
      return next;
    });
  }

  function clearFieldError(kind: HybridTaskKind, field: keyof ThresholdErrors) {
    setErrorsByKind((current) => {
      const existing = current[kind];
      if (!existing?.[field]) return current;
      const nextKindErrors = { ...existing };
      delete nextKindErrors[field];
      if (Object.keys(nextKindErrors).length === 0) {
        const next = { ...current };
        delete next[kind];
        return next;
      }
      return { ...current, [kind]: nextKindErrors };
    });
  }

  function toggleThresholds(kind: HybridTaskKind, policy: TaskRoutingPolicy) {
    if (expandedKind === kind) {
      clearKindErrors(kind);
      setExpandedKind(null);
      return;
    }
    clearKindErrors(kind);
    setDrafts((current) => ({
      ...current,
      [kind]: draftFromPolicy(policy),
    }));
    setExpandedKind(kind);
  }

  function saveThresholds(kind: HybridTaskKind, policy: TaskRoutingPolicy) {
    const draft = drafts[kind] ?? draftFromPolicy(policy);
    const latency = parseStrictInteger(draft.latencyBudgetMs);
    const confidencePct = parseStrictDecimal(draft.minConfidencePct);
    const toolErrors = parseStrictInteger(draft.maxConsecutiveToolErrors);

    const nextErrors: {
      latencyBudgetMs?: string;
      minConfidencePct?: string;
      maxConsecutiveToolErrors?: string;
    } = {};

    if (latency === null || latency < 500) {
      nextErrors.latencyBudgetMs = t(m.latencyBudgetError);
    }
    if (confidencePct === null || confidencePct < 0 || confidencePct > 100) {
      nextErrors.minConfidencePct = t(m.minConfidenceError);
    }
    if (toolErrors === null || toolErrors < 1) {
      nextErrors.maxConsecutiveToolErrors = t(m.maxToolErrorsError);
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrorsByKind((current) => ({
        ...current,
        [kind]: nextErrors,
      }));
      return;
    }

    clearKindErrors(kind);
    onUpdatePolicy(kind, {
      latencyBudgetMs: latency!,
      minConfidence: Math.round(confidencePct!) / 100,
      maxConsecutiveToolErrors: toolErrors!,
    });
    setExpandedKind(null);
  }

  return (
    <SettingsGroup footer={t(m.routingDescription)} label={t(m.routingHeading)}>
      <div className="divide-y divide-border" data-hybrid-routing-matrix="true">
        {HYBRID_TASK_KINDS.map((kind) => {
          const policy = policies?.[kind];
          if (!policy) return null;
          const workloadName = formatWorkloadLabel(kind, t);
          const workloadDescMsg = workloadDescMessage(kind);
          const isSaving = pendingTaskKind === kind;
          const isExpanded =
            expandedKind === kind && policy.tier === "local_first_escalate";
          const draft = drafts[kind] ?? draftFromPolicy(policy);
          const errors = errorsByKind[kind];
          const hasErrors = Boolean(
            errors?.latencyBudgetMs ||
            errors?.minConfidencePct ||
            errors?.maxConsecutiveToolErrors,
          );

          const badge =
            policy.tier === "local_only" ? (
              <StatusPill tone="success">{t(m.badgeZeroCloud)}</StatusPill>
            ) : policy.tier === "cloud_direct" ? (
              <StatusPill tone="warning">{t(m.badgeDirectCloud)}</StatusPill>
            ) : (
              <StatusPill tone="info">{t(m.badgeAirlockProtected)}</StatusPill>
            );

          const rowIcon =
            policy.tier === "local_only"
              ? CpuIcon
              : policy.tier === "cloud_direct"
                ? CloudCheckIcon
                : ShieldCheckIcon;

          return (
            <div data-routing-row={kind} key={kind}>
              <SettingsRow icon={<Icon icon={rowIcon} size={16} />}>
                <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <SettingsRowText
                    description={workloadDescMsg ? t(workloadDescMsg) : ""}
                    title={workloadName}
                  />

                  <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">
                    {badge}

                    {policy.tier === "local_first_escalate" ? (
                      <Button
                        aria-controls={`routing-thresholds-${kind}`}
                        aria-expanded={isExpanded}
                        data-routing-thresholds-toggle={kind}
                        onClick={() => toggleThresholds(kind, policy)}
                        size="compact"
                        tone="ghost"
                      >
                        <Icon icon={SlidersHorizontalIcon} size={14} />
                        {t(m.thresholdsToggle)}
                      </Button>
                    ) : null}

                    <div className="w-full sm:w-48">
                      <Select
                        aria-label={t(m.routingTierAria, {
                          workload: workloadName,
                        })}
                        className="h-9 min-h-9 w-full rounded-lg border border-border bg-background hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring"
                        disabled={isSaving}
                        onValueChange={(value) => {
                          if (isRoutingTier(value)) {
                            onUpdatePolicy(kind, {
                              tier: value,
                              requirePrivacyAirlockOnCloud:
                                value !== "cloud_direct",
                            });
                          }
                        }}
                        value={policy.tier}
                        variant="field"
                      >
                        {ROUTING_TIERS.map((tier) => {
                          const labelMsg = tierLabelMessage(tier);
                          return (
                            <SelectItem key={tier} value={tier}>
                              {labelMsg ? t(labelMsg) : tier}
                            </SelectItem>
                          );
                        })}
                      </Select>
                    </div>
                  </div>
                </div>
              </SettingsRow>

              {isExpanded ? (
                <div
                  className="border-t border-border/60 bg-muted/40 px-4 py-3"
                  data-routing-thresholds-editor={kind}
                  id={`routing-thresholds-${kind}`}
                >
                  <p className="mb-2.5 text-xs font-medium text-app-ink">
                    {t(m.thresholdsHeading)}
                  </p>
                  {hasErrors ? (
                    <div className="mb-3">
                      <FormFeedback tone="danger">
                        {t(m.thresholdsValidationSummary)}
                      </FormFeedback>
                    </div>
                  ) : null}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field
                      className="tabular-nums"
                      error={errors?.latencyBudgetMs}
                      inputMode="numeric"
                      label={t(m.latencyBudgetLabel)}
                      min={500}
                      onChange={(event) => {
                        clearFieldError(kind, "latencyBudgetMs");
                        setDrafts((current) => ({
                          ...current,
                          [kind]: {
                            ...draft,
                            latencyBudgetMs: event.target.value,
                          },
                        }));
                      }}
                      type="number"
                      value={draft.latencyBudgetMs}
                    />
                    <Field
                      className="tabular-nums"
                      error={errors?.minConfidencePct}
                      inputMode="numeric"
                      label={t(m.minConfidenceLabel)}
                      max={100}
                      min={0}
                      onChange={(event) => {
                        clearFieldError(kind, "minConfidencePct");
                        setDrafts((current) => ({
                          ...current,
                          [kind]: {
                            ...draft,
                            minConfidencePct: event.target.value,
                          },
                        }));
                      }}
                      type="number"
                      value={draft.minConfidencePct}
                    />
                    <Field
                      className="tabular-nums"
                      error={errors?.maxConsecutiveToolErrors}
                      inputMode="numeric"
                      label={t(m.maxToolErrorsLabel)}
                      min={1}
                      onChange={(event) => {
                        clearFieldError(kind, "maxConsecutiveToolErrors");
                        setDrafts((current) => ({
                          ...current,
                          [kind]: {
                            ...draft,
                            maxConsecutiveToolErrors: event.target.value,
                          },
                        }));
                      }}
                      type="number"
                      value={draft.maxConsecutiveToolErrors}
                    />
                  </div>
                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    <Button
                      disabled={isSaving}
                      onClick={() => {
                        clearKindErrors(kind);
                        setExpandedKind(null);
                      }}
                      size="compact"
                      tone="ghost"
                    >
                      {t(commonMessages.cancel)}
                    </Button>
                    <Button
                      loading={isSaving}
                      onClick={() => saveThresholds(kind, policy)}
                      size="compact"
                      tone="primary"
                    >
                      {t(m.saveThresholdsAction)}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </SettingsGroup>
  );
}
