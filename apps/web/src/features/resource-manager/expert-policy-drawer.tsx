import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  DEFAULT_RESOURCE_POLICY,
  normalizeResourcePolicy,
  policyFingerprint,
  resourceStatusToneClass,
  type ChildResourceGuardMode,
  type ResourcePolicy,
} from "./resource-manager-client";
import { resourceManagerMessages as m } from "./resource-manager.messages";

export interface ExpertPolicyDrawerProps {
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSave: (
    policy: ResourcePolicy,
  ) => Promise<ResourcePolicy | undefined | void>;
  readonly open: boolean;
  readonly policy: ResourcePolicy;
}

function isPolicyWithinBounds(policy: ResourcePolicy): boolean {
  if (
    !Number.isFinite(policy.swapWarningGb) ||
    !Number.isFinite(policy.swapCriticalGb) ||
    !Number.isFinite(policy.ramWarningAvailPct) ||
    !Number.isFinite(policy.ramCriticalAvailPct) ||
    !Number.isFinite(policy.residentIdleTtlMinutes) ||
    !Number.isFinite(policy.sharedResidentIdleCap)
  ) {
    return false;
  }
  return (
    policy.swapWarningGb >= 0.5 &&
    policy.swapWarningGb <= 64 &&
    policy.swapCriticalGb >= 1 &&
    policy.swapCriticalGb <= 128 &&
    policy.swapCriticalGb > policy.swapWarningGb &&
    policy.ramWarningAvailPct >= 5 &&
    policy.ramWarningAvailPct <= 60 &&
    policy.ramCriticalAvailPct >= 2 &&
    policy.ramCriticalAvailPct <= 59 &&
    policy.ramCriticalAvailPct < policy.ramWarningAvailPct &&
    policy.residentIdleTtlMinutes >= 1 &&
    policy.residentIdleTtlMinutes <= 120 &&
    policy.sharedResidentIdleCap >= 0 &&
    policy.sharedResidentIdleCap <= 16
  );
}

export function ExpertPolicyDrawer({
  busy,
  onClose,
  onSave,
  open,
  policy,
}: ExpertPolicyDrawerProps) {
  const t = useT();
  const [draft, setDraft] = useState<ResourcePolicy>(() =>
    normalizeResourcePolicy(policy),
  );
  const [baseFingerprint, setBaseFingerprint] = useState<string>(() =>
    policyFingerprint(policy),
  );
  const [externalUpdateAvailable, setExternalUpdateAvailable] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const editRevisionRef = useRef(0);
  const savingFingerprintRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      savingFingerprintRef.current = null;
      return;
    }
    const incomingFp = policyFingerprint(policy);
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      editRevisionRef.current += 1;
      savingFingerprintRef.current = null;
      setBaseFingerprint(incomingFp);
      setDraft(normalizeResourcePolicy(policy));
      setExternalUpdateAvailable(false);
      setValidationError(null);
      setSavedNotice(null);
      return;
    }
    // Drawer is already open: ignore routine 2s polls carrying the same policy
    // or the refresh triggered by our own in-flight save.
    if (
      incomingFp === baseFingerprint ||
      incomingFp === savingFingerprintRef.current
    ) {
      setExternalUpdateAvailable(false);
      return;
    }
    // Never silently replace the user's visible form on external background
    // updates (even when clean): show a non-destructive banner so the user
    // decides when to load the latest policy.
    setExternalUpdateAvailable(true);
  }, [baseFingerprint, open, policy]);

  function updateDraft(updater: (prev: ResourcePolicy) => ResourcePolicy) {
    editRevisionRef.current += 1;
    setDraft((prev) => updater(prev));
    setValidationError(null);
    setSavedNotice(null);
  }

  async function handleSubmit() {
    const normalized = normalizeResourcePolicy(draft);
    if (!isPolicyWithinBounds(normalized)) {
      setValidationError(t(m.policyValidationError));
      return;
    }
    const savingRevision = editRevisionRef.current;
    const optimisticFp = policyFingerprint(normalized);
    savingFingerprintRef.current = optimisticFp;
    setValidationError(null);
    try {
      const saved = await onSave(normalized);
      const effectiveSaved = normalizeResourcePolicy(saved ?? normalized);
      const savedFp = policyFingerprint(effectiveSaved);
      savingFingerprintRef.current = null;
      setBaseFingerprint(savedFp);
      // Preserve newer edits made by the user while the save request was in flight.
      if (editRevisionRef.current === savingRevision) {
        setDraft(effectiveSaved);
        setExternalUpdateAvailable(false);
        setSavedNotice(t(m.policySaved));
      }
    } catch {
      savingFingerprintRef.current = null;
      if (editRevisionRef.current === savingRevision) {
        setValidationError(t(m.actionFailed));
      }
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
              updateDraft(() =>
                normalizeResourcePolicy(DEFAULT_RESOURCE_POLICY),
              );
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
        {externalUpdateAvailable ? (
          <div
            className={cn(
              "flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3 py-2 text-xs",
              resourceStatusToneClass("warning"),
            )}
            data-testid="policy-external-update-banner"
            role="status"
          >
            <span>{t(m.policyExternalUpdateNotice)}</span>
            <Button
              data-testid="policy-reload-latest"
              onClick={() => {
                editRevisionRef.current += 1;
                setBaseFingerprint(policyFingerprint(policy));
                setDraft(normalizeResourcePolicy(policy));
                setExternalUpdateAvailable(false);
                setValidationError(null);
              }}
              size="compact"
              tone="secondary"
            >
              {t(m.policyReloadLatest)}
            </Button>
          </div>
        ) : null}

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
              updateDraft((prev) => ({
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
              updateDraft((prev) => ({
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
              data-testid="policy-swap-warn-input"
              max={64}
              min={0.5}
              onChange={(event) =>
                updateDraft((prev) => ({
                  ...prev,
                  swapWarningGb: Number(event.target.value),
                }))
              }
              step={0.1}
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
              data-testid="policy-swap-crit-input"
              max={128}
              min={1}
              onChange={(event) =>
                updateDraft((prev) => ({
                  ...prev,
                  swapCriticalGb: Number(event.target.value),
                }))
              }
              step={0.1}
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
                updateDraft((prev) => ({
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
              max={59}
              min={2}
              onChange={(event) =>
                updateDraft((prev) => ({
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
                updateDraft((prev) => ({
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
                updateDraft((prev) => ({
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
