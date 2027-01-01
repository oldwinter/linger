import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  CheckmarkCircle02Icon,
  RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { StatusPill } from "@/components/ui/status-pill";
import { useTranslation } from "@/i18n/use-translation";
import { formatLocale } from "@/i18n/language";
import { cn } from "@/lib/cn";

import { ComparisonBar, type ComparisonBarItem } from "../viz/comparison-bar";
import { CountdownRing } from "../viz/countdown-ring";
import {
  buildUniqueCheckupKeys,
  normalizeLocalHealthMetricDeltas,
  normalizeLocalHealthSnapshots,
  normalizeLocalHealthVerification,
} from "./checkup-normalize";
import type {
  LocalHealthMetricDelta,
  LocalHealthTuningSnapshot,
  LocalHealthVerification,
} from "./checkup-queries";
import {
  type CheckupConflictInfo,
  deltaDirectionToneClass,
  findRollbackableSnapshot,
  formatNumericWithUnit,
  formatSignedDeltaPct,
  remainingVerificationHours,
  resolveMetricLabel,
} from "./checkup-rules";
import {
  CHECKUP_DANGER_SURFACE_CLASS,
  CHECKUP_TOGGLE_LINK_CLASS,
} from "./checkup-command-copy";
import { checkupMessages as m } from "./local-model-checkup.messages";

export interface RollbackRequestOptions {
  readonly snapshotId: string;
  readonly force?: boolean;
  readonly skipDriftedKeys?: boolean;
}

export interface CheckupVerificationLedgerProps {
  readonly verification: LocalHealthVerification | null;
  readonly snapshots: readonly LocalHealthTuningSnapshot[];
  readonly offline: boolean;
  readonly viewerIsOwner: boolean;
  readonly rollbackPending: boolean;
  readonly rollbackConflict: CheckupConflictInfo | null;
  readonly rollbackError: string | null;
  readonly onClearRollbackState: () => void;
  readonly onRollback: (options: RollbackRequestOptions) => Promise<boolean>;
}

function formatSnapshotTime(ms: number, locale: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

function snapshotStatusMeta(status: LocalHealthTuningSnapshot["status"]): {
  readonly tone: "danger" | "info" | "neutral" | "success" | "warning";
} {
  switch (status) {
    case "applied":
      return { tone: "success" };
    case "applying":
    case "pending_apply":
    case "rolling_back":
      return { tone: "info" };
    case "failed_needs_reconcile":
      return { tone: "danger" };
    case "rolled_back_on_error":
      return { tone: "warning" };
    default:
      return { tone: "neutral" };
  }
}

function buildComparisonItems(
  deltas: readonly LocalHealthMetricDelta[],
  t: ReturnType<typeof useTranslation>["t"],
  language: ReturnType<typeof useTranslation>["language"],
): ComparisonBarItem[] {
  const items: ComparisonBarItem[] = [];
  const topDeltas = normalizeLocalHealthMetricDeltas(deltas).slice(0, 4);
  const deltaKeys = buildUniqueCheckupKeys(
    topDeltas.map((d) => d.metric_key),
    "cmp",
  );
  for (let i = 0; i < topDeltas.length; i += 1) {
    const delta = topDeltas[i]!;
    const baseKey = deltaKeys[i] ?? `cmp:${i}`;
    const max = Math.max(delta.before_value, delta.after_value, 1);
    const label = resolveMetricLabel(delta.metric_key, t);
    const beforeDisplay = formatNumericWithUnit(
      delta.before_value,
      delta.unit,
      language,
    );
    const afterDisplay = formatNumericWithUnit(
      delta.after_value,
      delta.unit,
      language,
    );
    const signed = formatSignedDeltaPct(delta.delta_pct, language);
    const afterColor =
      delta.direction === "improved"
        ? "var(--telemetry-ok)"
        : delta.direction === "regressed"
          ? "var(--telemetry-bad)"
          : "var(--telemetry-weights)";
    items.push(
      {
        id: `${baseKey}-before`,
        label: `${label} (${t(m.verificationBeforeLabel)})`,
        value: delta.before_value,
        max,
        displayValue: beforeDisplay,
        colorVar: "var(--telemetry-apps)",
        estimated: true,
      },
      {
        id: `${baseKey}-after`,
        label: `${label} (${t(m.verificationAfterLabel)})`,
        secondaryLabel: signed,
        value: delta.after_value,
        max,
        displayValue: afterDisplay,
        colorVar: afterColor,
      },
    );
  }
  return items;
}

export function CheckupVerificationLedger({
  verification,
  snapshots,
  offline,
  viewerIsOwner,
  rollbackPending,
  rollbackConflict,
  rollbackError,
  onClearRollbackState,
  onRollback,
}: CheckupVerificationLedgerProps) {
  const { language, t } = useTranslation();
  const [confirmSnapshotId, setConfirmSnapshotId] = useState<string | null>(
    null,
  );
  const [historyExpanded, setHistoryExpanded] = useState(false);

  const safeSnapshots = normalizeLocalHealthSnapshots(snapshots);
  const safeVerification = normalizeLocalHealthVerification(verification);
  if (!safeVerification && safeSnapshots.length === 0) return null;

  const locale = formatLocale(language);
  const canOperate = viewerIsOwner && !offline;
  const activeSnapshot = safeVerification
    ? findRollbackableSnapshot(safeSnapshots, safeVerification.snapshot_id)
    : findRollbackableSnapshot(safeSnapshots);
  const isRegressed = Boolean(
    safeVerification &&
    (safeVerification.verdict === "regressed" ||
      safeVerification.rollback_recommended),
  );
  const isObserving = safeVerification?.verdict === "collecting";
  const verificationDeltas = safeVerification?.deltas ?? [];
  const deltaChipKeys = buildUniqueCheckupKeys(
    verificationDeltas.map((d) => d.metric_key),
    "delta",
  );
  const comparisonItems = safeVerification
    ? buildComparisonItems(verificationDeltas, t, language)
    : [];

  function verdictTitle(verdict: LocalHealthVerification["verdict"]): string {
    switch (verdict) {
      case "collecting":
        return t(m.verificationObservingTitle);
      case "improved":
        return t(m.verificationImprovedTitle);
      case "regressed":
        return t(m.verificationRegressedTitle);
      case "inconclusive_low_sample":
        return t(m.verificationInconclusiveSampleTitle);
      case "inconclusive_config_drifted":
        return t(m.verificationInconclusiveDriftTitle);
      case "rolled_back":
        return t(m.verificationRolledBackTitle);
      default:
        return t(m.verificationNeutralTitle);
    }
  }

  function snapshotStatusLabel(
    status: LocalHealthTuningSnapshot["status"],
  ): string {
    switch (status) {
      case "applied":
        return t(m.snapshotStatusApplied);
      case "applying":
        return t(m.snapshotStatusApplying);
      case "pending_apply":
        return t(m.snapshotStatusPending);
      case "rolling_back":
        return t(m.snapshotStatusRollingBack);
      case "rolled_back":
        return t(m.snapshotStatusRolledBack);
      case "rolled_back_on_error":
        return t(m.snapshotStatusRolledBackOnError);
      case "failed_needs_reconcile":
        return t(m.snapshotStatusFailedReconcile);
    }
  }

  function requestRollback(snapshotId: string) {
    onClearRollbackState();
    setConfirmSnapshotId(snapshotId);
  }

  async function submitRollback(options: RollbackRequestOptions) {
    const ok = await onRollback(options);
    if (ok) {
      setConfirmSnapshotId(null);
    }
  }

  const visibleSnapshots = historyExpanded
    ? safeSnapshots
    : safeSnapshots.slice(0, 1);
  const extraSnapshotCount = Math.max(0, safeSnapshots.length - 1);

  return (
    <section
      aria-label={t(m.ledgerHeading)}
      className="space-y-3"
      data-testid="checkup-verification-ledger"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground">
          {t(m.ledgerHeading)}
        </h3>
      </div>

      {safeVerification ? (
        <div
          className={cn(
            "rounded-xl border p-3.5 transition-colors",
            isRegressed
              ? CHECKUP_DANGER_SURFACE_CLASS
              : "border-border bg-card",
          )}
          data-verification-verdict={safeVerification.verdict}
        >
          <div className="flex flex-wrap items-start justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {isObserving ? (
                <CountdownRing
                  ariaLabel={t(m.verificationObservingAria, {
                    minTurns: safeVerification.min_post_turns,
                    turns: safeVerification.post_valid_turns,
                  })}
                  remainingSeconds={safeVerification.post_valid_turns}
                  size={22}
                  tone="progress"
                  totalSeconds={safeVerification.min_post_turns}
                />
              ) : isRegressed ? (
                <Icon
                  className="shrink-0 text-app-danger"
                  icon={Alert02Icon}
                  size={16}
                />
              ) : (
                <Icon
                  className="shrink-0 text-app-success"
                  icon={CheckmarkCircle02Icon}
                  size={16}
                />
              )}
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <p className="text-sm font-medium text-foreground">
                    {verdictTitle(safeVerification.verdict)}
                  </p>
                  {safeVerification.auto_rollback_triggered ? (
                    <StatusPill tone="warning">
                      {t(m.verificationAutoRollbackBadge)}
                    </StatusPill>
                  ) : null}
                </div>
                {isObserving ? (
                  <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                    {t(m.verificationObservingDetail, {
                      hours: remainingVerificationHours(safeVerification),
                      minTurns: safeVerification.min_post_turns,
                      turns: safeVerification.post_valid_turns,
                    })}
                  </p>
                ) : null}
              </div>
            </div>

            {activeSnapshot?.can_rollback && viewerIsOwner ? (
              <Button
                data-testid="verification-rollback-button"
                data-voice-risk="never"
                disabled={!canOperate || rollbackPending}
                onClick={() => requestRollback(activeSnapshot.snapshot_id)}
                size="compact"
                title={offline ? t(m.offlineReadOnlyHint) : undefined}
                tone={isRegressed ? "danger" : "secondary"}
              >
                <Icon icon={RotateLeft01Icon} size={13} />
                {t(
                  isRegressed
                    ? m.rollbackPrimaryButton
                    : m.rollbackSnapshotButton,
                )}
              </Button>
            ) : null}
          </div>

          {verificationDeltas.length > 0 ? (
            <div className="mt-3 space-y-2.5">
              <div className="flex flex-wrap gap-1.5">
                {verificationDeltas.map((delta, idx) => (
                  <span
                    className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-muted/40 px-2 py-0.5 text-[11px] font-mono tabular-nums"
                    key={deltaChipKeys[idx] ?? `delta:${idx}`}
                  >
                    <span className="text-muted-foreground">
                      {resolveMetricLabel(delta.metric_key, t)}
                    </span>
                    <span
                      className={cn(
                        "font-semibold",
                        deltaDirectionToneClass(delta.direction),
                      )}
                    >
                      {formatSignedDeltaPct(delta.delta_pct, language)}
                    </span>
                  </span>
                ))}
              </div>
              {comparisonItems.length > 0 ? (
                <ComparisonBar
                  ariaLabel={t(m.verificationDeltaComparisonAria)}
                  compact
                  items={comparisonItems}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {visibleSnapshots.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {t(m.snapshotHistoryHeading)}
            </span>
            {extraSnapshotCount > 0 ? (
              <button
                aria-expanded={historyExpanded}
                className={CHECKUP_TOGGLE_LINK_CLASS}
                onClick={() => setHistoryExpanded((open) => !open)}
                type="button"
              >
                <span>
                  {historyExpanded
                    ? t(m.snapshotHistoryShowLess)
                    : t(m.snapshotHistoryShowMore, {
                        count: extraSnapshotCount,
                      })}
                </span>
                <Icon
                  icon={historyExpanded ? ArrowUp01Icon : ArrowDown01Icon}
                  size={13}
                />
              </button>
            ) : null}
          </div>

          <ul className="space-y-1.5">
            {visibleSnapshots.map((snapshot) => {
              const statusMeta = snapshotStatusMeta(snapshot.status);
              return (
                <li
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card px-3 py-2 text-xs"
                  data-snapshot-id={snapshot.snapshot_id}
                  key={snapshot.snapshot_id}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <StatusPill tone={statusMeta.tone}>
                      {snapshotStatusLabel(snapshot.status)}
                    </StatusPill>
                    <span className="tabular-nums text-foreground">
                      {t(m.snapshotParamCount, {
                        count: Array.isArray(snapshot.param_diffs)
                          ? snapshot.param_diffs.length
                          : 0,
                      })}
                    </span>
                    <span className="text-muted-foreground">
                      {snapshot.execution_mode === "auto_safe"
                        ? t(m.snapshotExecutionAuto)
                        : t(m.snapshotExecutionManual)}
                    </span>
                    <span className="tabular-nums text-muted-foreground">
                      {formatSnapshotTime(
                        snapshot.applied_at_ms ?? snapshot.created_at_ms,
                        locale,
                      )}
                    </span>
                  </div>
                  {snapshot.can_rollback && viewerIsOwner ? (
                    <Button
                      data-voice-risk="never"
                      disabled={!canOperate || rollbackPending}
                      onClick={() => requestRollback(snapshot.snapshot_id)}
                      size="compact"
                      title={offline ? t(m.offlineReadOnlyHint) : undefined}
                      tone="ghost"
                    >
                      <Icon icon={RotateLeft01Icon} size={12} />
                      {t(m.rollbackSnapshotButton)}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <CheckupRollbackDialogs
        confirmSnapshotId={confirmSnapshotId}
        onCancel={() => {
          onClearRollbackState();
          setConfirmSnapshotId(null);
        }}
        onSubmit={submitRollback}
        rollbackConflict={rollbackConflict}
        rollbackError={rollbackError}
        rollbackPending={rollbackPending}
        showDriftedKeys
      />
    </section>
  );
}

export function CheckupRollbackDialogs({
  confirmSnapshotId,
  rollbackPending,
  rollbackConflict,
  rollbackError,
  showDriftedKeys = false,
  onCancel,
  onSubmit,
}: {
  readonly confirmSnapshotId: string | null;
  readonly rollbackPending: boolean;
  readonly rollbackConflict: CheckupConflictInfo | null;
  readonly rollbackError: string | null;
  readonly showDriftedKeys?: boolean;
  readonly onCancel: () => void;
  readonly onSubmit: (options: RollbackRequestOptions) => Promise<void>;
}) {
  const { t } = useTranslation();
  if (confirmSnapshotId === null) return null;

  const isManualDrift = rollbackConflict?.kind === "manual_drift";
  if (!isManualDrift) {
    return (
      <ConfirmDialog
        confirmLabel={t(m.rollbackConfirmAction)}
        confirmTone="danger"
        description={t(m.rollbackConfirmDescription)}
        error={rollbackError}
        onCancel={onCancel}
        onConfirm={() => {
          void onSubmit({ snapshotId: confirmSnapshotId });
        }}
        pending={rollbackPending}
        title={t(m.rollbackConfirmTitle)}
        voiceRisk="never"
      />
    );
  }

  return (
    <ModalDialog
      closeDisabled={rollbackPending}
      closeOnBackdrop
      description={t(m.conflictManualDriftBody)}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            data-testid="rollback-skip-drifted-button"
            data-voice-risk="confirm"
            disabled={rollbackPending}
            loading={rollbackPending}
            onClick={() => {
              void onSubmit({
                snapshotId: confirmSnapshotId,
                skipDriftedKeys: true,
              });
            }}
            size="compact"
            tone="secondary"
          >
            {t(m.conflictRollbackSkipDrifted)}
          </Button>
          <Button
            data-testid="rollback-force-all-button"
            data-voice-risk="never"
            disabled={rollbackPending}
            loading={rollbackPending}
            onClick={() => {
              void onSubmit({
                snapshotId: confirmSnapshotId,
                force: true,
              });
            }}
            size="compact"
            tone="danger"
          >
            {t(m.conflictRollbackForceAll)}
          </Button>
        </div>
      }
      onClose={onCancel}
      size="md"
      title={t(m.conflictManualDriftTitle)}
    >
      <div className="space-y-3 px-5 py-4 text-xs">
        {showDriftedKeys && rollbackConflict.friendlyDriftedKeys.length > 0 ? (
          <ul
            className="space-y-1 rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] text-foreground"
            data-testid="manual-drift-keys-list"
          >
            {rollbackConflict.friendlyDriftedKeys.map((key) => (
              <li key={key}>{key}</li>
            ))}
          </ul>
        ) : null}
        {rollbackError ? (
          <p className="text-app-danger" role="alert">
            {rollbackError}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
