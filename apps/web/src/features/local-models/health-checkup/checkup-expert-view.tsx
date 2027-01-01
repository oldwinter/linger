import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  CheckmarkCircle02Icon,
  RefreshIcon,
  Shield01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { MicroSparkline } from "@/components/ui/telemetry-viz";
import { systemTownPolishMessages } from "@/features/resource-manager/town-tokens-lingerx/system-town-polish.messages";
import { CalmStatusDot } from "@/features/rooms/calm-status-lingerx/calm-status-dot";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  CHECKUP_TOGGLE_LINK_CLASS,
  ExternalCommandBlock,
} from "./checkup-command-copy";
import {
  buildUniqueCheckupKeys,
  normalizeLocalHealthEvidenceMetrics,
  normalizeLocalHealthExternalHolders,
  normalizeLocalHealthOverview,
  normalizeLocalHealthParamDiffs,
  normalizeLocalHealthSnapshots,
  normalizeLocalHealthVerification,
  normalizeSparklinePoints,
} from "./checkup-normalize";
import type {
  LocalHealthFinding,
  LocalHealthOverviewResponse,
  LocalHealthParamLayer,
} from "./checkup-queries";
import {
  activeReportFindings,
  buildExternalEngineCommands,
  type CheckupConflictInfo,
  formatEvidenceChip,
  formatParamDiffDisplay,
  rankFindings,
  resolveBottleneckLabel,
  resolveEngineLabel,
  resolveExpertBenefit,
  resolveExpertCost,
  resolveExpertRuleSummary,
  resolveExpertRuleTitle,
  resolveManualInstructionText,
  resolveRiskBadge,
} from "./checkup-rules";
import {
  CheckupVerificationLedger,
  type RollbackRequestOptions,
} from "./checkup-verification-ledger";
import { checkupMessages as m } from "./local-model-checkup.messages";

export type ApplyProgressStage = "idle" | "snapshot" | "write" | "verify";

export interface CheckupExpertViewProps {
  readonly overview: LocalHealthOverviewResponse;
  readonly offline: boolean;
  readonly readOnlyExternal: boolean;
  readonly selectedFindingIds: ReadonlySet<string>;
  readonly onToggleFinding: (findingId: string) => void;
  readonly runPending: boolean;
  readonly applyPending: boolean;
  readonly applyStage: ApplyProgressStage;
  readonly applyError: string | null;
  readonly applyConflict: CheckupConflictInfo | null;
  readonly deferredAgentCount: number;
  readonly rollbackPending: boolean;
  readonly rollbackError: string | null;
  readonly rollbackConflict: CheckupConflictInfo | null;
  readonly dismissPendingId: string | null;
  readonly showBackToSimple?: boolean;
  readonly onBackToSimple?: () => void;
  readonly onRunCheckup: () => void;
  readonly onApplySelected: () => void;
  readonly onDismissFinding: (finding: LocalHealthFinding) => void;
  readonly onRollback: (options: RollbackRequestOptions) => Promise<boolean>;
  readonly onClearRollbackState: () => void;
}

function layerLabel(
  layer: LocalHealthParamLayer,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  switch (layer) {
    case "daemon":
      return t(m.diffLayerDaemon);
    case "teamhub":
      return t(m.diffLayerTeamhub);
    default:
      return t(m.diffLayerExternal);
  }
}

function formatCheckedTime(ms: number, locale: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export function CheckupExpertView({
  overview,
  offline,
  readOnlyExternal,
  selectedFindingIds,
  onToggleFinding,
  runPending,
  applyPending,
  applyStage,
  applyError,
  applyConflict,
  deferredAgentCount,
  rollbackPending,
  rollbackError,
  rollbackConflict,
  dismissPendingId,
  showBackToSimple = false,
  onBackToSimple,
  onRunCheckup,
  onApplySelected,
  onDismissFinding,
  onRollback,
  onClearRollbackState,
}: CheckupExpertViewProps) {
  const { language, t } = useTranslation();
  const [secondaryExpanded, setSecondaryExpanded] = useState(false);

  const safeOverview = normalizeLocalHealthOverview(overview) ?? overview;
  const report = safeOverview.latest_report;
  const primaryFindings = activeReportFindings(report);
  const secondaryFindings = report
    ? rankFindings(report.secondary_findings ?? [])
    : [];
  const canOperate = safeOverview.viewer_is_owner && !offline;
  const externalMode = readOnlyExternal || !safeOverview.writable;

  const selectedWritable = primaryFindings.filter(
    (item) =>
      selectedFindingIds.has(item.finding_id) &&
      !item.applied &&
      item.writable &&
      item.action_kind === "apply_tuning" &&
      !externalMode,
  );
  const anySelectable = primaryFindings.some(
    (item) =>
      !item.applied &&
      item.writable &&
      item.action_kind === "apply_tuning" &&
      !externalMode,
  );
  const reloadFinding = selectedWritable.find((item) => item.requires_reload);
  const maxReloadSec = selectedWritable.reduce(
    (acc, item) =>
      item.requires_reload ? Math.max(acc, item.estimated_reload_sec) : acc,
    0,
  );
  const samplingProgress = safeOverview.sampling_progress;
  const windowDays =
    typeof samplingProgress?.window_days === "number" &&
    Number.isFinite(samplingProgress.window_days) &&
    samplingProgress.window_days > 0
      ? samplingProgress.window_days
      : 7;
  const sampleTurns =
    report?.sample_turns ??
    (typeof samplingProgress?.valid_turns === "number" &&
    Number.isFinite(samplingProgress.valid_turns)
      ? Math.max(0, samplingProgress.valid_turns)
      : 0);
  const minSampleTurns =
    typeof samplingProgress?.min_sample_turns === "number" &&
    Number.isFinite(samplingProgress.min_sample_turns) &&
    samplingProgress.min_sample_turns > 0
      ? samplingProgress.min_sample_turns
      : 20;
  const bottleneckText = resolveBottleneckLabel(
    report?.primary_bottleneck_code || primaryFindings[0]?.bottleneck_code,
    t,
  );
  const safeVerification = normalizeLocalHealthVerification(
    safeOverview.active_verification,
  );
  const prioritizeVerification = Boolean(safeVerification);
  const bottleneckTone: "danger" | "neutral" | "success" | "warning" =
    safeOverview.status === "critical" || safeOverview.status === "regressed"
      ? "danger"
      : safeOverview.status === "advisory"
        ? "warning"
        : "success";

  const policyMode = safeOverview.policy?.mode ?? "recommend_only";
  const policyText =
    policyMode === "auto_safe"
      ? t(m.policyModeAutoSafe)
      : policyMode === "disabled"
        ? t(m.policyModeDisabled)
        : t(m.policyModeRecommendOnly);

  function renderFindingCard(finding: LocalHealthFinding, selectable: boolean) {
    const riskBadge = resolveRiskBadge(finding, t);
    const isChecked = selectedFindingIds.has(finding.finding_id);
    const isExternalFinding =
      externalMode ||
      !finding.writable ||
      finding.action_kind === "manual_guide";
    const commands = isExternalFinding
      ? buildExternalEngineCommands(finding)
      : [];
    const sparklinePoints = normalizeSparklinePoints(finding.sparkline_points);
    const evidenceMetrics = normalizeLocalHealthEvidenceMetrics(
      finding.evidence_metrics,
    );
    const externalHolders = normalizeLocalHealthExternalHolders(
      finding.external_holders,
    );
    const paramDiffs = normalizeLocalHealthParamDiffs(finding.param_diffs);
    const evidenceKeys = buildUniqueCheckupKeys(
      evidenceMetrics.map((metric) => metric.key),
      "metric",
    );
    const diffKeys = buildUniqueCheckupKeys(
      paramDiffs.map(
        (diff) => `${diff.layer}:${diff.knob_key}:${diff.target_id ?? ""}`,
      ),
      "diff",
    );
    const commandKeys = buildUniqueCheckupKeys(
      commands.map(
        (item) => `${item.engine}:${item.labelCode}:${item.command}`,
      ),
      "cmd",
    );
    const sparklineColor =
      finding.severity === "critical"
        ? "var(--telemetry-bad)"
        : "var(--telemetry-warn)";
    const canSelectThis =
      selectable && canOperate && !isExternalFinding && !finding.applied;

    return (
      <article
        className={cn(
          "rounded-xl border bg-card p-3.5 transition-colors",
          finding.severity === "critical" && !finding.applied
            ? "border-[var(--app-status-danger-border)]"
            : "border-border",
        )}
        data-finding-id={finding.finding_id}
        data-finding-rule={finding.rule_id}
        key={finding.finding_id}
      >
        {/* Header row: badges + dismiss on a wrappable top bar so title/summary stay full-width on mobile */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {canSelectThis ? (
                <input
                  aria-label={t(m.selectFindingAria, {
                    title: resolveExpertRuleTitle(finding.rule_id, t),
                  })}
                  checked={isChecked}
                  className="mr-1 size-4 shrink-0 cursor-pointer accent-primary"
                  disabled={applyPending}
                  onChange={() => onToggleFinding(finding.finding_id)}
                  type="checkbox"
                />
              ) : null}
              <StatusPill
                tone={finding.severity === "critical" ? "danger" : "warning"}
              >
                {finding.severity === "critical"
                  ? t(m.severityCritical)
                  : t(m.severityAdvisory)}
              </StatusPill>
              <StatusPill tone={riskBadge.tone}>{riskBadge.label}</StatusPill>
              {finding.applied ? (
                <StatusPill tone="success">
                  {t(m.findingAppliedBadge)}
                </StatusPill>
              ) : null}
            </div>

            {canOperate && !finding.applied ? (
              <Button
                data-testid={`dismiss-finding-${finding.finding_id}`}
                data-voice-risk="never"
                disabled={
                  dismissPendingId === finding.finding_id || applyPending
                }
                loading={dismissPendingId === finding.finding_id}
                onClick={() => onDismissFinding(finding)}
                size="compact"
                tone="ghost"
              >
                {t(m.ignoreThisType)}
              </Button>
            ) : null}
          </div>

          <h4 className="text-sm font-medium text-foreground">
            {resolveExpertRuleTitle(finding.rule_id, t)}
          </h4>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {resolveExpertRuleSummary(finding.rule_id, t)}
          </p>
        </div>

        {/* Evidence micro-viz + metric chips */}
        {sparklinePoints.length >= 2 ||
        evidenceMetrics.length > 0 ||
        externalHolders.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-2.5 py-2">
            {sparklinePoints.length >= 2 ? (
              <MicroSparkline
                ariaLabel={t(m.evidenceSparklineAria)}
                color={sparklineColor}
                height={20}
                thresholdValue={finding.sparkline_threshold ?? undefined}
                values={sparklinePoints}
                width={84}
              />
            ) : null}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {evidenceMetrics.map((metric, idx) => (
                <span
                  className="rounded-md border border-border/80 bg-card px-2 py-0.5 font-mono text-[11px] tabular-nums text-foreground"
                  key={evidenceKeys[idx] ?? `metric:${idx}`}
                >
                  {formatEvidenceChip(metric, t, language)}
                </span>
              ))}
              {externalHolders.length > 0 ? (
                <span className="text-[11px] tabular-nums text-muted-foreground">
                  {t(m.evidenceExternalHolders, {
                    holders: externalHolders
                      .map((h) => `${h.name} (${h.memory_gb.toFixed(1)} GB)`)
                      .join(", "),
                  })}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Before -> After Parameter Diff Table (owner only) */}
        {overview.viewer_is_owner && paramDiffs.length > 0 ? (
          <div className="mt-3 space-y-1.5" data-param-diff-list="">
            <div className="text-[11px] font-medium text-muted-foreground">
              {t(m.diffHeading)}
            </div>
            <div className="space-y-1">
              {paramDiffs.map((diff, idx) => {
                const formatted = formatParamDiffDisplay(diff);
                return (
                  <div
                    className="overflow-hidden rounded-lg border border-border/75 font-mono text-[11px] tabular-nums"
                    key={diffKeys[idx] ?? `diff:${idx}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 bg-app-activity-diff-del-surface px-2.5 py-1 text-app-activity-diff-del">
                      <span className="min-w-0 break-all">
                        - {formatted.knob}: {formatted.before}
                      </span>
                      <span className="shrink-0 text-[10px] opacity-80">
                        {layerLabel(diff.layer, t)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 bg-app-activity-diff-add-surface px-2.5 py-1 text-app-activity-diff-add">
                      <span className="min-w-0 break-all">
                        + {formatted.knob}: {formatted.after}
                      </span>
                      <span className="shrink-0 text-[10px] opacity-80">
                        {layerLabel(diff.layer, t)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Benefit & Cost 2-column grid */}
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-telemetry-ok"
              />
              <span>{t(m.benefitHeading)}</span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {resolveExpertBenefit(finding, t)}
            </p>
          </div>
          <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-medium text-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-1.5 shrink-0 rounded-full bg-telemetry-warn"
                />
                <span>{t(m.costHeading)}</span>
              </span>
              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                {finding.requires_reload
                  ? t(m.reloadEstimateBadge, {
                      seconds: Math.max(1, finding.estimated_reload_sec || 6),
                    })
                  : t(m.hotApplyBadge)}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {resolveExpertCost(finding, t)}
            </p>
          </div>
        </div>

        {/* External engine read-only command or localized UI instruction block */}
        {isExternalFinding && commands.length > 0 ? (
          <div className="mt-3 space-y-2">
            {commands.map((item, idx) => (
              <ExternalCommandBlock
                command={
                  item.kind === "ui_instruction"
                    ? resolveManualInstructionText(item, t)
                    : item.command
                }
                key={commandKeys[idx] ?? `cmd:${idx}`}
                kind={item.kind}
              />
            ))}
          </div>
        ) : null}
      </article>
    );
  }

  const safeSnapshots = normalizeLocalHealthSnapshots(safeOverview.snapshots);
  const verificationLedgerNode = (
    <CheckupVerificationLedger
      offline={offline}
      onClearRollbackState={onClearRollbackState}
      onRollback={onRollback}
      rollbackConflict={rollbackConflict}
      rollbackError={rollbackError}
      rollbackPending={rollbackPending}
      snapshots={safeSnapshots}
      verification={safeVerification}
      viewerIsOwner={safeOverview.viewer_is_owner}
    />
  );

  return (
    <div className="space-y-4 pb-4" data-testid="checkup-expert-view">
      {/* 1. Top Header Summary Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="font-medium tabular-nums text-foreground">
            {t(m.expertWindowMeta, { count: sampleTurns, days: windowDays })}
          </span>
          <StatusPill tone={bottleneckTone}>
            {t(m.expertPrimaryBottleneck, { label: bottleneckText })}
          </StatusPill>
          <span className="rounded-md bg-muted/60 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-foreground">
            {t(m.expertHealthScore, { score: overview.health_score })}
          </span>
          {externalMode ? (
            <StatusPill tone="info">
              {t(m.externalEngineReadOnlyBadge)} ·{" "}
              {resolveEngineLabel(overview.engine_kind, t)}
            </StatusPill>
          ) : null}
          {report?.low_sample_warning ? (
            <StatusPill tone="warning">{t(m.lowSampleWarningBadge)}</StatusPill>
          ) : null}
          {report?.created_at_ms ? (
            <span className="tabular-nums text-muted-foreground">
              {t(m.expertLastChecked, {
                time: formatCheckedTime(
                  report.created_at_ms,
                  formatLocale(language),
                ),
              })}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {showBackToSimple && onBackToSimple ? (
            <Button onClick={onBackToSimple} size="compact" tone="ghost">
              {t(m.simpleBackToSimpleView)}
            </Button>
          ) : null}
          {overview.viewer_is_owner ? (
            <Button
              data-testid="expert-run-checkup-button"
              disabled={offline || runPending || applyPending}
              loading={runPending}
              onClick={onRunCheckup}
              size="compact"
              title={offline ? t(m.offlineReadOnlyHint) : undefined}
              tone="secondary"
            >
              {runPending ? null : <Icon icon={RefreshIcon} size={13} />}
              {runPending ? t(m.runningCheckupButton) : t(m.runNowButton)}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Notices */}
      {offline ? (
        <FormFeedback tone="info">{t(m.offlineReadOnlyHint)}</FormFeedback>
      ) : null}
      {!overview.viewer_is_owner ? (
        <FormFeedback tone="info">{t(m.nonOwnerReadOnlyHint)}</FormFeedback>
      ) : null}
      {externalMode && overview.viewer_is_owner ? (
        <FormFeedback tone="info">
          {t(m.externalEngineReadOnlyHint)}
        </FormFeedback>
      ) : null}
      {report?.low_sample_warning ? (
        <FormFeedback tone="info">
          {t(m.lowSampleWarningNote, {
            min: minSampleTurns,
          })}
        </FormFeedback>
      ) : null}

      {/* 409 CONFIG_DRIFTED or Apply error */}
      {applyConflict?.kind === "config_drifted" ? (
        <div
          className="space-y-2 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-3 text-xs"
          data-testid="apply-config-drifted-banner"
          role="alert"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {t(m.conflictConfigDriftedTitle)}
            </span>
            <Button
              disabled={offline || runPending}
              loading={runPending}
              onClick={onRunCheckup}
              size="compact"
              tone="secondary"
            >
              {t(m.conflictRefreshButton)}
            </Button>
          </div>
          <p className="text-muted-foreground">
            {t(m.conflictConfigDriftedBody)}
          </p>
          {applyConflict.friendlyDriftedKeys.length > 0 ? (
            <p className="font-mono text-[11px] text-foreground">
              {t(m.conflictDriftedKeysLabel, {
                keys: applyConflict.friendlyDriftedKeys.join(", "),
              })}
            </p>
          ) : null}
        </div>
      ) : applyError ? (
        <FormFeedback tone="danger">{applyError}</FormFeedback>
      ) : null}

      {deferredAgentCount > 0 ? (
        <FormFeedback tone="info">
          {t(m.applyDeferredAgentsNote, { count: deferredAgentCount })}
        </FormFeedback>
      ) : null}

      {/* Elevate active 48h verification / regression ledger above the fold */}
      {prioritizeVerification ? verificationLedgerNode : null}

      {/* 2. Primary Findings List */}
      {primaryFindings.length > 0 ? (
        <div className="space-y-3" data-testid="expert-findings-list">
          {primaryFindings.map((finding) => renderFindingCard(finding, true))}
        </div>
      ) : (
        <div className="flex items-start gap-2.5 rounded-xl border border-border bg-card px-4 py-3.5">
          <Icon
            className="mt-0.5 shrink-0 text-app-success"
            icon={CheckmarkCircle02Icon}
            size={16}
          />
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-foreground">
              {t(m.expertNoFindingsTitle)}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(m.expertNoFindingsBody)}
            </p>
          </div>
        </div>
      )}

      {/* Optional secondary findings */}
      {secondaryFindings.length > 0 ? (
        <div className="space-y-2.5">
          <button
            aria-expanded={secondaryExpanded}
            className={CHECKUP_TOGGLE_LINK_CLASS}
            onClick={() => setSecondaryExpanded((prev) => !prev)}
            type="button"
          >
            <span>
              {secondaryExpanded
                ? t(m.expertSecondaryFindingsCollapse)
                : t(m.expertSecondaryFindingsToggle, {
                    count: secondaryFindings.length,
                  })}
            </span>
            <Icon
              icon={secondaryExpanded ? ArrowUp01Icon : ArrowDown01Icon}
              size={13}
            />
          </button>
          {secondaryExpanded ? (
            <div className="space-y-2.5">
              {secondaryFindings.map((finding) =>
                renderFindingCard(finding, false),
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 3. Sticky Apply Confirmation Bar — flush with modal scrollport bottom so no content peeks underneath */}
      {anySelectable && overview.viewer_is_owner && !externalMode ? (
        <div
          className="sticky bottom-0 z-10 -mx-5 border-t border-border bg-card/95 px-5 py-3.5 shadow-md backdrop-blur-sm"
          data-testid="expert-sticky-apply-bar"
        >
          <div className="space-y-2.5">
            {applyPending || applyStage !== "idle" ? (
              <div
                aria-live="polite"
                className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground"
                data-testid="apply-step-progress"
              >
                {(["snapshot", "write", "verify"] as const).map((step, idx) => {
                  const active = applyStage === step;
                  const stageOrder = {
                    idle: -1,
                    snapshot: 0,
                    write: 1,
                    verify: 2,
                  };
                  const completed = stageOrder[applyStage] > idx;
                  const stepLabel =
                    step === "snapshot"
                      ? t(m.applyStepSnapshot)
                      : step === "write"
                        ? t(m.applyStepWrite)
                        : t(m.applyStepVerify);
                  return (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium",
                        active
                          ? "bg-primary/10 text-foreground"
                          : completed
                            ? "text-app-success"
                            : "text-muted-foreground/75",
                      )}
                      key={step}
                    >
                      <CalmStatusDot
                        halo={active}
                        size="xs"
                        srLabel={
                          active
                            ? t(systemTownPolishMessages.applyStepActiveHint)
                            : undefined
                        }
                        tone={
                          active ? "queued" : completed ? "success" : "idle"
                        }
                      />
                      <span>{stepLabel}</span>
                    </span>
                  );
                })}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-medium tabular-nums text-foreground">
                  {t(m.applySelectedCount, { count: selectedWritable.length })}
                </p>
                <p className="text-[11px] tabular-nums text-muted-foreground">
                  {selectedWritable.length === 0
                    ? t(m.applyHotNotice)
                    : reloadFinding
                      ? reloadFinding.model_id
                        ? t(m.applyReloadNotice, {
                            model: reloadFinding.model_id,
                            seconds: Math.max(1, maxReloadSec || 6),
                          })
                        : t(m.applyReloadGenericNotice, {
                            seconds: Math.max(1, maxReloadSec || 6),
                          })
                      : t(m.applyHotNotice)}
                </p>
              </div>

              <Button
                data-testid="expert-apply-selected-button"
                data-voice-risk="confirm"
                disabled={
                  !canOperate || selectedWritable.length === 0 || applyPending
                }
                loading={applyPending}
                onClick={onApplySelected}
                size="compact"
                title={offline ? t(m.offlineReadOnlyHint) : undefined}
                tone="primary"
              >
                {applyPending
                  ? t(m.applyingButton)
                  : selectedWritable.length > 0
                    ? t(m.applyButtonWithCount, {
                        count: selectedWritable.length,
                      })
                    : t(m.applyButton)}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {/* 4. Verification & Snapshot Ledger (when no active verification is elevated above) */}
      {!prioritizeVerification ? verificationLedgerNode : null}

      {/* 5. Quiet Policy Evolution Notice (no fake disabled toggle) */}
      <div
        className="flex items-start gap-2 rounded-xl border border-border/70 bg-muted/35 px-3.5 py-2.5 text-xs text-muted-foreground"
        data-policy-mode={policyMode}
        data-testid="checkup-policy-notice"
      >
        <Icon className="mt-0.5 shrink-0" icon={Shield01Icon} size={14} />
        <p className="leading-relaxed">{policyText}</p>
      </div>
    </div>
  );
}
