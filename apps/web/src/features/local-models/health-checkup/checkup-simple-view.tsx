import {
  Alert02Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  RotateLeft01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  CHECKUP_DANGER_SURFACE_CLASS,
  CHECKUP_TOGGLE_LINK_CLASS,
  ExternalCommandBlock,
} from "./checkup-command-copy";
import type { LocalHealthOverviewResponse } from "./checkup-queries";
import {
  type CheckupConflictInfo,
  projectSimpleCheckup,
  resolveManualInstructionText,
  type SimpleCheckupActionCard,
} from "./checkup-rules";
import {
  CheckupRollbackDialogs,
  type RollbackRequestOptions,
} from "./checkup-verification-ledger";
import { checkupMessages as m } from "./local-model-checkup.messages";

export interface CheckupSimpleViewProps {
  readonly overview: LocalHealthOverviewResponse;
  readonly offline: boolean;
  readonly readOnlyExternal: boolean;
  readonly applyPendingFindingId: string | null;
  readonly applyError: string | null;
  readonly applyConflict: CheckupConflictInfo | null;
  readonly rollbackPending: boolean;
  readonly rollbackError: string | null;
  readonly rollbackConflict: CheckupConflictInfo | null;
  readonly dismissPendingId: string | null;
  readonly onApplyCard: (card: SimpleCheckupActionCard) => void;
  readonly onDismissCard: (card: SimpleCheckupActionCard) => void;
  readonly onRollback: (options: RollbackRequestOptions) => Promise<boolean>;
  readonly onClearRollbackState: () => void;
  readonly onRefreshCheckup: () => void;
  readonly onShowTechnicalDetails: () => void;
}

export function CheckupSimpleView({
  overview,
  offline,
  readOnlyExternal,
  applyPendingFindingId,
  applyError,
  applyConflict,
  rollbackPending,
  rollbackError,
  rollbackConflict,
  dismissPendingId,
  onApplyCard,
  onDismissCard,
  onRollback,
  onClearRollbackState,
  onRefreshCheckup,
  onShowTechnicalDetails,
}: CheckupSimpleViewProps) {
  const t = useT();
  const [confirmRollbackId, setConfirmRollbackId] = useState<string | null>(
    null,
  );
  const projection = projectSimpleCheckup(overview, t);
  const canOperate = overview.viewer_is_owner && !offline;

  async function submitRollback(options: RollbackRequestOptions) {
    const ok = await onRollback(options);
    if (ok) {
      setConfirmRollbackId(null);
    }
  }

  return (
    <div className="space-y-4 pb-4" data-testid="checkup-simple-view">
      {/* 1. Plain-language overall summary */}
      <div
        className={cn(
          "rounded-2xl border p-4",
          projection.statusTone === "danger"
            ? CHECKUP_DANGER_SURFACE_CLASS
            : "border-border bg-card",
        )}
      >
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={projection.statusTone}>
            {projection.statusLabel}
          </StatusPill>
          {overview.latest_report?.low_sample_warning ? (
            <StatusPill tone="neutral">{t(m.lowSampleWarningBadge)}</StatusPill>
          ) : null}
        </div>
        <p
          className="mt-2.5 text-sm leading-relaxed font-medium text-foreground"
          data-testid="simple-checkup-headline"
        >
          {projection.headline}
        </p>
      </div>

      {offline ? (
        <FormFeedback tone="info">{t(m.offlineReadOnlyHint)}</FormFeedback>
      ) : null}
      {!overview.viewer_is_owner ? (
        <FormFeedback tone="info">{t(m.nonOwnerReadOnlyHint)}</FormFeedback>
      ) : null}
      {applyConflict?.kind === "config_drifted" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3.5 py-2.5 text-xs">
          <span className="text-foreground">
            {t(m.conflictConfigDriftedBody)}
          </span>
          <Button onClick={onRefreshCheckup} size="compact" tone="secondary">
            {t(m.conflictRefreshButton)}
          </Button>
        </div>
      ) : applyError ? (
        <FormFeedback tone="danger">{applyError}</FormFeedback>
      ) : null}

      {/* 2. Up to 2 outcome-oriented action cards */}
      {projection.cards.length > 0 ? (
        <div className="space-y-3" data-testid="simple-checkup-cards">
          {projection.cards.map((card) => {
            const isApplyingThis = applyPendingFindingId === card.findingId;
            const isDismissingThis = dismissPendingId === card.findingId;
            const isExternal = readOnlyExternal || !card.writable;

            return (
              <article
                className="rounded-xl border border-border bg-card p-4"
                data-simple-card-rule={card.ruleId}
                key={card.findingId}
              >
                <div className="flex items-start gap-2.5">
                  <Icon
                    className={cn(
                      "mt-0.5 shrink-0",
                      card.severity === "critical"
                        ? "text-app-danger"
                        : "text-app-warning",
                    )}
                    icon={
                      card.severity === "critical" ? Alert02Icon : SparklesIcon
                    }
                    size={16}
                  />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <h3 className="text-sm font-medium text-foreground">
                      {card.title}
                    </h3>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {card.benefit}
                    </p>
                    <p className="text-xs leading-relaxed text-muted-foreground/90">
                      {t(m.simpleCostPrefix, { cost: card.cost })}
                    </p>
                  </div>
                </div>

                {isExternal && card.manualInstruction ? (
                  <div className="mt-3">
                    <ExternalCommandBlock
                      command={
                        card.manualInstruction.kind === "ui_instruction"
                          ? resolveManualInstructionText(
                              card.manualInstruction,
                              t,
                            )
                          : card.manualInstruction.command
                      }
                      kind={card.manualInstruction.kind}
                    />
                  </div>
                ) : null}

                {overview.viewer_is_owner ? (
                  <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {!isExternal ? (
                        <Button
                          data-testid={`simple-optimize-${card.findingId}`}
                          data-voice-risk="confirm"
                          disabled={
                            !canOperate || applyPendingFindingId !== null
                          }
                          loading={isApplyingThis}
                          onClick={() => onApplyCard(card)}
                          size="compact"
                          title={offline ? t(m.offlineReadOnlyHint) : undefined}
                          tone="primary"
                        >
                          {isApplyingThis
                            ? t(m.simpleOptimizingButton)
                            : t(m.simpleOptimizeButton)}
                        </Button>
                      ) : null}
                      <Button
                        data-voice-risk="never"
                        disabled={!canOperate || isDismissingThis}
                        loading={isDismissingThis}
                        onClick={() => onDismissCard(card)}
                        size="compact"
                        tone="ghost"
                      >
                        {t(m.ignoreThisType)}
                      </Button>
                    </div>
                    {!isExternal ? (
                      <span className="text-[11px] text-muted-foreground">
                        {t(m.simpleBackupPromise)}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : projection.statusTone === "success" ? (
        <div className="flex items-center gap-2.5 rounded-xl border border-border bg-muted/35 px-4 py-3 text-xs text-muted-foreground">
          <Icon
            className="shrink-0 text-app-success"
            icon={CheckmarkCircle02Icon}
            size={16}
          />
          <span>{t(m.simpleNothingToFix)}</span>
        </div>
      ) : null}

      {/* 3. Concise 48h verification result & one-click undo */}
      {projection.verification ? (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3",
            projection.verification.rollbackRecommended
              ? CHECKUP_DANGER_SURFACE_CLASS
              : "border-border bg-muted/30",
          )}
          data-testid="simple-verification-card"
        >
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-foreground tabular-nums">
            {projection.verification.text}
          </p>
          {projection.verification.canRollback && overview.viewer_is_owner ? (
            <Button
              data-testid="simple-restore-button"
              data-voice-risk="never"
              disabled={!canOperate || rollbackPending}
              onClick={() => {
                onClearRollbackState();
                setConfirmRollbackId(projection.verification!.snapshotId);
              }}
              size="compact"
              title={offline ? t(m.offlineReadOnlyHint) : undefined}
              tone={
                projection.verification.rollbackRecommended
                  ? "danger"
                  : "secondary"
              }
            >
              <Icon icon={RotateLeft01Icon} size={13} />
              {t(m.simpleRestoreButton)}
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 4. Progressive disclosure to Expert View (local only, never flips global mode) */}
      {overview.viewer_is_owner ? (
        <div className="flex justify-end pt-1">
          <button
            className={cn(
              CHECKUP_TOGGLE_LINK_CLASS,
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
            data-testid="simple-view-technical-toggle"
            onClick={onShowTechnicalDetails}
            type="button"
          >
            <span>{t(m.simpleShowTechnicalDetails)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </button>
        </div>
      ) : null}

      <CheckupRollbackDialogs
        confirmSnapshotId={confirmRollbackId}
        onCancel={() => {
          onClearRollbackState();
          setConfirmRollbackId(null);
        }}
        onSubmit={submitRollback}
        rollbackConflict={rollbackConflict}
        rollbackError={rollbackError}
        rollbackPending={rollbackPending}
      />
    </div>
  );
}
