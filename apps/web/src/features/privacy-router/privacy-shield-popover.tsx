import {
  Cancel01Icon,
  Delete02Icon,
  InformationCircleIcon,
  LockIcon,
  PlusSignIcon,
  ShieldAlertIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import {
  isPrivacyModeAllowedByOrgFloor,
  type EffectivePrivacyPolicyLock,
} from "@/features/enterprise/enterprise-discovery";
import { privacyShieldIsolationMessages } from "@/features/local-jury/privacy-shield-isolation.messages";
import { useT } from "@/i18n/use-translation";
import { uxStateIsolationMessages as uxm } from "@/i18n/ux-state-isolation.messages";
import { cn } from "@/lib/cn";

import {
  ENTITY_CATEGORIES,
  normalizeClassifierEngine,
  normalizePrivacyClassifierStatus,
  normalizeSessionAuditSummary,
  sanitizeGlossaryEntries,
  sanitizePendingAirlockDecisions,
  type DecisionChoice,
  type EntityCategory,
  type GlossaryEntry,
  type PendingAirlockDecision,
  type PrivacyClassifierStatus,
  type PrivacyPolicyMode,
  type PrivacyPolicyState,
  type SessionAuditSummary,
} from "./api";
import {
  privacyPausedBadgeStrings,
  privacyRouterStrings as m,
} from "./privacy-router.messages";

import { categoryMessage } from "./category-message";

export { categoryMessage };

export const GLOSSARY_CATEGORIES: readonly EntityCategory[] = [
  "COMPANY",
  "PERSON",
  "CUSTOM_TERM",
  "SECRET",
];

function isPrivacyPolicyMode(value: string): value is PrivacyPolicyMode {
  return (
    value === "standard" ||
    value === "strict" ||
    value === "permissive" ||
    value === "off"
  );
}

export function isPolicyDowngrade(
  current: PrivacyPolicyMode,
  next: PrivacyPolicyMode,
): next is "permissive" | "off" {
  if (current === next) return false;
  if (next === "off") return true;
  return (
    next === "permissive" && (current === "standard" || current === "strict")
  );
}

export function isEntityCategory(value: string): value is EntityCategory {
  return (ENTITY_CATEGORIES as readonly string[]).includes(value);
}

export function policyModeBadgeMessage(mode: PrivacyPolicyMode) {
  switch (mode) {
    case "standard":
      return m.policyModeBadgeStandard;
    case "strict":
      return m.policyModeBadgeStrict;
    case "permissive":
      return m.policyModeBadgePermissive;
    case "off":
      return m.policyModeBadgeOff;
  }
}

export interface PrivacyAirlockControlsProps {
  readonly policy: PrivacyPolicyState | null | undefined;
  readonly classifierStatus?: PrivacyClassifierStatus;
  readonly enterpriseLock?: EffectivePrivacyPolicyLock | null;
  readonly glossary: readonly GlossaryEntry[];
  readonly sessionAudit: SessionAuditSummary | null | undefined;
  readonly pendingDecisions: readonly PendingAirlockDecision[];
  readonly onPolicyModeChange: (mode: PrivacyPolicyMode) => void;
  readonly onLocalClassifierChange?: (enabled: boolean) => void;
  readonly onUpdateGlossary: (
    entries: readonly GlossaryEntry[],
  ) => boolean | Promise<boolean> | void;
  readonly onPurgeSession: (sessionId: string) => void;
  readonly onSubmitDecision?: (
    decisionId: string,
    choice: DecisionChoice,
  ) => void;
  readonly isUpdatingPolicy?: boolean;
  readonly isUpdatingGlossary?: boolean;
  readonly isPurging?: boolean;
  readonly isSubmittingDecision?: boolean;
  readonly decisionNotice?: string | null;
  readonly compact?: boolean;
}

/**
 * Secret-free audit breakdown, 3-tier policy controls, hot local model semantic
 * toggle, pending Decision Card actions, and custom glossary editor.
 */
export function PrivacyAirlockControls({
  classifierStatus,
  compact = false,
  decisionNotice = null,
  enterpriseLock = null,
  glossary,
  isPurging = false,
  isSubmittingDecision = false,
  isUpdatingGlossary = false,
  isUpdatingPolicy = false,
  onLocalClassifierChange,
  onPolicyModeChange,
  onPurgeSession,
  onSubmitDecision,
  onUpdateGlossary,
  pendingDecisions,
  policy,
  sessionAudit,
}: PrivacyAirlockControlsProps) {
  const t = useT();
  const localClassifierLabelId = useId();
  const [newTerm, setNewTerm] = useState("");
  const [newCategory, setNewCategory] = useState<EntityCategory>("COMPANY");
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);
  const [pendingDowngradeMode, setPendingDowngradeMode] = useState<
    "permissive" | "off" | null
  >(null);
  const [lastRemovedGlossaryEntry, setLastRemovedGlossaryEntry] =
    useState<GlossaryEntry | null>(null);
  const mountedRef = useRef(true);
  const submittedGlossaryTermRef = useRef<string | null>(null);
  const undoingGlossaryRef = useRef(false);
  const purgeConfirmedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isUpdatingGlossary && newTerm === "") {
      submittedGlossaryTermRef.current = null;
    }
  }, [isUpdatingGlossary, newTerm]);

  const policyMode: PrivacyPolicyMode =
    policy && isPrivacyPolicyMode(policy.mode) ? policy.mode : "standard";
  const safeClassifierStatus =
    normalizePrivacyClassifierStatus(classifierStatus);
  const safeSessionAudit = normalizeSessionAuditSummary(sessionAudit);
  const totalMasked = safeSessionAudit.total_masked;
  const totalRehydrated = safeSessionAudit.total_rehydrated;
  const sessionId = safeSessionAudit.session_id;
  const entityCounts = safeSessionAudit.entity_counts;
  const safePendingDecisions =
    sanitizePendingAirlockDecisions(pendingDecisions);
  const safeGlossary = sanitizeGlossaryEntries(glossary);

  const orgLockedTerms = useMemo(
    () =>
      new Set(
        (enterpriseLock?.active ? enterpriseLock.orgGlossary : []).map(
          (entry) => entry.term.toLowerCase(),
        ),
      ),
    [enterpriseLock],
  );
  const isModeLockedByOrg = (modeOption: PrivacyPolicyMode): boolean =>
    Boolean(
      enterpriseLock?.active &&
      (enterpriseLock.privacyAirlockLocked ||
        !isPrivacyModeAllowedByOrgFloor(modeOption, enterpriseLock.minMode)),
    );

  const activeCategories = ENTITY_CATEGORIES.filter((category) => {
    const count = entityCounts[category];
    return typeof count === "number" && Number.isFinite(count) && count > 0;
  });

  function handleSelectPolicyMode(value: string) {
    if (!isPrivacyPolicyMode(value)) return;
    if (value === policyMode) return;
    if (isPolicyDowngrade(policyMode, value)) {
      setPendingDowngradeMode(value);
      return;
    }
    onPolicyModeChange(value);
  }

  function handleConfirmPolicyDowngrade() {
    if (!pendingDowngradeMode) return;
    const targetMode = pendingDowngradeMode;
    setPendingDowngradeMode(null);
    onPolicyModeChange(targetMode);
  }

  function handleAddGlossaryTerm() {
    if (isUpdatingGlossary) return;
    const trimmed = newTerm.trim();
    if (trimmed.length < 2) return;
    const normalized = trimmed.toLowerCase();
    if (submittedGlossaryTermRef.current === normalized) return;
    const exists = safeGlossary.some(
      (entry) => entry.term.toLowerCase() === normalized,
    );
    if (exists) {
      setNewTerm("");
      return;
    }
    if (lastRemovedGlossaryEntry?.term.toLowerCase() === normalized) {
      setLastRemovedGlossaryEntry(null);
    }
    submittedGlossaryTermRef.current = normalized;
    const result = onUpdateGlossary([
      ...safeGlossary,
      { term: trimmed, category: newCategory, whole_word: true },
    ]);
    if (result === false) {
      submittedGlossaryTermRef.current = null;
      return;
    }
    if (
      result !== null &&
      typeof result === "object" &&
      typeof (result as PromiseLike<boolean>).then === "function"
    ) {
      void Promise.resolve(result)
        .then((ok) => {
          if (mountedRef.current && ok !== false) {
            setNewTerm("");
          }
        })
        .catch(() => undefined)
        .finally(() => {
          submittedGlossaryTermRef.current = null;
        });
      return;
    }
    submittedGlossaryTermRef.current = null;
    setNewTerm("");
  }

  function handleRemoveGlossaryTerm(entry: GlossaryEntry) {
    if (isUpdatingGlossary) return;
    if (orgLockedTerms.has(entry.term.toLowerCase())) return;
    submittedGlossaryTermRef.current = null;
    const result = onUpdateGlossary(
      safeGlossary.filter((current) => current.term !== entry.term),
    );
    if (result === false) {
      return;
    }
    if (
      result !== null &&
      typeof result === "object" &&
      typeof (result as PromiseLike<boolean>).then === "function"
    ) {
      void Promise.resolve(result)
        .then((ok) => {
          if (ok !== false) {
            setLastRemovedGlossaryEntry(entry);
          }
        })
        .catch(() => undefined);
      return;
    }
    setLastRemovedGlossaryEntry(entry);
  }

  function handleUndoRemoveGlossaryTerm() {
    if (
      !lastRemovedGlossaryEntry ||
      isUpdatingGlossary ||
      undoingGlossaryRef.current
    ) {
      return;
    }
    const restored = lastRemovedGlossaryEntry;
    const alreadyPresent = safeGlossary.some(
      (entry) => entry.term.toLowerCase() === restored.term.toLowerCase(),
    );
    if (alreadyPresent) {
      setLastRemovedGlossaryEntry(null);
      return;
    }
    undoingGlossaryRef.current = true;
    const result = onUpdateGlossary([...safeGlossary, restored]);
    if (result === false) {
      undoingGlossaryRef.current = false;
      return;
    }
    if (
      result !== null &&
      typeof result === "object" &&
      typeof (result as PromiseLike<boolean>).then === "function"
    ) {
      void Promise.resolve(result)
        .then((ok) => {
          if (mountedRef.current && ok !== false) {
            setLastRemovedGlossaryEntry((current) =>
              current?.term.toLowerCase() === restored.term.toLowerCase()
                ? null
                : current,
            );
          }
        })
        .catch(() => undefined)
        .finally(() => {
          undoingGlossaryRef.current = false;
        });
      return;
    }
    undoingGlossaryRef.current = false;
    setLastRemovedGlossaryEntry(null);
  }

  return (
    <div className={cn("flex flex-col", compact ? "gap-3.5" : "gap-5")}>
      <div
        className="flex items-start gap-2 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground"
        data-privacy-volatile-notice={
          policyMode === "off" ? "paused" : "active"
        }
      >
        <Icon
          className={cn(
            "mt-0.5 shrink-0",
            policyMode === "off" ? "text-muted-foreground" : "text-app-success",
          )}
          icon={policyMode === "off" ? InformationCircleIcon : LockIcon}
          size={14}
        />
        <span>
          {policyMode === "off"
            ? t(privacyPausedBadgeStrings.shieldVolatileNoticePaused)
            : t(privacyPausedBadgeStrings.shieldVolatileNoticeActive)}
        </span>
      </div>

      {decisionNotice ? (
        <FormFeedback tone="info">{decisionNotice}</FormFeedback>
      ) : null}

      {safePendingDecisions.length > 0 ? (
        <section
          aria-label={t(m.shieldPendingTitle)}
          className="flex flex-col gap-2.5 rounded-xl border border-destructive/30 bg-(--app-status-danger-surface) p-3"
          data-privacy-decision-card="true"
        >
          <div className="flex items-center gap-2">
            <Icon
              className="shrink-0 text-destructive"
              icon={ShieldAlertIcon}
              size={16}
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-app-ink">
                {t(m.shieldPendingTitle)}
              </p>
              <p className="text-xs text-app-muted">
                {t(m.shieldPendingDescription)}
              </p>
            </div>
          </div>
          {safePendingDecisions.map((decision) => (
            <div
              className="flex flex-col gap-2 rounded-lg bg-app-surface p-2.5 shadow-outline"
              key={decision.decision_id}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="min-w-0 break-all font-mono text-[11px] text-app-muted">
                  {decision.endpoint}
                </span>
                {ENTITY_CATEGORIES.filter(
                  (cat) => (decision.entity_counts?.[cat] ?? 0) > 0,
                ).map((cat) => (
                  <StatusPill key={cat} tone="danger">
                    {t(categoryMessage(cat))} ×
                    {String(decision.entity_counts?.[cat] ?? 0)}
                  </StatusPill>
                ))}
              </div>
              {typeof decision.reason === "string" && decision.reason.trim() ? (
                <p
                  className="break-words text-xs text-app-muted"
                  data-privacy-decision-reason="true"
                >
                  {decision.reason}
                </p>
              ) : null}
              {!(
                typeof decision.room_id === "string" &&
                decision.room_id.trim().length > 0
              ) || decision.origin_verified !== true ? (
                <p
                  className="text-[11px] text-app-muted"
                  data-privacy-decision-unverified-origin="true"
                >
                  {t(
                    privacyShieldIsolationMessages.popoverUnverifiedOriginHint,
                  )}
                </p>
              ) : null}
              {onSubmitDecision ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    data-voice-risk="never"
                    disabled={isSubmittingDecision}
                    onClick={() =>
                      onSubmitDecision(
                        decision.decision_id,
                        "pseudonymize_and_send",
                      )
                    }
                    size="compact"
                    tone="primary"
                  >
                    {t(m.decisionPseudonymizeAndSend)}
                  </Button>
                  <Button
                    disabled={isSubmittingDecision}
                    onClick={() =>
                      onSubmitDecision(decision.decision_id, "fallback_local")
                    }
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.decisionFallbackLocal)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    disabled={isSubmittingDecision}
                    onClick={() =>
                      onSubmitDecision(decision.decision_id, "abort")
                    }
                    size="compact"
                    tone="danger"
                  >
                    {t(m.decisionAbort)}
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium tabular-nums text-app-ink">
            {t(m.shieldMaskedSummary, {
              masked: totalMasked,
              rehydrated: totalRehydrated,
            })}
          </span>
          {totalMasked > 0 || totalRehydrated > 0 ? (
            <Button
              data-privacy-purge-vault="true"
              data-voice-risk="never"
              loading={isPurging}
              onClick={() => {
                purgeConfirmedRef.current = false;
                setConfirmPurgeOpen(true);
              }}
              size="compact"
              tone="danger"
            >
              {isPurging ? null : <Icon icon={Delete02Icon} size={14} />}
              {isPurging ? t(m.shieldPurgingVault) : t(m.shieldPurgeVault)}
            </Button>
          ) : null}
          {confirmPurgeOpen ? (
            <ConfirmDialog
              confirmLabel={t(m.shieldPurgeConfirmAction)}
              confirmTone="danger"
              description={t(m.shieldPurgeConfirmDescription)}
              onCancel={() => setConfirmPurgeOpen(false)}
              onConfirm={() => {
                if (purgeConfirmedRef.current || isPurging) return;
                purgeConfirmedRef.current = true;
                setConfirmPurgeOpen(false);
                onPurgeSession(sessionId);
              }}
              pending={isPurging}
              title={t(m.shieldPurgeConfirmTitle)}
              voiceRisk="never"
            />
          ) : null}
        </div>

        {activeCategories.length === 0 ? (
          <p className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
            {policyMode === "off" ? t(m.policyDescOff) : t(m.shieldNoEntities)}
          </p>
        ) : (
          <ul
            className="grid grid-cols-2 gap-1.5"
            data-privacy-category-list="true"
          >
            {activeCategories.map((category) => (
              <li
                className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-muted/50 px-2.5 py-1.5 text-xs"
                key={category}
              >
                <span className="truncate text-app-ink">
                  {t(categoryMessage(category))}
                </span>
                <span className="font-mono font-semibold tabular-nums text-app-ink">
                  {String(entityCounts[category] ?? 0)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-app-ink">
          {t(m.shieldPolicyModeLabel)}
        </span>
        <Select
          aria-label={t(m.shieldPolicyModeAria)}
          className="h-9 min-h-9 w-full rounded-lg border border-border bg-background hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring"
          disabled={isUpdatingPolicy}
          onValueChange={handleSelectPolicyMode}
          value={policyMode}
          variant="field"
        >
          <SelectItem
            disabled={
              isModeLockedByOrg("standard") && policyMode !== "standard"
            }
            value="standard"
          >
            {t(m.policyModeStandard)}
          </SelectItem>
          <SelectItem
            disabled={isModeLockedByOrg("strict") && policyMode !== "strict"}
            value="strict"
          >
            {t(m.policyModeStrict)}
          </SelectItem>
          <SelectItem
            data-voice-risk="confirm"
            disabled={
              isModeLockedByOrg("permissive") && policyMode !== "permissive"
            }
            value="permissive"
          >
            {t(m.policyModePermissive)}
          </SelectItem>
          <SelectItem
            data-voice-risk="never"
            disabled={isModeLockedByOrg("off") && policyMode !== "off"}
            value="off"
          >
            {t(m.policyModeOff)}
          </SelectItem>
        </Select>
        {pendingDowngradeMode ? (
          <ConfirmDialog
            confirmLabel={t(
              pendingDowngradeMode === "off"
                ? m.policyDowngradeOffAction
                : m.policyDowngradePermissiveAction,
            )}
            confirmTone="danger"
            description={t(
              pendingDowngradeMode === "off"
                ? m.policyDowngradeOffDescription
                : m.policyDowngradePermissiveDescription,
            )}
            onCancel={() => setPendingDowngradeMode(null)}
            onConfirm={handleConfirmPolicyDowngrade}
            pending={isUpdatingPolicy}
            title={t(
              pendingDowngradeMode === "off"
                ? m.policyDowngradeOffTitle
                : m.policyDowngradePermissiveTitle,
            )}
            voiceRisk={pendingDowngradeMode === "off" ? "never" : "confirm"}
          />
        ) : null}
        {!compact && onLocalClassifierChange ? (
          <div
            className="mt-2 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/30 px-3 py-2.5"
            data-privacy-hot-llm-toggle="true"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p
                  className="text-xs font-medium text-app-ink"
                  id={localClassifierLabelId}
                >
                  {t(m.localClassifierLabel)}
                </p>
                {safeClassifierStatus ? (
                  <StatusPill
                    tone={
                      policyMode === "off"
                        ? "neutral"
                        : safeClassifierStatus.hot_llm_available
                          ? "success"
                          : "neutral"
                    }
                  >
                    {policyMode === "off"
                      ? t(privacyPausedBadgeStrings.hotLlmPausedBadge)
                      : safeClassifierStatus.hot_llm_available
                        ? t(m.hotLlmReadyBadge, {
                            model:
                              safeClassifierStatus.hot_llm_model || "local",
                          })
                        : t(m.hotLlmColdBadge)}
                  </StatusPill>
                ) : null}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.localClassifierHint)}
              </p>
            </div>
            <Button
              aria-labelledby={localClassifierLabelId}
              aria-pressed={normalizeClassifierEngine(policy) === "hot_llm"}
              disabled={isUpdatingPolicy || policyMode === "off"}
              onClick={() =>
                onLocalClassifierChange(
                  normalizeClassifierEngine(policy) !== "hot_llm",
                )
              }
              size="compact"
              tone={
                normalizeClassifierEngine(policy) === "hot_llm"
                  ? "primary"
                  : "secondary"
              }
            >
              {normalizeClassifierEngine(policy) === "hot_llm"
                ? t(m.localClassifierOn)
                : t(m.localClassifierOff)}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <div
          className="flex flex-col gap-1"
          data-privacy-glossary-header="true"
        >
          <p className="text-xs font-medium text-app-ink">
            {t(m.glossaryHeading)}
          </p>
          <p className="text-xs text-muted-foreground">{t(m.glossaryHint)}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-40">
            <Field
              label={t(m.glossaryTermLabel)}
              onChange={(event) => {
                submittedGlossaryTermRef.current = null;
                setNewTerm(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleAddGlossaryTerm();
                }
              }}
              placeholder={t(m.glossaryTermPlaceholder)}
              value={newTerm}
            />
          </div>
          <div className="w-full shrink-0 sm:w-36">
            <Select
              aria-label={t(m.glossaryCategoryAria)}
              className="h-9 min-h-9 w-full shrink-0 rounded-lg border border-border bg-background hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring"
              onValueChange={(value) => {
                if (isEntityCategory(value)) {
                  setNewCategory(value);
                }
              }}
              value={newCategory}
              variant="field"
            >
              {GLOSSARY_CATEGORIES.map((cat) => (
                <SelectItem key={cat} value={cat}>
                  {t(categoryMessage(cat))}
                </SelectItem>
              ))}
            </Select>
          </div>
          <Button
            className="h-9 shrink-0"
            disabled={newTerm.trim().length < 2 || isUpdatingGlossary}
            loading={isUpdatingGlossary}
            onClick={handleAddGlossaryTerm}
            size="default"
            tone="primary"
          >
            {isUpdatingGlossary ? null : <Icon icon={PlusSignIcon} size={14} />}
            {t(m.glossaryAddAction)}
          </Button>
        </div>

        {safeGlossary.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t(m.glossaryEmpty)}</p>
        ) : (
          <ul
            className="flex flex-wrap gap-1.5"
            data-privacy-glossary-list="true"
          >
            {safeGlossary.map((entry) => {
              const orgLocked = orgLockedTerms.has(entry.term.toLowerCase());
              return (
                <li
                  className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-muted py-0.5 pl-2.5 pr-1 text-xs text-app-ink"
                  data-privacy-org-locked-term={orgLocked ? "true" : undefined}
                  key={`${entry.category}:${entry.term}`}
                >
                  {orgLocked ? (
                    <Icon
                      className="shrink-0 text-app-muted"
                      icon={LockIcon}
                      size={11}
                    />
                  ) : null}
                  <span className="truncate font-medium">{entry.term}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {t(categoryMessage(entry.category))}
                  </span>
                  {orgLocked ? (
                    <span className="shrink-0 rounded-full bg-background/80 px-1.5 py-px text-[10px] font-medium text-app-muted">
                      {t(uxm.shieldOrgLockedBadge)}
                    </span>
                  ) : (
                    <button
                      aria-label={t(m.glossaryRemoveAria, { term: entry.term })}
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-voice-risk="never"
                      disabled={isUpdatingGlossary}
                      onClick={() => handleRemoveGlossaryTerm(entry)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {lastRemovedGlossaryEntry ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs text-app-ink"
            data-privacy-glossary-undo="true"
            role="status"
          >
            <span>
              {t(m.glossaryRemovedNotice, {
                term: lastRemovedGlossaryEntry.term,
              })}
            </span>
            <Button
              disabled={isUpdatingGlossary}
              onClick={handleUndoRemoveGlossaryTerm}
              size="compact"
              tone="ghost"
            >
              {t(m.glossaryUndoRemove)}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Full-width inline Privacy Airlock settings section for the settings page tab. */
export function PrivacyAirlockSettingsPanel(
  props: PrivacyAirlockControlsProps,
) {
  const t = useT();
  return (
    <SettingsGroup label={t(m.shieldPopoverTitle)}>
      <SettingsRow>
        <div className="w-full py-2">
          <PrivacyAirlockControls {...props} compact={false} />
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
