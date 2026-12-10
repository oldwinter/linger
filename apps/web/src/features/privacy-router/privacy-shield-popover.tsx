import {
  Cancel01Icon,
  Delete02Icon,
  LockIcon,
  PlusSignIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { SettingsGroup, SettingsRow } from "@/components/ui/settings-group";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  ENTITY_CATEGORIES,
  type DecisionChoice,
  type EntityCategory,
  type GlossaryEntry,
  type PendingAirlockDecision,
  type PrivacyPolicyMode,
  type PrivacyPolicyState,
  type SessionAuditSummary,
} from "./api";
import { privacyRouterStrings as m } from "./privacy-router.messages";

export const GLOSSARY_CATEGORIES: readonly EntityCategory[] = [
  "COMPANY",
  "PERSON",
  "CUSTOM_TERM",
  "SECRET",
];

export function categoryMessage(category: EntityCategory) {
  switch (category) {
    case "API_KEY":
      return m.categoryApiKey;
    case "PRIVATE_KEY":
      return m.categoryPrivateKey;
    case "JWT":
      return m.categoryJwt;
    case "BEARER_TOKEN":
      return m.categoryBearerToken;
    case "INTERNAL_IP":
      return m.categoryInternalIp;
    case "EMAIL":
      return m.categoryEmail;
    case "PHONE":
      return m.categoryPhone;
    case "CREDIT_CARD":
      return m.categoryCreditCard;
    case "SSN":
      return m.categorySsn;
    case "SECRET":
      return m.categorySecret;
    case "PERSON":
      return m.categoryPerson;
    case "COMPANY":
      return m.categoryCompany;
    case "CUSTOM_TERM":
      return m.categoryCustomTerm;
    case "SOURCE_CODE":
      return m.categorySourceCode;
    case "CONTRACT":
      return m.categoryContract;
  }
}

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
  readonly policy: PrivacyPolicyState;
  readonly glossary: readonly GlossaryEntry[];
  readonly sessionAudit: SessionAuditSummary;
  readonly pendingDecisions: readonly PendingAirlockDecision[];
  readonly onPolicyModeChange: (mode: PrivacyPolicyMode) => void;
  readonly onLocalClassifierChange?: (enabled: boolean) => void;
  readonly onUpdateGlossary: (entries: readonly GlossaryEntry[]) => void;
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
 * Secret-free audit breakdown, 3-tier policy controls, pending Decision Card
 * actions, and custom glossary editor shared between the popover and full view.
 */
export function PrivacyAirlockControls({
  compact = false,
  decisionNotice = null,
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
  const [newTerm, setNewTerm] = useState("");
  const [newCategory, setNewCategory] = useState<EntityCategory>("COMPANY");
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);
  const [pendingDowngradeMode, setPendingDowngradeMode] = useState<
    "permissive" | "off" | null
  >(null);
  const [lastRemovedGlossaryEntry, setLastRemovedGlossaryEntry] =
    useState<GlossaryEntry | null>(null);

  const activeCategories = ENTITY_CATEGORIES.filter(
    (category) => (sessionAudit?.entity_counts?.[category] ?? 0) > 0,
  );

  function handleSelectPolicyMode(value: string) {
    if (!isPrivacyPolicyMode(value)) return;
    if (value === policy.mode) return;
    if (isPolicyDowngrade(policy.mode, value)) {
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
    const trimmed = newTerm.trim();
    if (trimmed.length < 2) return;
    const exists = glossary.some(
      (entry) => entry.term.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exists) {
      setNewTerm("");
      return;
    }
    if (
      lastRemovedGlossaryEntry?.term.toLowerCase() === trimmed.toLowerCase()
    ) {
      setLastRemovedGlossaryEntry(null);
    }
    onUpdateGlossary([
      ...glossary,
      { term: trimmed, category: newCategory, whole_word: true },
    ]);
    setNewTerm("");
  }

  function handleRemoveGlossaryTerm(entry: GlossaryEntry) {
    setLastRemovedGlossaryEntry(entry);
    onUpdateGlossary(glossary.filter((current) => current.term !== entry.term));
  }

  function handleUndoRemoveGlossaryTerm() {
    if (!lastRemovedGlossaryEntry) return;
    const restored = lastRemovedGlossaryEntry;
    setLastRemovedGlossaryEntry(null);
    const alreadyPresent = glossary.some(
      (entry) => entry.term.toLowerCase() === restored.term.toLowerCase(),
    );
    if (alreadyPresent) return;
    onUpdateGlossary([...glossary, restored]);
  }

  return (
    <div className={cn("flex flex-col", compact ? "gap-3.5" : "gap-5")}>
      <div className="flex items-start gap-2 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground">
        <Icon
          className="mt-0.5 shrink-0 text-app-success"
          icon={LockIcon}
          size={14}
        />
        <span>{t(m.shieldVolatileNotice)}</span>
      </div>

      {decisionNotice ? (
        <FormFeedback tone="info">{decisionNotice}</FormFeedback>
      ) : null}

      {pendingDecisions.length > 0 ? (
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
          {pendingDecisions.map((decision) => (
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
              masked: sessionAudit.total_masked,
              rehydrated: sessionAudit.total_rehydrated,
            })}
          </span>
          {sessionAudit.total_masked > 0 ||
          sessionAudit.total_rehydrated > 0 ? (
            <Button
              data-privacy-purge-vault="true"
              data-voice-risk="never"
              loading={isPurging}
              onClick={() => setConfirmPurgeOpen(true)}
              size="compact"
              tone="danger"
            >
              {isPurging ? null : <Icon icon={Delete02Icon} size={14} />}
              {isPurging ? t(m.shieldPurgingVault) : t(m.shieldPurgeVault)}
            </Button>
          ) : null}
          {confirmPurgeOpen ? (
            <ModalDialog
              closeOnBackdrop={!isPurging}
              description={t(m.shieldPurgeConfirmDescription)}
              footer={
                <>
                  <Button
                    disabled={isPurging}
                    onClick={() => setConfirmPurgeOpen(false)}
                    tone="secondary"
                  >
                    {t(commonMessages.cancel)}
                  </Button>
                  <Button
                    data-voice-risk="never"
                    loading={isPurging}
                    onClick={() => {
                      setConfirmPurgeOpen(false);
                      onPurgeSession(sessionAudit.session_id);
                    }}
                    tone="danger"
                  >
                    {t(m.shieldPurgeConfirmAction)}
                  </Button>
                </>
              }
              onClose={() => {
                if (!isPurging) setConfirmPurgeOpen(false);
              }}
              size="sm"
              title={t(m.shieldPurgeConfirmTitle)}
            >
              {null}
            </ModalDialog>
          ) : null}
        </div>

        {activeCategories.length === 0 ? (
          <p className="rounded-lg bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
            {t(m.shieldNoEntities)}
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
                  {String(sessionAudit.entity_counts[category] ?? 0)}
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
          value={policy.mode}
          variant="field"
        >
          <SelectItem value="standard">{t(m.policyModeStandard)}</SelectItem>
          <SelectItem value="strict">{t(m.policyModeStrict)}</SelectItem>
          <SelectItem data-voice-risk="confirm" value="permissive">
            {t(m.policyModePermissive)}
          </SelectItem>
          <SelectItem data-voice-risk="never" value="off">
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
          <div className="mt-2 flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-muted/30 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-app-ink">
                {t(m.localClassifierLabel)}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(m.localClassifierHint)}
              </p>
            </div>
            <Button
              aria-pressed={policy.local_classifier_enabled}
              disabled={isUpdatingPolicy || policy.mode === "off"}
              onClick={() =>
                onLocalClassifierChange(!policy.local_classifier_enabled)
              }
              size="compact"
              tone={policy.local_classifier_enabled ? "primary" : "secondary"}
            >
              {policy.local_classifier_enabled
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
              onChange={(event) => setNewTerm(event.target.value)}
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

        {glossary.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t(m.glossaryEmpty)}</p>
        ) : (
          <ul
            className="flex flex-wrap gap-1.5"
            data-privacy-glossary-list="true"
          >
            {glossary.map((entry) => (
              <li
                className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted py-0.5 pl-2.5 pr-1 text-xs text-app-ink"
                key={`${entry.category}:${entry.term}`}
              >
                <span className="truncate font-medium">{entry.term}</span>
                <span className="shrink-0 text-muted-foreground">
                  {t(categoryMessage(entry.category))}
                </span>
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
              </li>
            ))}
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

export type PrivacyShieldPopoverProps = PrivacyAirlockControlsProps;

/**
 * Interactive Privacy Shield badge and audit popover showing masked entity
 * counts by category (never raw secrets), 3-tier policy controls, pending
 * Decision Card actions, and custom glossary management.
 */
export function PrivacyShieldPopover(props: PrivacyShieldPopoverProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const dialogId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const hasPendingBlock = props.pendingDecisions.length > 0;
  const totalMasked = props.sessionAudit.total_masked;
  const isOff = props.policy.mode === "off";

  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    function handlePointerDown(event: MouseEvent) {
      if (document.querySelector("dialog[open]")) return;
      const target = event.target;
      if (
        target instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(target) &&
        !(target instanceof Element && target.closest("[data-select-portal]"))
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [open]);

  return (
    <div className="relative inline-flex" ref={containerRef}>
      <button
        aria-controls={open ? dialogId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(
          "inline-flex h-8 items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          hasPendingBlock
            ? "border-destructive/40 bg-(--app-status-danger-surface) text-destructive"
            : isOff
              ? "border-border bg-muted text-muted-foreground"
              : "border-(--app-status-success-border) bg-(--app-status-success-surface) text-app-success",
        )}
        data-privacy-shield-trigger="true"
        onClick={() => setOpen((current) => !current)}
        ref={triggerRef}
        type="button"
      >
        <Icon
          icon={hasPendingBlock ? ShieldAlertIcon : ShieldCheckIcon}
          size={14}
        />
        <span>{t(m.shieldBadgeLabel)}</span>
        <span className="font-mono tabular-nums">
          {hasPendingBlock
            ? t(m.shieldPendingCount, { count: props.pendingDecisions.length })
            : totalMasked > 0
              ? t(m.shieldActiveCount, { count: totalMasked })
              : t(m.shieldClean)}
        </span>
      </button>

      {open ? (
        <div
          aria-label={t(m.shieldPopoverTitle)}
          className="fixed inset-x-4 top-20 z-40 max-h-[calc(100dvh-6rem)] overflow-y-auto rounded-2xl border border-border bg-popover p-4 text-app-ink shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:max-h-[min(36rem,calc(100dvh-8rem))] sm:w-96 sm:max-w-[calc(100vw-2rem)]"
          data-privacy-shield-popover="true"
          id={dialogId}
          role="dialog"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Icon
                className={cn(
                  "shrink-0",
                  hasPendingBlock ? "text-destructive" : "text-app-success",
                )}
                icon={hasPendingBlock ? ShieldAlertIcon : ShieldCheckIcon}
                size={16}
              />
              <h2 className="truncate text-sm font-semibold text-app-ink">
                {t(m.shieldPopoverTitle)}
              </h2>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <StatusPill
                tone={
                  hasPendingBlock ? "danger" : isOff ? "neutral" : "success"
                }
              >
                {t(policyModeBadgeMessage(props.policy.mode))}
              </StatusPill>
              <Button
                aria-label={t(commonMessages.close)}
                data-voice-close
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
                size="compactIcon"
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </Button>
            </div>
          </div>

          <PrivacyAirlockControls {...props} compact />
        </div>
      ) : null}
    </div>
  );
}
