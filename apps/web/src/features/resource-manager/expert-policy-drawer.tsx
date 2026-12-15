import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  DEFAULT_RESOURCE_POLICY,
  resourceStatusToneClass,
  type ChildResourceGuardMode,
  type ResourcePolicy,
} from "./resource-manager-client";
import { resourceManagerMessages as m } from "./resource-manager.messages";

export interface ExpertPolicyDrawerProps {
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSave: (policy: ResourcePolicy) => Promise<void>;
  readonly open: boolean;
  readonly policy: ResourcePolicy;
}

export function ExpertPolicyDrawer({
  busy,
  onClose,
  onSave,
  open,
  policy,
}: ExpertPolicyDrawerProps) {
  const t = useT();
  const [draft, setDraft] = useState<ResourcePolicy>(policy);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(policy);
      setValidationError(null);
      setSavedNotice(null);
    }
  }, [open, policy]);

  async function handleSubmit() {
    if (
      draft.swapCriticalGb <= draft.swapWarningGb ||
      draft.ramCriticalAvailPct >= draft.ramWarningAvailPct
    ) {
      setValidationError(t(m.policyValidationError));
      return;
    }
    setValidationError(null);
    try {
      await onSave(draft);
      setSavedNotice(t(m.policySaved));
    } catch (err) {
      setValidationError(
        err instanceof Error ? err.message : t(m.actionFailed),
      );
    }
  }

  return (
    <ModalDialog
      description={t(m.policyDrawerDescription)}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button
            data-voice-risk="confirm"
            disabled={busy}
            onClick={() => {
              setDraft(DEFAULT_RESOURCE_POLICY);
              setValidationError(null);
              setSavedNotice(null);
            }}
            size="compact"
            tone="ghost"
          >
            {t(m.policyResetDefaults)}
          </Button>
          <div className="flex items-center gap-2">
            <Button
              disabled={busy}
              onClick={onClose}
              size="compact"
              tone="secondary"
            >
              {t(m.expertCancel)}
            </Button>
            <Button
              data-testid="policy-save-button"
              disabled={busy}
              loading={busy}
              onClick={() => void handleSubmit()}
              size="compact"
              tone="primary"
            >
              {busy ? t(m.policySaving) : t(m.policySave)}
            </Button>
          </div>
        </div>
      }
      onClose={onClose}
      open={open}
      size="md"
      title={t(m.policyDrawerTitle)}
    >
      <div
        className="flex flex-col gap-4 px-5 py-4"
        data-testid="expert-policy-drawer"
      >
        {/* Phase 1 Child Resource Guard Mode */}
        <div className="flex flex-col gap-1.5">
          <label
            className="text-xs font-semibold text-foreground"
            htmlFor="rm-policy-guard"
          >
            {t(m.policyGuardLabel)}
          </label>
          <p className="text-xs text-muted-foreground">
            {t(m.policyGuardHint)}
          </p>
          <Select
            aria-label={t(m.policyGuardLabel)}
            id="rm-policy-guard"
            onValueChange={(value) =>
              setDraft((prev) => ({
                ...prev,
                childResourceGuard: value as ChildResourceGuardMode,
              }))
            }
            value={draft.childResourceGuard}
            variant="field"
          >
            <SelectItem value="balanced">{t(m.policyGuardBalanced)}</SelectItem>
            <SelectItem value="conservative">
              {t(m.policyGuardConservative)}
            </SelectItem>
            <SelectItem value="off">{t(m.policyGuardOff)}</SelectItem>
          </Select>
        </div>

        {/* High-Pressure Stagger Toggle */}
        <div className="flex items-start justify-between gap-3 rounded-lg border border-border/70 bg-muted/30 p-3">
          <div className="min-w-0">
            <label
              className="text-xs font-semibold text-foreground"
              htmlFor="rm-policy-stagger"
            >
              {t(m.policyStaggerLabel)}
            </label>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t(m.policyStaggerHint)}
            </p>
          </div>
          <input
            checked={draft.pressureStaggerEnabled}
            className="mt-0.5 h-4 w-4 accent-foreground"
            id="rm-policy-stagger"
            onChange={(event) =>
              setDraft((prev) => ({
                ...prev,
                pressureStaggerEnabled: event.target.checked,
              }))
            }
            type="checkbox"
          />
        </div>

        {/* Swap & RAM Threshold Grid */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.policySwapWarnLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm tabular-nums text-foreground"
              max={64}
              min={0.5}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  swapWarningGb: Number(event.target.value) || 0.5,
                }))
              }
              step={0.5}
              type="number"
              value={draft.swapWarningGb}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.policySwapCritLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm tabular-nums text-foreground"
              max={128}
              min={1}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  swapCriticalGb: Number(event.target.value) || 1,
                }))
              }
              step={0.5}
              type="number"
              value={draft.swapCriticalGb}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.policyRamWarnLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm tabular-nums text-foreground"
              max={60}
              min={5}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  ramWarningAvailPct: Math.round(
                    Number(event.target.value) || 5,
                  ),
                }))
              }
              type="number"
              value={draft.ramWarningAvailPct}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.policyRamCritLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm tabular-nums text-foreground"
              max={55}
              min={2}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  ramCriticalAvailPct: Math.round(
                    Number(event.target.value) || 2,
                  ),
                }))
              }
              type="number"
              value={draft.ramCriticalAvailPct}
            />
          </label>
        </div>

        {/* Resident TTL & Cap */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.policyResidentTtlLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm tabular-nums text-foreground"
              max={120}
              min={1}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  residentIdleTtlMinutes: Math.round(
                    Number(event.target.value) || 1,
                  ),
                }))
              }
              type="number"
              value={draft.residentIdleTtlMinutes}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium text-foreground">
              {t(m.policyResidentCapLabel)}
            </span>
            <input
              className="h-9 rounded-lg border border-border bg-app-surface px-2.5 text-sm tabular-nums text-foreground"
              max={16}
              min={0}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  sharedResidentIdleCap: Math.max(
                    0,
                    Math.round(Number(event.target.value) || 0),
                  ),
                }))
              }
              type="number"
              value={draft.sharedResidentIdleCap}
            />
          </label>
        </div>

        {validationError ? (
          <div
            className={cn(
              "rounded-lg border px-3 py-2 text-xs",
              resourceStatusToneClass("danger"),
            )}
            role="alert"
          >
            {validationError}
          </div>
        ) : null}
        {savedNotice ? (
          <div
            className={cn(
              "rounded-lg border px-3 py-2 text-xs",
              resourceStatusToneClass("success"),
            )}
            role="status"
          >
            {savedNotice}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  );
}
