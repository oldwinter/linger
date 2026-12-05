import {
  CloudCheckIcon,
  CpuIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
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

export function workloadLabelMessage(kind: HybridTaskKind) {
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
  }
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

function draftFromPolicy(policy: TaskRoutingPolicy): ThresholdDraft {
  return {
    latencyBudgetMs: String(policy.latencyBudgetMs),
    minConfidencePct: String(Math.round(policy.minConfidence * 100)),
    maxConsecutiveToolErrors: String(policy.maxConsecutiveToolErrors),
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

  function toggleThresholds(kind: HybridTaskKind, policy: TaskRoutingPolicy) {
    if (expandedKind === kind) {
      setExpandedKind(null);
      return;
    }
    setDrafts((current) => ({
      ...current,
      [kind]: draftFromPolicy(policy),
    }));
    setExpandedKind(kind);
  }

  function saveThresholds(kind: HybridTaskKind, policy: TaskRoutingPolicy) {
    const draft = drafts[kind] ?? draftFromPolicy(policy);
    const latency = Number.parseInt(draft.latencyBudgetMs, 10);
    const confidencePct = Number.parseFloat(draft.minConfidencePct);
    const toolErrors = Number.parseInt(draft.maxConsecutiveToolErrors, 10);

    onUpdatePolicy(kind, {
      latencyBudgetMs:
        Number.isFinite(latency) && latency >= 500
          ? latency
          : policy.latencyBudgetMs,
      minConfidence:
        Number.isFinite(confidencePct) &&
        confidencePct >= 0 &&
        confidencePct <= 100
          ? Math.round(confidencePct) / 100
          : policy.minConfidence,
      maxConsecutiveToolErrors:
        Number.isFinite(toolErrors) && toolErrors >= 1
          ? toolErrors
          : policy.maxConsecutiveToolErrors,
    });
    setExpandedKind(null);
  }

  return (
    <SettingsGroup footer={t(m.routingDescription)} label={t(m.routingHeading)}>
      <div className="divide-y divide-border" data-hybrid-routing-matrix="true">
        {HYBRID_TASK_KINDS.map((kind) => {
          const policy = policies[kind];
          const workloadName = t(workloadLabelMessage(kind));
          const isSaving = pendingTaskKind === kind;
          const isExpanded =
            expandedKind === kind && policy.tier === "local_first_escalate";
          const draft = drafts[kind] ?? draftFromPolicy(policy);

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
                    description={t(workloadDescMessage(kind))}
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
                      >
                        {ROUTING_TIERS.map((tier) => (
                          <SelectItem key={tier} value={tier}>
                            {t(tierLabelMessage(tier))}
                          </SelectItem>
                        ))}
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
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field
                      className="tabular-nums"
                      inputMode="numeric"
                      label={t(m.latencyBudgetLabel)}
                      min={500}
                      onChange={(event) =>
                        setDrafts((current) => ({
                          ...current,
                          [kind]: {
                            ...draft,
                            latencyBudgetMs: event.target.value,
                          },
                        }))
                      }
                      type="number"
                      value={draft.latencyBudgetMs}
                    />
                    <Field
                      className="tabular-nums"
                      inputMode="numeric"
                      label={t(m.minConfidenceLabel)}
                      max={100}
                      min={0}
                      onChange={(event) =>
                        setDrafts((current) => ({
                          ...current,
                          [kind]: {
                            ...draft,
                            minConfidencePct: event.target.value,
                          },
                        }))
                      }
                      type="number"
                      value={draft.minConfidencePct}
                    />
                    <Field
                      className="tabular-nums"
                      inputMode="numeric"
                      label={t(m.maxToolErrorsLabel)}
                      min={1}
                      onChange={(event) =>
                        setDrafts((current) => ({
                          ...current,
                          [kind]: {
                            ...draft,
                            maxConsecutiveToolErrors: event.target.value,
                          },
                        }))
                      }
                      type="number"
                      value={draft.maxConsecutiveToolErrors}
                    />
                  </div>
                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    <Button
                      disabled={isSaving}
                      onClick={() => setExpandedKind(null)}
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
